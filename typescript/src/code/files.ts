import { constants, type Stats } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { basename, join, sep } from "node:path";
import { maskUri, ValidationError } from "../errors.js";
import { comparePy, isPlainObject, pyRepr } from "../internal/py.js";
import { CODE_LIMITS, type CodeLimits, type CodeNotice, type CodeSkip } from "../models.js";
import { checkOptions, requireInt, typeName } from "../validate.js";
import { ignored, parseRules, type Rule } from "./ignore.js";
import { DATA, languageFor } from "./languages.js";
import type { SourceFile } from "./model.js";

export const MAX_ROOTS = 8;
export const SKIPPED_NAMES: ReadonlySet<string> = new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  "vendor",
  "dist",
  "build",
  "coverage",
  ".next",
  ".nuxt",
  ".cache",
  ".venv",
  "venv",
  "target",
  "release",
  ".turbo",
  "__pycache__",
]);
export const IGNORE_FILES = [".gitignore", ".selfgraphignore"] as const;
const NESTED_CONFIGS: Record<string, string> = { "go.mod": "go", "Cargo.toml": "rust" };
const GENERATED = /(?:\.min\.[cm]?js|\.d\.[cm]?ts|\.generated\.[jt]sx?)$/i;
const IGNORE_FILE_BYTES = 65_536;
const LIMIT_KEYS = Object.keys(CODE_LIMITS);
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const LENIENT = new TextDecoder("utf-8", { ignoreBOM: true });

export interface Walk {
  files: SourceFile[];
  skipped: CodeSkip[];
  notices: CodeNotice[];
  ignored: number;
  entries: number;
  bytes: number;
}

/**
 * Validate the roots of one code graph and return their real paths and the prefix of each root's paths.
 *
 * @param roots (string[]): one to eight directories.
 * @return (Promise<[string[], string[]]>): the real paths, and per root the prefix its source ids take: "" for a single root, else the root's directory name. Throws ValidationError for a missing, linked, overlapping, or duplicate root.
 */
export async function checkRoots(roots: string[]): Promise<[string[], string[]]> {
  if (!roots.length || roots.length > MAX_ROOTS) {
    throw new ValidationError(`code index takes between 1 and ${MAX_ROOTS} root directories, got ${roots.length}`);
  }
  const real: string[] = [];
  for (const root of roots) {
    if (typeof root !== "string" || !root) throw new ValidationError("each code root must be a non-empty path");
    let info: Stats;
    try {
      info = await lstat(root);
    } catch {
      throw new ValidationError(`code root ${pyRepr(maskUri(root))} does not exist`);
    }
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new ValidationError(
        `code root ${pyRepr(maskUri(root))} must be a directory, not a file or a symbolic link`,
      );
    }
    real.push(await realpath(root));
  }
  for (let i = 0; i < real.length; i++) {
    for (let j = 0; j < real.length; j++) {
      const a = real[i]!;
      const b = real[j]!;
      if (i !== j && (a === b || a.startsWith(b.replace(/[\\/]+$/, "") + sep))) {
        throw new ValidationError(
          `code roots must not overlap: ${pyRepr(maskUri(roots[i]!))} and ${pyRepr(maskUri(roots[j]!))}`,
        );
      }
    }
  }
  const names = real.map((path) => basename(path));
  if (real.length > 1 && new Set(names).size < names.length) {
    throw new ValidationError("code roots must have different directory names, since each one prefixes its paths");
  }
  return [real, names.map((name) => (real.length > 1 ? `${name}/` : ""))];
}

/**
 * Validate code index bounds, filling the ones not given with their defaults.
 *
 * @param value (unknown): the bounds to change, or null for the defaults.
 * @return (CodeLimits): the bounds; throws ValidationError for an unknown name or a value that is not a positive integer.
 */
export function limitsOf(value: unknown): CodeLimits {
  if (value == null) return { ...CODE_LIMITS };
  if (!isPlainObject(value)) {
    throw new ValidationError(`limits must be a mapping of limit name to count, got ${typeName(value)}`);
  }
  checkOptions("code.index limits", value, LIMIT_KEYS);
  const out: CodeLimits = { ...CODE_LIMITS };
  for (const [key, count] of Object.entries(value)) {
    if (count === undefined) continue;
    requireInt(`limits.${key}`, count);
    if (count < 1) throw new ValidationError(`limits.${key} must be at least 1, got ${count}`);
    out[key as keyof CodeLimits] = count;
  }
  return out;
}

/**
 * Read a regular file without following a link, or null when it is larger than the limit.
 *
 * @param path (string): the file path.
 * @param limit (number): the most bytes to read.
 * @return (Promise<Uint8Array | null>): the content, or null when the file holds more than limit bytes.
 */
