import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { maskUri, redactUris, ValidationError } from "./errors.js";
import { isPlainObject, pyRepr } from "./internal/py.js";
import { llmPackages } from "./llm/index.js";
import { buildLlm, type GraphSettings, parseJson } from "./runtime.js";

const SERVER = "selfgraph";
const SKILL = ".claude/skills/selfgraph/SKILL.md";
const SECRETS = ["auth", "llm_api_key"];
const TOML_TABLE = "mcp_servers.selfgraph";
const BARE_KEY = /[A-Za-z0-9_-]+/y;
const HOOKS = ["post-commit", "post-merge", "post-checkout"];
const HOOK_START = "# >>> selfgraph code hook >>>";
const HOOK_END = "# <<< selfgraph code hook <<<";
const HOOK_BLOCK = /^# >>> selfgraph code hook >>>\n[\s\S]*?^# <<< selfgraph code hook <<<\n?/m;

type Scope = "project" | "user";
type Agent = { folder: string; files: Partial<Record<Scope, string>>; key: string | null; stdio?: boolean };

const AGENT_SPECS: Record<string, Agent> = {
  claude: { folder: ".claude", files: { project: ".mcp.json", user: ".claude.json" }, key: "mcpServers", stdio: true },
  cursor: {
    folder: ".cursor",
    files: { project: ".cursor/mcp.json", user: ".cursor/mcp.json" },
    key: "mcpServers",
    stdio: true,
  },
  vscode: { folder: ".vscode", files: { project: ".vscode/mcp.json" }, key: "servers", stdio: true },
  gemini: {
    folder: ".gemini",
    files: { project: ".gemini/settings.json", user: ".gemini/settings.json" },
    key: "mcpServers",
  },
  windsurf: { folder: ".codeium/windsurf", files: { user: ".codeium/windsurf/mcp_config.json" }, key: "mcpServers" },
  codex: { folder: ".codex", files: { project: ".codex/config.toml", user: ".codex/config.toml" }, key: null },
};

export const AGENTS = Object.keys(AGENT_SPECS);
export const HYDRADB_INSTALL_WARNING =
  "HydraDB needs a token. Set SELFGRAPH_AUTH in the environment that starts the MCP server.";
export const SERVER_COMMAND = "npx";
export const SERVER_ARGS = ["-y", "-p", "@hydradb/selfgraph", "-p", "@modelcontextprotocol/sdk", "selfgraph", "mcp"];
export const HOOK_COMMAND = ["npx", "--no", "@hydradb/selfgraph"];

type ServerEntry = { command: string; args: string[]; env?: Record<string, string> };
export type Change = {
  agent: string;
  path: string;
  shown: string;
  text: string | null;
  changed: boolean;
  files?: Record<string, string>;
};

/**
 * Find the first setting that holds a credential.
 *
 * @param settings (Record<string, string>): the settings given as flags.
 * @return (string | undefined): its key, or undefined when none does.
 */
function secretOf(settings: Record<string, string>): string | undefined {
  for (const [key, value] of Object.entries(settings)) {
    if (SECRETS.includes(key) || maskUri(value) !== value) return key;
    if (key !== "llm_tasks" || !value.trimStart().startsWith("{")) continue;
    const tasks = parseJson(value, " in --llm-tasks", key) as Record<string, unknown>;
    for (const task of Object.values(tasks)) {
      const model = isPlainObject(task) ? task.model : null;
      if (
        isPlainObject(model) &&
        (model.api_key || (typeof model.base_url === "string" && maskUri(model.base_url) !== model.base_url))
      )
        return key;
    }
  }
  return undefined;
}

