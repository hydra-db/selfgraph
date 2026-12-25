const AGENTS = {
  claude: "Claude Code",
  codex: "Codex",
  cursor: "Cursor",
  vscode: "VS Code",
  gemini: "Gemini CLI",
  windsurf: "Windsurf",
};
const POLL = 5000;

/** A button that copies what `text` returns, which may take a call to build. */
function copier(label, text, cl = "btn") {
  const button = B(label, copy, cl);
  async function copy() {
    button.disabled = true;
    try {
      await navigator.clipboard.writeText(await text());
      button.replaceChildren("Copied");
    } catch (e) {
      button.replaceChildren("Copy failed");
      button.title = e.message;
    }
    button.disabled = false;
    setTimeout(() => button.replaceChildren(...[label].flat()), 1600);
  }
  return button;
}

const installFor = (name) => `${S.meta.install} ${name}`;
const connected = () => Object.keys(AGENTS).filter((name) => S.meta.agents[name] === "same");

function showAgents() {
  const using = connected();
  $("#agents").replaceChildren(
    ...(using.length ? [h("span", { class: "marks" }, ...using.map((n) => brandMark(n, 16))), h("span", {}, using.map((n) => AGENTS[n]).join(", "))] : [h("span", {}, "Connect an agent")]),
  );
  $("#agents").classList.toggle("on", using.length > 0);
}

/** The install command itself, shown in full: click it to copy. After a copy it says what is left to do. */
function commandField(name, label) {
  const line = installFor(name);
  const next = sub("");
  const field = B([code(line), h("span", { class: "cmd-act" }, icon("copy", 15))], copy, "cmd");
  field.setAttribute("aria-label", "Copy " + line);
  async function copy() {
    try {
      await navigator.clipboard.writeText(line);
      field.classList.add("done");
      field.querySelector(".cmd-act").replaceChildren(icon("check", 15));
      next.replaceChildren(`Copied. Run it in ${S.meta.project}, then restart ${label}.`);
      listen();
    } catch (e) {
      next.replaceChildren("Copy failed: " + e.message);
    }
  }
  return [field, next];
}

/** While the Agents dialog is open, checks every few seconds whether an agent has connected, so its row turns green by itself. */
let listening = 0;
function listen() {
  if (listening) return;
  const tick = async () => {
    if (!D.open || !D.querySelector(".row.agent")) return void (listening = 0);
    const meta = await post("/api/meta").catch(() => null);
    if (meta?.agents && JSON.stringify(meta.agents) !== JSON.stringify(S.meta.agents)) {
      S.meta.agents = meta.agents;
      showAgents();
      D.querySelector(".agents").replaceChildren(...agentRows());
    }
    listening = setTimeout(tick, 3000);
  };
  listening = setTimeout(tick, 3000);
}