async function readBounded(path: string, limit: number): Promise<Uint8Array | null> {
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error("not a regular file");
    if (info.size > limit) return null;
    const buffer = Buffer.alloc(limit + 1);
    let size = 0;
    while (size <= limit) {
      const { bytesRead } = await handle.read(buffer, size, limit + 1 - size, size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    return size > limit ? null : buffer.subarray(0, size);
  } finally {
    await handle.close();
  }
}

export interface WalkOptions {
  languages: readonly string[] | null;
  patterns: string[];
  limits: CodeLimits;
  available: (language: string) => boolean;
}

/**
 * Find and read the source files under each root, skipping what the ignore rules, bounds, and languages exclude.
 *
 * @param roots (string[]): the real root paths.
 * @param prefixes (string[]): the source id prefix of each root.
 * @param options (WalkOptions): the language ids to index (null for all), extra ignore patterns applied at each root after its ignore files, the bounds, and a check that a language's grammar is installed.
 * @return (Promise<Walk>): the files in path order, the skipped files with reasons, the notices, and the ignored count.
 */
export async function walk(roots: string[], prefixes: string[], options: WalkOptions): Promise<Walk> {
  const { languages, limits, available } = options;
  const out: Walk = { files: [], skipped: [], notices: [], ignored: 0, entries: 0, bytes: 0 };
  const extra = parseRules(options.patterns.join("\n"), "");
  const skip = (path: string, reason: string, message: string) => out.skipped.push({ path, reason, message });
  const notice = (path: string, code: string, message: string) => out.notices.push({ path, line: null, code, message });
  const visit = async (index: number, directory: string, rel: string, rules: Rule[]): Promise<void> => {
    const prefix = prefixes[index]!;
    let names: string[];
    try {
      names = (await readdir(directory)).sort(comparePy);
    } catch {
      notice(prefix + rel, "unreadable_directory", "the directory cannot be read");
      return;
    }
    const local = [...rules];
    for (const name of IGNORE_FILES) {
      if (!names.includes(name)) continue;
      try {
        const data = await readBounded(join(directory, name), IGNORE_FILE_BYTES);
        if (data === null) throw new Error("too large");
        local.splice(local.length - extra.length, extra.length, ...parseRules(LENIENT.decode(data), rel), ...extra);
      } catch {
        const path = prefix + (rel ? `${rel}/` : "") + name;
        notice(path, "unreadable_ignore_file", "the ignore file cannot be read; its rules are not applied");
      }
    }
    for (const name of names) {
      out.entries++;
      if (out.entries > limits.entries) {
        throw new ValidationError(
          `code index exceeds ${limits.entries} directory entries; index a narrower folder, ` +
            "add .selfgraphignore rules, or raise the entries limit",
        );
      }
      const path = join(directory, name);
      const child = rel ? `${rel}/${name}` : name;
      let info: Stats;
      try {
        info = await lstat(path);
      } catch {
        continue;
      }
      const isDir = info.isDirectory();
      if (info.isSymbolicLink() || name.startsWith(".") || SKIPPED_NAMES.has(name) || ignored(local, child, isDir)) {
        out.ignored++;
        continue;
      }
      if (isDir) {
        await visit(index, path, child, local);
        continue;
      }
      if (!info.isFile()) continue;
      const sourceId = prefix + child;
      const reader = Object.hasOwn(NESTED_CONFIGS, name) ? NESTED_CONFIGS[name]! : null;
      if (rel && reader !== null && (languages === null || languages.includes(reader))) {
        notice(
          sourceId,
          "nested_project_file",
          `${name} is read only at the top of a root, so imports through it are not resolved; ` +
            `index ${prefix + rel} as a root of its own`,
        );
      }
      const lang = languageFor(name);
      if (lang === null) {
        skip(sourceId, "unsupported", "no language is indexed for this file type");
        continue;
      }
      if (GENERATED.test(name)) {
        skip(sourceId, "generated", "minified, generated, or declaration file");
        continue;
      }
      if (languages !== null && !languages.includes(lang.id)) {
        skip(sourceId, "not_selected", `${lang.name} is not among the selected languages`);
        continue;
      }
      if (lang.grammar === null) {
        skip(
          sourceId,
          "no_grammar",
          `${lang.name} is recognized but not parsed: no grammar is published at one version for both SDKs`,
        );
        continue;
      }
      if (!available(lang.id)) {
        skip(sourceId, "grammar_missing", `the ${lang.name} grammar is not installed`);
        continue;
      }
      if (out.files.length >= limits.files) {
        throw new ValidationError(
          `code index exceeds ${limits.files} source files; index a narrower folder, ` +
            "add .selfgraphignore rules, or raise the files limit",
        );
      }
      let data: Uint8Array | null;
      try {
        data = await readBounded(path, limits.file_bytes);
      } catch {
        skip(sourceId, "unreadable", "the file cannot be read");
        continue;
      }
      if (data === null) {
        skip(sourceId, "too_large", `the file is larger than ${limits.file_bytes} bytes`);
        continue;
      }
      if (data.includes(0)) {
        skip(sourceId, "binary", "binary file");
        continue;
      }
      let text: string;
      try {
        text = UTF8.decode(data);
      } catch {
        skip(sourceId, "not_utf8", "the file is not valid UTF-8 text");
        continue;
      }
      out.bytes += data.length;
      if (out.bytes > limits.total_bytes) {
        throw new ValidationError(
          `code index exceeds ${limits.total_bytes} bytes of source; index a narrower folder, ` +
            "add .selfgraphignore rules, or raise the total_bytes limit",
        );
      }
      out.files.push({ root: index, path: child, source_id: sourceId, language: lang.id, text });
    }
  };
  for (let index = 0; index < roots.length; index++) await visit(index, roots[index]!, "", [...extra]);
  headers(out.files, available);
  return out;
}

/**
 * Read a header as the language that claims it when its root holds that language's sources and it uses its syntax.
 *
 * @param files (SourceFile[]): the files found, whose language is changed in place.
 * @param available ((language: string) => boolean): reports whether a language's grammar is installed.
 * @return (void): nothing.
 */
function headers(files: SourceFile[], available: (language: string) => boolean): void {
  for (const lang of DATA.languages) {
    const rule = lang.headers;
    if (rule === undefined || !available(lang.id)) continue;
    const syntax = new RegExp(rule.syntax);
    const roots = new Set(files.filter((f) => f.language === lang.id).map((f) => f.root));
    for (const f of files) {
      const ext = f.path.slice(f.path.lastIndexOf(".")).toLowerCase();
      if (roots.has(f.root) && f.language === rule.from && rule.extensions.includes(ext) && syntax.test(f.text)) {
        f.language = lang.id;
      }
    }
  }
}