/** Read the packaged skill directory. @return (Record<string, string>): relative paths and text. */
function skillFiles(): Record<string, string> {
  const collect = (root: string, prefix = ""): Record<string, string> =>
    Object.fromEntries(
      readdirSync(root, { withFileTypes: true })
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
        .flatMap((entry) => {
          const path = join(root, entry.name);
          return entry.isDirectory()
            ? Object.entries(collect(path, `${prefix}${entry.name}/`))
            : [[`${prefix}${entry.name}`, readFileSync(path, "utf8")]];
        }),
    );
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  for (const path of [join(root, "skill"), join(root, "..", "skill")]) {
    try {
      readFileSync(join(path, "SKILL.md"));
      return collect(path);
    } catch {
      continue;
    }
  }
  throw new ValidationError("skill directory is missing from this install; reinstall selfgraph");
}

/**
 * Merge or remove the selfgraph server in a JSON config, preserving its existing environment.
 *
 * @param text (string | null): the file's text, or null when it does not exist.
 * @param key (string): the object that holds the servers, such as mcpServers.
 * @param entry (Record<string, unknown> | null): the server entry, or null to remove it.
 * @param shown (string): the file as shown to the user.
 * @return (string | null): the new text, or the old one when nothing changes.
 */
function merge(text: string | null, key: string, entry: Record<string, unknown> | null, shown: string): string | null {
  let data: Record<string, unknown> = {};
  if (text?.trim()) {
    let parsed: unknown;
    try {
      parsed = parseJson(text, "");
    } catch {
      throw new ValidationError(`cannot update ${pyRepr(shown)}: not valid JSON`);
    }
    if (!isPlainObject(parsed)) throw new ValidationError(`cannot update ${pyRepr(shown)}: not a JSON object`);
    data = parsed;
  }
  const servers = data[key] ?? null;
  if (servers !== null && !isPlainObject(servers))
    throw new ValidationError(`cannot update ${pyRepr(shown)}: ${key} is not an object`);
  if (entry === null) {
    if (!servers || !Object.hasOwn(servers, SERVER)) return text;
    delete servers[SERVER];
  } else {
    const previous = servers?.[SERVER] ?? {};
    if (!isPlainObject(previous) || (previous.env !== undefined && !isPlainObject(previous.env)))
      throw new ValidationError(`cannot update ${pyRepr(shown)}: selfgraph and its env must be objects`);
    const env = {
      ...(previous.env as Record<string, unknown> | undefined),
      ...(entry.env as Record<string, unknown> | undefined),
    };
    if (
      previous.command === SERVER_COMMAND &&
      entry.command === SERVER_COMMAND &&
      JSON.stringify(entry.args) === JSON.stringify(SERVER_ARGS) &&
      Array.isArray(previous.args)
    )
      entry = { ...entry, args: previous.args };
    data[key] = { ...servers, [SERVER]: { ...previous, ...entry, ...(Object.keys(env).length && { env }) } };
  }
  return `${JSON.stringify(data, null, 2)}\n`;
}

const tomlString = (value: string): string => JSON.stringify(value).replace(/\x7f/g, "\\u007f");

/**
 * Render the selfgraph server as a TOML table, with its env as a subtable.
 *
 * @param entry (ServerEntry): the command, args, and optional env.
 * @return (string): the table text, ending in a newline.
 */
