const DECISIONS_SHOWN = 3;
const decidedAt = (d) => d.event_time || d.created_at;
const decisionURL = (d) => url("decision", d.id);
const heldAt = (x, time) => !time || begins(x) <= time;
/** The preferences of the day on show: those true then on a past day, else the current ones. */
const shownPreferences = () => (S.asOf && S.preferencesThen) || S.preferences;

/** Decisions and preferences drawn as part of the graph: a decision as a node joined to who, what, and what it passed over. */
function reasons() {
  const links = shownPreferences().map((x) => ({
    id: x.id,
    ends: [x.subject_entity, x.value_entity],
    label: x.stance === "preference" ? "PREFERS" : "AVOIDS",
    timestamp: begins(x),
    to: url("entity", x.subject_entity),
  }));
  for (const d of S.decisions) {
    const join = (id, label) =>
      links.push({
        id: [d.id, label, id].join("#"),
        ends: [d.id, id],
        label,
        timestamp: decidedAt(d),
        to: decisionURL(d),
      });
    if (d.actor_entity) join(d.actor_entity, "DECIDED_BY");
    if (d.outcome_entity) join(d.outcome_entity, "CHOSE");
    for (const id of d.alternative_entities) join(id, "PASSED_OVER");
  }
  return {
    nodes: S.decisions.map((d) => ({ id: d.id, name: d.title, type: "Decision" })),
    links: links.filter((l) => l.ends.every((id) => S.ents[id] || id.startsWith("decision:"))),
  };
}

const decisionsOn = (id) =>
  S.decisions.filter(
    (d) =>
      heldAt({ event_time: decidedAt(d) }, S.asOf) &&
      ([d.actor_entity, d.outcome_entity, ...d.alternative_entities].includes(id) ||
        d.steps.some((s) => [s.from_entity, s.to_entity].includes(id))),
  );

function decisionRow(d) {
  const reversed = d.status === "reversed" && h("span", { class: "tag" }, "Reversed");
  const el = A(
    [
      div("", div("claim", h("b", {}, d.title), reversed), sub(d.rationale || d.summary || "No reason saved")),
      icon("right", 15),
    ],
    decisionURL(d),
    "task",
  );
  lightOnRest(el, [d.id, d.actor_entity, d.outcome_entity, ...d.alternative_entities].filter(Boolean));
  return el;
}

const decidedBy = (time) => S.decisions.filter((d) => heldAt({ event_time: decidedAt(d) }, time));

function latestDecisions() {
  const held = decidedBy(S.asOf);
  if (!held.length) return null;
  return div(
    "tasks",
    A([h("h2", {}, "Decisions"), h("span", {}, held.length), icon("right", 14)], "#/decisions", "kindhead"),
    ...held.slice(0, DECISIONS_SHOWN).map(decisionRow),
  );
}

function decisions() {
  const held = decidedBy(S.asOf);
  const none = S.decisions.length ? "None was made by this day." : "Your agent has saved none yet.";
  V.append(
    title(plural(held.length, "decision")),
    held.length ? div("tasks", ...held.map(decisionRow)) : p(none),
  );
}

/** What `retrieve` gives an agent about a decision, or its own words when it names no entity to start from. */
async function decisionBrief(d) {
  const ids = [d.outcome_entity, d.actor_entity].filter(Boolean);
  if (!ids.length) return `Decision: ${d.title}${d.rationale ? "; rationale " + d.rationale : ""}`;
  return (await call("retrieve", { entity_ids: ids, depth: 1, ...(S.asOf ? { as_of: S.asOf } : {}) })).context;
}

function decisionView(id) {
  const d = S.decisions.find((x) => x.id === id);
  if (!d) return V.append(title("Decision not found"), A("All decisions", "#/decisions"));
  if (!decidedBy(S.asOf).includes(d))
    return V.append(title("Not decided yet"), p("This decision was made after the day you are reading."), A("All decisions", "#/decisions"));
  const step = (s) => {
    const r = S.rels.find((x) => x.id === s.relation_id) || S.code.find((x) => x.id === s.relation_id);
    return div("step-fact", r ? triple(r) : code(s.relation_id), !r?.is_current && sub("No longer true"));
  };
  const sources = ev(d.id);
  const read = sources.map((e) => src(e.source_version)).find((v) => S.texts[v?.id]);
  V.append(
    title(
      d.title,
      handTo(() => decisionBrief(d)),
    ),
    sub("Decision · ", day(decidedAt(d)), d.status !== "completed" && " · " + nameCase(d.status)),
    h("blockquote", { class: "why" }, d.rationale || d.summary || "No reason was saved."),
    div(
      "picks",
      d.outcome_entity && div("pick chosen", h("i", { class: "led" }), link(d.outcome_entity), sub("Chose")),
      ...d.alternative_entities.map((x) => div("pick passed", h("i", { class: "led" }), link(x), sub("Passed over"))),
    ),
    d.actor_entity ? div("by", sub("Decided by ", link(d.actor_entity))) : "",
    d.steps.length > 0 ? div("facts", bar("Based on"), ...d.steps.map(step)) : "",
    div("facts decision-source", bar("Source", div("files", evidence(d.id))), read ? div("passage", mark(S.texts[read.id], sources[0].quote)) : ""),
  );
}

function tastes(id) {
  const held = shownPreferences().filter(
    (x) => heldAt(x, S.asOf) && [x.subject_entity, x.value_entity, x.about_entity].includes(id),
  );
  if (!held.length) return null;
  return div(
    "facts",
    bar("Preferences", sub(held.length)),
    ...held.map((x) =>
      div(
        "row fact",
        div(
          "",
          div(
            "value",
            x.subject_entity !== id && [link(x.subject_entity), " "],
            x.stance === "preference" ? "Prefers " : "Avoids ",
            x.value_entity === id ? ent(id).name : link(x.value_entity),
          ),
          sub("For ", words(x.key), x.about_entity && [" in ", link(x.about_entity)]),
        ),
        div("sources", evidence(x.id), sub("since " + day(begins(x)))),
      ),
    ),
  );
}