/** Connected agents as rows, then one command for the rest: pick the agent, the command changes, click it to copy. */
let pickedAgent = null;
function agentRows() {
  const entries = Object.entries(AGENTS);
  const on = entries.filter(([name]) => S.meta.agents[name] === "same");
  const off = entries.filter(([name]) => S.meta.agents[name] !== "same");
  const rows = on.map(([name, label]) => div("row agent on", h("b", {}, brandMark(name, 20), label), h("span", { class: "tag on" }, "Connected")));
  if (!off.length) return rows;
  if (!off.some(([name]) => name === pickedAgent)) pickedAgent = off[0][0];
  const slot = div("agent-cmd");
  const paint = () => {
    const [name, label] = off.find(([n]) => n === pickedAgent);
    picker.querySelectorAll("button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.agent === name)));
    slot.replaceChildren(...commandField(name, label), S.meta.agents[name] === "other" ? sub("Uses another graph") : "");
  };
  const picker = div(
    "agent-pick",
    ...off.map(([name, label]) => {
      const b = B([brandMark(name, 16), label], () => ((pickedAgent = name), paint()));
      b.dataset.agent = name;
      return b;
    }),
  );
  paint();
  return [...rows, div("row agent add", picker, slot)];
}

const connectSteps = () => [
  p("Run the command in ", code(S.meta.project), ", then restart the agent."),
  div("agents", ...agentRows()),
];

$("#agents").onclick = () => modal("Agents", ...connectSteps());

function emptyGraph() {
  V.append(title("Connect an agent"), ...connectSteps(), p("What it saves shows up here on its own."));
}

/** Hands a prompt to the agent: says where it goes, shows what it says before you copy, and where to paste it after. */
function handTo(text) {
  const toName = connected()[0];
  const to = AGENTS[toName];
  const label = to ? "Hand to " + to : "Copy prompt";
  const glyph = () => (toName ? brandMark(toName, 15) : icon("copy", 15));
  const button = B([glyph(), label], copy, "hand");
  const wrap = h("span", { class: "hand-wrap" }, button);
  let card = null;
  let built = null;
  const build = () =>
    (built ??= Promise.resolve()
      .then(text)
      .catch((e) => {
        built = null;
        throw e;
      }));
  async function peek() {
    if (!card) {
      card = div("hand-card", div("hand-text", "…"), sub(to ? `Copies this prompt. Paste it in ${to}.` : "Copies this prompt for your agent."));
      wrap.append(card);
    }
    card.classList.add("open");
    card.querySelector(".hand-text").textContent = await build().catch((e) => "Could not build the prompt: " + e.message);
  }
  const hide = () => card?.classList.remove("open");
  let wait = 0;
  wrap.addEventListener("mouseenter", () => (wait = setTimeout(peek, 250)));
  wrap.addEventListener("mouseleave", () => (clearTimeout(wait), hide()));
  button.addEventListener("focus", peek);
  button.addEventListener("blur", hide);
  async function copy() {
    try {
      await navigator.clipboard.writeText(await build());
      button.replaceChildren(icon("check", 15), to ? "Copied. Paste in " + to : "Copied");
      button.classList.add("done");
    } catch (e) {
      button.replaceChildren("Copy failed");
    }
    setTimeout(() => {
      button.replaceChildren(glyph(), label);
      button.classList.remove("done");
    }, 2400);
  }
  return wrap;
}

const graphName = () =>
  `the selfgraph graph${S.meta.namespace === "default" ? "" : ` (namespace "${S.meta.namespace}")`}`;

/** One conflict as an agent needs it: the open statement, then each value with its ids, date, and source. */
function caseBrief(c) {
  const subject = `${ent(c.subject).name} (${c.subject})`;
  const values = c.rels.map((r) => {
    const from = ev(r.id).map((e) => e.source_id);
    return `- ${val(c, r)} (${other(c, r)}), true since ${begins(r)}, ${from.length ? "source " + from.join(", ") : "no source"}, id ${r.id}`;
  });
  return [c.side === "from" ? `${subject} ${c.type} ?` : `? ${c.type} ${subject}`, ...values].join("\n");
}

/** The prompt that hands conflicts to an agent, with the calls that settle them and what to do when they are refused. */
function handoff(cases) {
  const guessed = [...new Set(cases.filter((c) => !c.limited).map((c) => `${c.type} (${c.side})`))];
  return [
    `Settle ${cases.length === 1 ? "this conflict" : `these ${cases.length} conflicts`} in ${graphName()}. Each lists values that should not all be true now.`,
    cases.map(caseBrief).join("\n\n"),
    [
      "For each:",
      "1. Find the value that is true now. Read the sources with retrieve and entity_ids, then check this project. If that does not settle it, ask me.",
      '2. Retire older values: insert_facts with the true relation (from_entity, type, to_entity, event_time) and contradiction "supersede".',
      ...(guessed.length
        ? [
            `   The schema sets no limit on ${guessed.join(", ")}. If both values can be true, leave them. Otherwise add schema {"relations": [{"type": TYPE, SIDE: {"max_count": 1}}]}.`,
          ]
        : []),
      "3. Delete a wrong value that is not older than the true one: delete_relation with its id. Ask me first.",
      "If a call fails with profile_required or tool_not_served, tell me the true value and I will settle it in Studio.",
    ].join("\n"),
  ].join("\n\n");
}

/** What `retrieve` gives an agent about one entity. */
async function recalled(id) {
  const found = await call("retrieve", { entity_ids: [id], depth: 1, ...(S.asOf ? { as_of: S.asOf } : {}) });
  return found.context;
}

/** Whether anything was written since a time: the namespace's write token, or a diff on a store that keeps none. */
async function changedSince(since) {
  const { generation } = await post("/api/generation").catch(() => ({}));
  if (generation) return generation !== S.generation;
  if (generation === undefined) return false;
  const { events } = await post("/api/tool", { name: "graph_diff", args: { since, timeline: true, limit: 1 } }).catch(() => ({}));
  return Boolean(events?.length);
}
/** Looks for writes made elsewhere since the last read, so an agent's work shows without a reload. */
async function watch() {
  let wait = POLL;
  if (!document.hidden && !busy && S.loadedAt && !$("#refresh").classList.contains("fresh")) {
    const since = S.loadedAt;
    const asked = Date.now();
    if ((await changedSince(since)) && since === S.loadedAt) {
      if (Object.keys(S.ents).length) $("#refresh").classList.add("fresh");
      else await boot();
    }
    wait = Math.max(POLL, (Date.now() - asked) * 20);
  }
  setTimeout(watch, wait);
}
