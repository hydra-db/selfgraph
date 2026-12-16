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
  const using = connected().map((name) => AGENTS[name]);
  $("#agents").replaceChildren(using.length ? using.join(", ") : "Connect an agent");
  $("#agents").classList.toggle("on", using.length > 0);
}

function agentRows() {
  return Object.entries(AGENTS).map(([name, label]) => {
    const state = S.meta.agents[name];
    return div(
      "row agent",
      h("b", {}, label),
      state === "same"
        ? h("span", { class: "tag on" }, "Connected")
        : copier(state === "other" ? "Copy command to switch" : "Copy command", () => installFor(name)),
      state === "other" && sub("Uses another graph"),
    );
  });
}

const connectSteps = () => [
  p("Run the command in ", code(S.meta.project), ", then restart the agent."),
  ...agentRows(),
];

$("#agents").onclick = () => modal("Agents", ...connectSteps());

function emptyGraph() {
  V.append(title("Connect an agent"), ...connectSteps(), p("What it saves shows up here on its own."));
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

/** Looks for writes made elsewhere since the last read, so an agent's work shows without a reload. */
async function watch() {
  let wait = POLL;
  if (!document.hidden && !busy && S.loadedAt && !$("#refresh").classList.contains("fresh")) {
    const since = S.loadedAt;
    const asked = Date.now();
    const { events } = await post("/api/tool", {
      name: "graph_diff",
      args: { since, timeline: true, limit: 1 },
    }).catch(() => ({}));
    wait = Math.max(POLL, (Date.now() - asked) * 20);
    if (events?.length && since === S.loadedAt) {
      if (Object.keys(S.ents).length) $("#refresh").classList.add("fresh");
      else await boot();
    }
  }
  setTimeout(watch, wait);
}