function tomlBlock(entry: ServerEntry): string {
  const lines = [
    `[${TOML_TABLE}]`,
    `command = ${tomlString(entry.command)}`,
    `args = [${entry.args.map(tomlString).join(", ")}]`,
  ];
  if (entry.env && Object.keys(entry.env).length) {
    lines.push("", `[${TOML_TABLE}.env]`);
    for (const [name, value] of Object.entries(entry.env)) lines.push(`${name} = ${tomlString(value)}`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Read a dotted TOML key starting at a position.
 *
 * @param line (string): the line.
 * @param start (number): where the key starts.
 * @return ([string[], number] | null): the key parts and the position after them, or null when there is no key.
 */
function tomlKey(line: string, start: number): [string[], number] | null {
  const parts: string[] = [];
  let i = start;
  const blank = () => {
    while (i < line.length && (line[i] === " " || line[i] === "\t")) i++;
  };
  for (;;) {
    blank();
    const quote = line[i];
    if (quote === '"' || quote === "'") {
      let end = i + 1;
      while (end < line.length && line[end] !== quote) end += quote === '"' && line[end] === "\\" ? 2 : 1;
      if (end >= line.length) return null;
      parts.push(line.slice(i + 1, end));
      i = end + 1;
    } else {
      BARE_KEY.lastIndex = i;
      const bare = BARE_KEY.exec(line);
      if (!bare) return null;
      parts.push(bare[0]);
      i += bare[0].length;
    }
    blank();
    if (i >= line.length || line[i] !== ".") return [parts, i];
    i++;
  }
}

type ScanState = { string: string | null; depth: number };

/**
 * Track strings, arrays, and inline tables through a value, so a header inside one is not read as a table.
 *
 * @param line (string): the line.
 * @param start (number): where the value text starts.
 * @param state (ScanState): the open multi-line string delimiter and the bracket depth, updated in place.
 * @return (boolean): false when a bracket closes that never opened, or a one-line string does not end.
 */
function scanValue(line: string, start: number, state: ScanState): boolean {
  let i = start;
  while (i < line.length) {
    if (state.string) {
      const delim = state.string;
      while (i < line.length && !line.startsWith(delim, i)) i += delim === '"""' && line[i] === "\\" ? 2 : 1;
      if (i >= line.length) return true;
      i += 3;
      while (i < line.length && line[i] === delim[0]) i++;
      state.string = null;
      continue;
    }
    const char = line[i]!;
    if (char === "#") return true;
    if (line.startsWith('"""', i) || line.startsWith("'''", i)) {
      state.string = line.slice(i, i + 3);
      i += 3;
    } else if (char === '"' || char === "'") {
      let end = i + 1;
      while (end < line.length && line[end] !== char && line[end] !== "\n")
        end += char === '"' && line[end] === "\\" ? 2 : 1;
      if (end >= line.length || line[end] !== char) return false;
      i = end + 1;
    } else {
      if (char === "[" || char === "{") state.depth++;
      else if (char === "]" || char === "}") {
        state.depth--;
        if (state.depth < 0) return false;
      }
      i++;
    }
  }
  return true;
}

const isServerTable = (parts: string[]): boolean => parts[0] === "mcp_servers" && parts[1] === SERVER;

/**
 * Check a TOML file's structure and find its table headers.
 *
 * @param lines (string[]): the file's lines, each with its newline.
 * @param shown (string): the file as shown to the user.
 * @return ([Array<[number, string[]]>, boolean[]]): each table header's line and key, and per line whether it is blank or a comment outside any value.
 */
function tomlLayout(lines: string[], shown: string): [Array<[number, string[]]>, boolean[]] {
  const state: ScanState = { string: null, depth: 0 };
  const headers: Array<[number, string[]]> = [];
  const quiet = lines.map(() => false);
  let table: string[] = [];
  let opened = 0;
  const bad = (n: number) => new ValidationError(`cannot update ${pyRepr(shown)}: not valid TOML at line ${n + 1}`);
  const unsupported = () =>
    new ValidationError(
      `cannot update ${pyRepr(shown)}: it sets ${TOML_TABLE} outside a [${TOML_TABLE}] table; move it into one or remove it`,
    );
  for (const [n, line] of lines.entries()) {
    if (state.string || state.depth) {
      if (!scanValue(line, 0, state)) throw bad(n);
      continue;
    }
    const stripped = line.trim();
    if (!stripped || stripped.startsWith("#")) {
      quiet[n] = true;
      continue;
    }
    opened = n;
    const start = line.length - line.trimStart().length;
    if (stripped.startsWith("[")) {
      const array = stripped.startsWith("[[");
      const key = tomlKey(line, start + (array ? 2 : 1));
      if (key === null) throw bad(n);
      const [parts, i] = key;
      const close = array ? "]]" : "]";
      if (!line.startsWith(close, i)) throw bad(n);
      const rest = line.slice(i + close.length).trim();
      if (rest && !rest.startsWith("#")) throw bad(n);
      if (array && isServerTable(parts)) throw unsupported();
      table = parts;
      if (!array) headers.push([n, parts]);
      continue;
    }
    const key = tomlKey(line, start);
    if (key === null || key[1] >= line.length || line[key[1]] !== "=") throw bad(n);
    const full = [...table, ...key[0]];
    if (!isServerTable(table) && ((full.length === 1 && full[0] === "mcp_servers") || isServerTable(full)))
      throw unsupported();
    const value = line.slice(key[1] + 1).trim();
    if (!value || value.startsWith("#") || !scanValue(line, key[1] + 1, state)) throw bad(n);
  }
  if (state.string || state.depth) throw bad(opened);
  return [headers, quiet];
}

/**
 * Set or remove the [mcp_servers.selfgraph] table and its subtables, leaving the rest of the file as it is.
 *
 * @param text (string | null): the file's text, or null when it does not exist.
 * @param entry (ServerEntry | null): the command, args, and optional env, or null to remove the table.
 * @param shown (string): the file as shown to the user.
 * @return (string | null): the new text, or the old one when nothing changes.
 */
export function mergeToml(text: string | null, entry: ServerEntry | null, shown: string): string | null {
  const lines = (text ?? "").match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const [headers, quiet] = tomlLayout(lines, shown);
  if (entry?.command === SERVER_COMMAND && JSON.stringify(entry.args) === JSON.stringify(SERVER_ARGS)) {
    for (const [index, [first, parts]] of headers.entries()) {
      if (parts.join(".") !== TOML_TABLE) continue;
      const table = lines.slice(first + 1, headers[index + 1]?.[0] ?? lines.length).join("");
      if (!/^command\s*=\s*"npx"\s*$/m.test(table)) continue;
      const args = /^args\s*=\s*(\[[^\n]*\])/m.exec(table)?.[1];
      if (args) {
        try {
          const prior = parseJson(args, "");
          if (Array.isArray(prior) && prior.every((value) => typeof value === "string"))
            entry = { ...entry, args: prior };
        } catch {}
      }
    }
  }
  const blocks: Array<[number, number]> = [];
  for (const [index, [first, parts]] of headers.entries()) {
    if (!isServerTable(parts)) continue;
    let n = first;
    let end = index + 1 < headers.length ? headers[index + 1]![0] : lines.length;
    while (end > n + 1 && quiet[end - 1]) end--;
    const previous = blocks.at(-1);
    if (previous && quiet.slice(previous[1], n).every(Boolean)) {
      n = previous[0];
      blocks.pop();
    }
    blocks.push([n, end]);
  }
  let block = entry === null ? null : tomlBlock(entry);
  const preserved: string[] = [];
  for (const [index, [first, parts]] of headers.entries()) {
    if (entry === null || parts.join(".") !== `${TOML_TABLE}.env`) continue;
    let end = headers[index + 1]?.[0] ?? lines.length;
    while (end > first + 1 && quiet[end - 1]) end--;
    for (let n = first + 1; n < end; n++) {
      const start = n;
      const key = tomlKey(lines[n]!, lines[n]!.length - lines[n]!.trimStart().length);
      const state = { string: null as string | null, depth: 0 };
      if (key !== null) {
        scanValue(lines[n]!, key[1] + 1, state);
        while ((state.string || state.depth) && n + 1 < end) {
          n++;
          scanValue(lines[n]!, 0, state);
        }
      }
      if (key === null || !Object.hasOwn(entry.env ?? {}, key[0][0]!)) preserved.push(...lines.slice(start, n + 1));
    }
  }
  if (preserved.length && block !== null) {
    const header = `[${TOML_TABLE}.env]\n`;
    block = block.includes(header)
      ? block.replace(header, header + preserved.join(""))
      : `${block}\n${header}${preserved.join("")}`;
  }
  if (!blocks.length) {
    if (block === null) return text;
    let head = text ?? "";
    if (head && !head.endsWith("\n")) head += "\n";
    if (head && !head.endsWith("\n\n")) head += "\n";
    return head + block;
  }
  const keep = lines.map(() => true);
  for (const [start, end] of blocks) keep.fill(false, start, end);
  const [lastStart, lastEnd] = blocks.at(-1)!;
  if (block === null && quiet.slice(lastEnd).every(Boolean)) {
    for (let n = lastStart; n > 0 && !lines[n - 1]!.trim(); n--) keep[n - 1] = false;
  }
  const out: string[] = [];
  for (const [n, line] of lines.entries()) {
    if (n === blocks[0]![0] && block !== null) out.push(block);
    if (keep[n]) out.push(line);
  }
  return out.join("");
}

/**
 * Read a config file as it is on disk, newlines included.
 *
 * @param path (string): the file.
 * @param shown (string): the file as shown to the user.
 * @return (string | null): the text, or null when the file does not exist.
 */
function read(path: string, shown: string): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path));
  } catch (exc) {
    if ((exc as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new ValidationError(`cannot read ${pyRepr(shown)}`);
  }
}

/**
 * Check the named agents, or find those whose config folder exists in the scope.
 *
 * @param names (string[]): the agents named on the command line.
 * @param user (boolean): whether --global was passed.
 * @param roots (Record<Scope, string>): the project and user folders.
 * @return (string[]): the agents to install for, in a stable order.
 */
function pickAgents(names: string[], user: boolean, roots: Record<Scope, string>): string[] {
  for (const name of names) {
    if (!Object.hasOwn(AGENT_SPECS, name))
      throw new ValidationError(`unknown agent ${pyRepr(name)}; choose from ${AGENTS.join(", ")}`, { field: "agents" });
  }
  if (names.length) return [...new Set(names)];
  const scope: Scope = user ? "user" : "project";
  const found = AGENTS.filter((name) => {
    const folder = join(roots[scope], AGENT_SPECS[name]!.folder);
    return AGENT_SPECS[name]!.files[scope] && existsSync(folder) && statSync(folder).isDirectory();
  });
  if (!found.length) {
    const place = user ? "your home folder" : "this folder";
    throw new ValidationError(`found no agent config folder in ${place}; name one or more of: ${AGENTS.join(", ")}`);
  }
  return found;
}

/**
 * Work out every file install would write or remove, reading them all before anything is written.
 *
 * @param names (string[]): the agents named on the command line; none means every detected one.
 * @param options ({ user: boolean; remove: boolean; command: string; args: string[]; settings: Record<string, string>; cwd: string; home: string }): the scope, whether to remove, the server command, the settings given as flags (written to the env as SELFGRAPH_*), and the project and home folders.
 * @return (Change[]): one change per file, in output order.
 */
export function planInstall(
  names: string[],
  options: {
    user: boolean;
    remove: boolean;
    command: string;
    args: string[];
    settings: Record<string, string>;
    cwd: string;
    home: string;
    existingOnly?: boolean;
  },
): Change[] {
  const settings = Object.entries(options.settings);
  const secret = secretOf(options.settings);
  const roots: Record<Scope, string> = { project: options.cwd, user: options.home };
  const changes: Change[] = [];
  for (const name of pickAgents(names, options.user, roots)) {
    const agent = AGENT_SPECS[name]!;
    if (options.user && !agent.files.user)
      throw new ValidationError(`${name} has no user-level config; run install ${name} without --global`);
    const scope: Scope = !options.user && agent.files.project ? "project" : "user";
    if (options.existingOnly) {
      const old = read(join(roots[scope], agent.files[scope]!), agent.files[scope]!);
      let present: boolean;
      if (agent.key === null)
        present = tomlLayout((old ?? "").match(/[^\n]*\n|[^\n]+$/g) ?? [], agent.files[scope]!)[0].some(([, parts]) =>
          isServerTable(parts),
        );
      else {
        const data = parseJson(old ?? "{}", "");
        if (!isPlainObject(data) || (data[agent.key] !== undefined && !isPlainObject(data[agent.key])))
          throw new ValidationError(`cannot update ${pyRepr(agent.files[scope]!)}: server config must be an object`);
        present = Object.hasOwn((data[agent.key] ?? {}) as Record<string, unknown>, SERVER);
      }
      if (!present) continue;
    }
    if (secret && scope === "project" && !options.remove)
      throw new ValidationError(
        `--${secret.replaceAll("_", "-")} holds a credential and ${agent.files[scope]} may be committed; pass ` +
          "--global to write the user config, or keep the credential in the agent's environment",
        { code: "credential_in_project", field: secret },
      );
    const entry = options.remove
      ? null
      : {
          ...(agent.stdio && { type: "stdio" }),
          command: options.command,
          args: [...options.args],
          ...(settings.length && {
            env: Object.fromEntries(settings.map(([key, value]) => [`SELFGRAPH_${key.toUpperCase()}`, value])),
          }),
        };
    for (const rel of [agent.files[scope]!, ...(name === "claude" ? [SKILL] : [])]) {
      const path = join(roots[scope], rel);
      const shown = scope === "project" ? rel : `~/${rel}`;
      const old = read(path, shown);
      let text: string | null;
      let files: Record<string, string> | undefined;
      if (rel !== SKILL) text = agent.key === null ? mergeToml(old, entry, shown) : merge(old, agent.key, entry, shown);
      else if (options.remove) {
        text = null;
        files = {};
      } else {
        files = skillFiles();
        text = files["SKILL.md"]!;
      }
      if (old !== null || text !== null)
        changes.push({
          agent: name,
          path,
          shown,
          text,
          files,
          changed:
            text !== old ||
            Object.entries(files ?? {}).some(([rel, value]) => read(join(dirname(path), rel), shown) !== value),
        });
    }
  }
  return changes;
}

/** Diff a planned file. @param change (Change): plan. @return (string[]): redacted unified diff. */
function diff(change: Change): string[] {
  const split = (text: string | null): string[] => (text ? text.replace(/\n$/, "").split("\n") : []);
  const oldText = read(change.path, change.shown) ?? "",
    newText = change.text ?? "";
  const old = split(oldText);
  const next = split(newText);
  let start = 0,
    a = old.length,
    b = next.length;
  while (start < Math.min(a, b) && old[start] === next[start]) start++;
  while (a > start && b > start && old[a - 1] === next[b - 1]) {
    a--;
    b--;
  }
  if (a === b && a === start) {
    if (oldText === newText) return [];
    start = Math.max(0, start - 1);
  }
  const token = /"(?:\\.|[^"\\])*"/g;
  const pair = /("(?:\\.|[^"\\])*")(\s*[:=]\s*)("(?:\\.|[^"\\])*")/g;
  const mask = (line: string): string =>
    line
      .replace(pair, (whole, key: string, separator: string) => {
        try {
          return /(auth|password|token|api_key)$/i.test(JSON.parse(key) as string) ? `${key}${separator}"***"` : whole;
        } catch {
          return whole;
        }
      })
      .replace(token, (whole) => {
        try {
          const value = JSON.parse(whole) as string;
          const masked = maskUri(value);
          return masked === value ? whole : JSON.stringify(masked);
        } catch {
          return whole;
        }
      })
      .replace(/([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^/\s]*@/g, "$1***@")
      .replace(/((?:auth|password|token|api_key)["']?\s*[:=]\s*)("(?:\\.|[^"\\])*"|'[^']*'|[^\s,}\]]+)/i, '$1"***"');

  return [
    `--- a/${change.shown}`,
    `+++ b/${change.shown}`,
    `@@ -${start + Number(a > start)},${a - start} +${start + Number(b > start)},${b - start} @@`,
    ...old.slice(start, a).map((line) => `-${mask(line)}`),
    ...(a === old.length && oldText && !oldText.endsWith("\n") ? ["\\ No newline at end of file"] : []),
    ...next.slice(start, b).map((line) => `+${mask(line)}`),
    ...(b === next.length && newText && !newText.endsWith("\n") ? ["\\ No newline at end of file"] : []),
  ];
}

/**
 * Write changed files, or print redacted unified diffs for a dry run.
 *
 * @param changes (Change[]): the planned changes.
 * @param dryRun (boolean): describe the changes without writing anything.
 * @return (string[]): the output lines.
 */
export function applyChanges(changes: Change[], dryRun: boolean): string[] {
  const lines: string[] = [];
  for (const c of changes) {
    let verb = !c.changed ? "unchanged" : c.text === null ? "removed" : "wrote";
    if (dryRun && c.changed) verb = `would ${c.text === null ? "remove" : "write"}`;
    lines.push(`${c.agent}: ${verb} ${c.shown}`);
    if (dryRun && c.changed) lines.push(...diff(c));
    if (dryRun || !c.changed) continue;
    if (c.files !== undefined) {
      if (c.text === null) rmSync(dirname(c.path), { recursive: true });
      else
        for (const [rel, text] of Object.entries(c.files)) {
          const target = join(dirname(c.path), rel);
          mkdirSync(dirname(target), { recursive: true });
          writeFileSync(target, text, "utf8");
          if (rel.startsWith("scripts/")) chmodSync(target, statSync(target).mode | 0o111);
        }
    } else if (c.text === null) {
      unlinkSync(c.path);
      if (!readdirSync(dirname(c.path)).length) rmdirSync(dirname(c.path));
    } else {
      mkdirSync(dirname(c.path), { recursive: true });
      writeFileSync(c.path, c.text, "utf8");
    }
  }
  if (dryRun) lines.push("Dry run: nothing was written.");
  else if (changes.some((c) => c.changed)) lines.push("Restart or reload the agent to pick up the change.");
  return lines;
}

const shellQuote = (part: string): string =>
  !part ? "''" : /[^\w@%+=:,./-]/.test(part) ? `'${part.replaceAll("'", `'"'"'`)}'` : part;

/**
 * The marked lines a git hook runs to index the code again in the background, never failing the git command.
 *
 * @param command (string[]): the command that runs the CLI.
 * @param settings (Record<string, string>): the settings given as flags, passed on as the same flags.
 * @param directories (string[]): the roots to index; none means the current folder.
 * @param prefix (string): the folder install ran in, relative to the working tree root, or empty for the root.
 * @return (string): the block, from its start marker to its end marker and newline.
 */
export function hookBlock(
  command: string[],
  settings: Record<string, string>,
  directories: string[],
  prefix: string,
): string {
  const flags = Object.entries(settings).flatMap(([key, value]) => [`--${key.replaceAll("_", "-")}`, value]);
  let run = [...command, ...flags, "code", "index", ...(directories.length ? directories : ["."])]
    .map(shellQuote)
    .join(" ");
  if (prefix) run = `cd ${shellQuote(prefix)} && ${run}`;
  return `${HOOK_START}\n(${run}) </dev/null >/dev/null 2>&1 &\n${HOOK_END}\n`;
}

/**
 * Put the selfgraph block into a hook script, replacing an earlier one, or take it out.
 *
 * @param text (string | null): the hook's text, or null when it does not exist.
 * @param block (string | null): the block, or null to remove it.
 * @return (string | null): the new text, or null when nothing but a shebang would be left.
 */
export function mergeHook(text: string | null, block: string | null): string | null {
  const found = HOOK_BLOCK.exec(text ?? "");
  if (block === null) {
    if (found === null || text === null) return text;
    const rest = text.slice(0, found.index) + text.slice(found.index + found[0].length);
    const left = rest.trim();
    return !left || (left.startsWith("#!") && !left.includes("\n")) ? null : rest;
  }
  if (found !== null && text !== null)
    return text.slice(0, found.index) + block + text.slice(found.index + found[0].length);
  if (text === null || !text.trim()) return `#!/bin/sh\n${block}`;
  return text + (text.endsWith("\n") ? "" : "\n") + block;
}

/**
 * Find the hooks folder of the git working tree holding the current folder, honouring core.hooksPath.
 *
 * @return ([string, string]): the current folder relative to the working tree root, and the hooks folder.
 */
function gitHooks(): [string, string] {
  let out: string;
  try {
    out = execFileSync("git", ["rev-parse", "--show-toplevel", "--show-prefix", "--git-path", "hooks"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    throw new ValidationError("the current folder is not in a git working tree; run code hook install inside one");
  }
  const [, prefix = "", hooks = ""] = out.split(/\r?\n/);
  return [prefix.replace(/\/+$/, ""), hooks];
}

/**
 * Work out each git hook code hook install would write or remove, reading them all before anything is written.
 *
 * @param directories (string[]): the roots the hooks index; none means the current folder.
 * @param options ({ remove: boolean; command: string[]; settings: Record<string, string> }): whether to take the selfgraph block out, the command that runs the CLI, and the settings given as flags.
 * @return (Change[]): one change per hook that exists or will.
 */
export function planHooks(
  directories: string[],
  options: { remove: boolean; command: string[]; settings: Record<string, string> },
): Change[] {
  const secret = secretOf(options.settings);
  if (secret && !options.remove)
    throw new ValidationError(
      `--${secret.replaceAll("_", "-")} holds a credential and the hook would store it; set ` +
        `SELFGRAPH_${secret.toUpperCase()} in the environment git runs in instead`,
      { field: secret },
    );
  const [prefix, hooks] = gitHooks();
  if (!options.remove) {
    for (const directory of directories) {
      if (!existsSync(directory) || !statSync(directory).isDirectory())
        throw new ValidationError(`${pyRepr(directory)} is not a directory`, { field: "directories" });
    }
  }
  const block = options.remove ? null : hookBlock(options.command, options.settings, directories, prefix);
  const changes: Change[] = [];
  for (const name of HOOKS) {
    const shown = `${hooks}/${name}`;
    const old = read(shown, shown);
    const text = mergeHook(old, block);
    if (old !== null || text !== null) changes.push({ agent: name, path: shown, shown, text, changed: text !== old });
  }
  return changes;
}

/**
 * Write, make executable, or remove each changed hook, and describe every hook in one line.
 *
 * @param changes (Change[]): the planned changes.
 * @return (string[]): the output lines.
 */
export function applyHooks(changes: Change[]): string[] {
  const lines: string[] = [];
  for (const c of changes) {
    lines.push(`${c.agent}: ${!c.changed ? "unchanged" : c.text === null ? "removed" : "wrote"} ${c.shown}`);
    if (!c.changed) continue;
    if (c.text === null) {
      unlinkSync(c.path);
      continue;
    }
    mkdirSync(dirname(c.path), { recursive: true });
    writeFileSync(c.path, c.text, "utf8");
    chmodSync(c.path, statSync(c.path).mode | 0o111);
  }
  return lines;
}

/** Build the capability server arguments. @param settings (GraphSettings): config. @return (string[]): arguments. */
export function llmServerArgs(settings: GraphSettings): string[] {
  const config = buildLlm(settings);
  if (config === null) throw new ValidationError("an LLM needs a provider and model", { code: "invalid_setting" });
  return [...SERVER_ARGS.slice(0, -2), ...llmPackages(config).flatMap((pkg) => ["-p", pkg]), ...SERVER_ARGS.slice(-2)];
}

/** Install the LLM extra. @param settings (GraphSettings): config. @param run (Function): installer. @return (void): nothing. */
export function installLlm(
  settings: GraphSettings,
  run: (command: string, args: string[]) => unknown = (command, args) =>
    execFileSync(command, args, { stdio: "inherit" }),
): void {
  const args = llmServerArgs(settings);
  try {
    run(SERVER_COMMAND, [...args.slice(0, -2), "node", "-e", ""]);
  } catch {
    throw new ValidationError("could not install the LLM extra; check the package installer and retry", {
      code: "missing_package",
    });
  }
}
