const $ = (s, r = document) => r.querySelector(s);
const h = (tag, attrs = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (k === "class") e.className = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) e.setAttribute(k, v);
  }
  for (const k of kids.flat(Infinity)) {
    if (k == null || k === false) continue;
    e.append(k.nodeType ? k : document.createTextNode(String(k)));
  }
  return e;
};
/** The access token from the printed link, kept for this tab only and taken out of the address bar. */
const TOKEN = (() => {
  const given = location.hash.match(/^#token=([\w-]+)$/)?.[1];
  if (given) {
    sessionStorage.setItem("studio-token", given);
    history.replaceState(null, "", location.pathname);
  }
  return sessionStorage.getItem("studio-token") || "";
})();
async function post(path, body) {
  const r = await fetch(path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + TOKEN,
      ...(S.namespace ? { "X-SelfGraph-Namespace": encodeURIComponent(S.namespace) } : {}),
    },
    body: JSON.stringify(body || {}),
  });
  return r.json();
}
const clock = (t) => {
  if (!t) return "";
  const d = new Date(t);
  return d.toLocaleTimeString("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
  });
};
const day = (t) =>
  new Date(t).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const begins = (r) => r.event_time || r.created_at;
const newestFirst = (a, b) => begins(b).localeCompare(begins(a)) || b.created_at.localeCompare(a.created_at);
const plural = (n, a, b) => `${n} ${n === 1 ? a : b || a + "s"}`;
const S = {
  meta: null,
  diff: null,
  rels: [],
  code: [],
  scope: "memory",
  decisions: [],
  preferences: [],
  preferencesThen: null,
  ents: {},
  current: [],
  schema: null,
  asOf: null,
};
function ent(id) {
  return (
    S.ents[id] || {
      id,
      name: id.split(":").slice(1).join(":"),
      type: id.split(":")[0],
    }
  );
}
/** Which ends of a relation type the schema limits to one current value, or null when it does not declare the type. */
function limitedSides(type) {
  const declared = S.schema?.relations?.find((r) => r.type === type);
  return declared ? ["from", "to"].filter((side) => declared[side]?.max_count === 1) : null;
}
/** The facts at both ends of a kept fact that restating it retires under the schema's limits, once `gone` are deleted. */
function displaced(r, gone) {
  const limits = S.schema?.relations?.find((x) => x.type === r.type);
  const found = ["from", "to"].flatMap((side) => {
    const max = limits?.[side]?.max_count;
    const end = side + "_entity";
    if (!max) return [];
    const rivals = S.live.filter((x) => x !== r && x.type === r.type && x[end] === r[end] && !gone.includes(x));
    const newer = rivals.filter((x) => begins(x) > begins(r));
    const older = rivals.filter((x) => begins(x) <= begins(r)).sort((a, b) => begins(b).localeCompare(begins(a)));
    return older.slice(Math.max(0, max - 1 - newer.length)).filter((x) => !x.certified_by);
  });
  return [...new Set(found)];
}
function conflicts() {
  const groups = new Map();
  const add = (side, r) => {
    const endpoint = r[side + "_entity"];
    const key = [side, r.type, endpoint].join("|");
    if (!groups.has(key)) groups.set(key, { kind: "conflict", key, side, type: r.type, subject: endpoint, rels: [] });
    groups.get(key).rels.push(r);
  };
  for (const r of S.live) {
    if (r.type === "RELATED_TO") continue;
    for (const side of limitedSides(r.type) ?? ["from"]) add(side, r);
  }
  return [...groups.values()].filter((c) => {
    if (c.rels.length < 2) return false;
    c.rels.sort(newestFirst);
    if (limitedSides(c.type)) return true;
    const kinds = new Set(c.rels.map((r) => ent(r.to_entity).type));
    return kinds.size === 1 && new Set(c.rels.map((r) => r.created_at)).size === c.rels.length;
  });
}
const STOP = new Set(
  "a all also an and any are as at be because but by can changes changing contents does each either for from given how however if in install installing instead into is it its may more new no none not occasionally of often on one only or other responding same should so some sometimes such than that the then these this those to typically u unlike up use used uses using was when where which while will with would you your".split(
    " ",
  ),
);
const isJunk = (id) => {
  const n = id.replace(/^thing:/, "");
  return (
    STOP.has(n) ||
    n.length <= 2 ||
    n.split(/[-_]/).some((seg) => seg.length >= 12 && /\d/.test(seg) && /[a-z]/.test(seg))
  );
};
const V = $("#view"),
  D = $("#sheet"),
  E = encodeURIComponent,
  url = (p, x = "") => "#/" + p + (x ? "/" + E(x) : ""),
  A = (txt, href, cl = "") => h("a", { href, class: cl }, txt),
  B = (txt, fn, cl = "") => h("button", { class: cl, onclick: fn }, txt),
  /** The rest of a list, as the list's own last row: how many are hidden, opened in place. */
  moreRow = (n, fn) => B([`${n} more`, icon("down", 14)], fn, "btn more-row"),
  /** Reset view as a fit icon: the tooltip names it. */
  resetButton = (fn) => {
    const b = h("button", { class: "fit", onclick: fn, title: "Reset view", "aria-label": "Reset view" }, icon("fit", 16));
    return b;
  },
  div = (c, ...x) => h("div", { class: c }, ...x),
  sub = (...x) => div("sub", ...x),
  code = (t) => h("code", {}, t),
  p = (...x) => h("p", {}, ...x),
  title = (t, ...x) => {
    // A long name steps down a size so it reads as a name, not a three-line poster.
    const head = h("h1", {}, t);
    if (head.textContent.length > 26) head.classList.add("long");
    return div("title", head, ...x);
  },
  bar = (t, ...x) => div("bar", h("h2", {}, t), ...x),
  fold = (t, ...x) => h("details", {}, h("summary", {}, t), ...x),
  when = (t) => new Date(t).toLocaleDateString("en-GB", { day: "numeric", month: "short" }) + " · " + clock(t),
  link = (id) => A(ent(id).name, url("entity", id)),
  src = (id) => S.versions.find((s) => s.id === id || s.source_id === id),
  ev = (id) => (S.asOf ? (S.evidence[id] || []).filter((e) => !writtenLater().has(e.source_version)) : S.evidence[id] || []),
  affected = (id) => S.current.filter((r) => [r.from_entity, r.to_entity].includes(id)),
  conf = (id) => !S.asOf && S.cases.find((c) => c.rels.some((r) => r.id === id)),
  other = (c, r) => (c.side === "from" ? r.to_entity : r.from_entity),
  writable = () => !S.meta.read_only && !S.asOf,
  caseURL = (c) => url("resolve", c.key),
  val = (c, r) => ent(other(c, r)).name;
let busy = false,
  epoch = 0,
  receipt = "",
  selection = new Set(),
  selectedNoise = "",
  noiseFilter = "Flagged",
  chosen = "";
function check(x) {
  if (!x || x.error) throw Error(String(x?.error || "No response from SelfGraph").slice(0, 240));
  return x;
}
async function call(name, args = {}) {
  return check(await post("/api/tool", { name, args }));
}
async function all(name, args = {}) {
  let cursor,
    items = [];
  do {
    let r = await call(name, { ...args, ...(cursor ? { cursor } : {}) });
    items.push(...(r.items || []));
    cursor = r.next_cursor;
  } while (cursor);
  return items;
}
async function load() {
  const started = new Date().toISOString();
  const { generation } = await post("/api/generation");
  const [meta, schema, decisions, preferences, data] = await Promise.all([
    post("/api/meta"),
    call("get_schema"),
    all("list_decisions", { limit: 1000 }),
    all("list_preferences", { limit: 1000 }),
    post("/api/records"),
  ]);
  check(data);
  const { entities, relations: stored, changes: diff } = data;
  S.ents = Object.fromEntries(entities.map((e) => [e.id, e]));
  for (const d of decisions) {
    d.alternative_entities ??= [];
    d.steps ??= [];
  }
  const rels = stored.filter((r) => !codeFact(r));
  const live = rels.filter((r) => r.is_current);
  const ends = (r) => ({ from_entity: "", to_entity: "", ...r });
  for (const key of ["relations_retired", "relations_deleted"]) diff[key] = diff[key].filter((r) => !codeFact(ends(r)));
  diff.entities_deleted = diff.entities_deleted.filter((e) => !isCode(e.id));
  const past = S.asOf ? await asOf(S.asOf) : null;
  Object.assign(S, {
    meta,
    schema: schema.result || null,
    diff,
    rels,
    live,
    code: stored.filter((r) => r.is_current && codeFact(r)),
    decisions: decisions.sort((a, b) => decidedAt(b).localeCompare(decidedAt(a))),
    preferences,
    current: past ? past.current : live,
    preferencesThen: past?.preferences ?? null,
    versions: data.versions.sort((a, b) => b.created_at.localeCompare(a.created_at)),
    evidence: {},
    texts: data.texts,
  });
  for (const x of data.evidence) (S.evidence[x.target_id] ??= []).push(x);
  S.things = entities.filter((x) => x.type === "Thing");
  S.merges = (diff.entities_merged || []).filter((m) => !m.reverted_at);
  S.flags = S.things.filter((x) => isJunk(x.id));
  listTasks();
  const name = meta.namespace === "default" ? meta.project : meta.project + " / " + meta.namespace;
  $("#project").replaceChildren(h("span", {}, name), icon("updown", 14));
  $("#project").title = name;
  $("#add").hidden = !writable();
  $("#tab-code").hidden = !entities.some(isFile);
  S.loadedAt = started;
  S.generation = generation;
  S.namespace = meta.namespace;
  $("#refresh").classList.remove("fresh");
  showAgents();
  drawTimeline();
}
/** The relations and preferences that were true at a time. */
const asOf = async (time) => {
  const { relations, preferences } = check(await post("/api/records", { as_of: time }));
  return { current: relations.filter((r) => !codeFact(r)), preferences };
};
function modal(label, ...nodes) {
  D.replaceChildren(
    div(
      "title",
      h("h2", {}, label),
      ib("close", "Close", () => D.close(), "x"),
    ),
    ...nodes.flat(Infinity).filter(Boolean),
  );
  if (!D.open) D.showModal();
  D.scrollTop = 0;
}
/** The review queue as one square per item, orange for a conflict and grey for cleanup; the open one is ringed.
    Each square jumps to its item. A long queue falls back to "n of N". */
function queueMarks(idx) {
  const n = S.tasks.length;
  if (n > 12) return sub(idx + 1 + " of " + n);
  const nameOf = (to) => {
    const c = S.cases.find((x) => caseURL(x) === to);
    if (c) return div("", ...claim(c, "?")).textContent;
    const health = HEALTH.find((x) => url("health", x.key) === to);
    return health ? health.name : to === url("noise") ? "Suspect words" : "Automatic merges";
  };
  const marks = S.tasks.map((to, i) => {
    const conflict = S.cases.some((x) => caseURL(x) === to);
    const b = h("button", { class: "qmark" + (conflict ? " hot" : "") + (i === idx ? " at" : ""), title: nameOf(to) });
    b.setAttribute("aria-label", `${i + 1} of ${n}: ${nameOf(to)}`);
    if (i === idx) b.setAttribute("aria-current", "step");
    b.onclick = () => jump(to);
    return b;
  });
  return div("qmarks", ...marks);
}
function notify(t, failed = false) {
  $("#notice").classList.toggle("failed", failed);
  $("#notice").hidden = !t;
  $("#notice").replaceChildren(h("i", { class: "led" }), h("span", {}, t || ""));
}
/** A square of colour that ties a row to its file or type in the graph. */
const pixel = (ink) => (ink ? h("i", { class: "px", style: "background:" + ink }) : "");
function jump(to) {
  if (location.hash === to) render();
  else location.hash = to;
}
function mark(text, q) {
  if (!q) return text;
  let i = text.toLowerCase().indexOf(q.toLowerCase());
  return i < 0 ? text : [text.slice(0, i), h("mark", {}, text.slice(i, i + q.length)), text.slice(i + q.length)];
}
function readSource(v, quote = "") {
  if (!v) return modal("Source not available", p("No version was returned for this fact."));
  const text = S.texts[v.id];
  const body = div("source", mark(text || "Source text is not available for this version.", quote));
  modal(
    v.source_id,
    sub(when(v.created_at), " · ", v.id),
    body,
    A("Facts from this source", url("source", v.id), "go"),
  );
  body.querySelector("mark")?.scrollIntoView({ block: "center" });
}
let laterKey = "",
  later = new Set();
/** The source versions written after the day on show, so a past view keeps their text and evidence out. */
function writtenLater() {
  const key = S.asOf + "|" + S.loadedAt;
  if (key !== laterKey) {
    laterKey = key;
    later = new Set(S.versions.filter((v) => !heldAt(v, S.asOf)).map((v) => v.id));
  }
  return later;
}
function evidence(id) {
  return ev(id).length
    ? ev(id).map((e) => B(e.source_id, () => readSource(src(e.source_version), e.quote || ent(id).name), "text"))
    : sub("No saved source");
}
function triple(r) {
  return [link(r.from_entity), " ", code(r.type), " ", link(r.to_entity)];
}
function fail(e) {
  V.replaceChildren(title("Could not read the graph"), p(e.message), B("Try again", boot, "primary"));
}
async function boot() {
  try {
    await load();
    render();
  } catch (e) {
    fail(e);
  }
}
// Each mutation is explicit, checked against the current snapshot and read back.
function fingerprint(rs) {
  return rs
    .filter((r) => r.is_current)
    .map((r) => [r.id, r.revision, r.certified_by || "", r.from_entity, r.to_entity].join(":"))
    .sort()
    .join("|");
}
async function apply(label, fn, after) {
  if (busy) return;
  busy = true;
  const done = [];
  modal("Saving");
  D.querySelector("button").remove();
  let failed, said;
  try {
    if (fingerprint((await all("list_relations", { limit: 1000 })).filter((r) => !codeFact(r))) !== fingerprint(S.live))
      throw Error("The graph changed since this page read it. Review it again first.");
    await fn(async (name, args) => {
      const result = await call(name, args);
      done.push(name);
      return result;
    });
  } catch (e) {
    failed = e;
  }
  try {
    await load();
    if (!failed) said = await after?.();
  } catch (e) {
    failed = e;
  } finally {
    busy = false;
    D.close();
  }
  notify(
    failed
      ? `${failed.message} · ${done.length} operations completed. Check the graph before retrying.`
      : said || "Saved.",
    Boolean(failed),
  );
  chosen = "";
  render();
}
function confirmChange(t, nodes, label, fn, after, destructive = true) {
  modal(
    t,
    ...nodes,
    div(
      "actions",
      B("Cancel", () => D.close()),
      B(label, () => apply(t, fn, after), destructive ? "danger" : "primary"),
    ),
  );
}
function decision(r) {
  return S.decisions.find((d) => d.status !== "reversed" && d.outcome_entity === r.to_entity);
}
function excerpt(text, quote) {
  if (!text || !quote) return quote;
  const sentences = text.match(/[^.!?\n]+(?:[.!?]+(?=\s|$)|\n|$)/g) || [];
  const at = sentences.findIndex((x) => x.includes(quote));
  return at < 0 ? quote : sentences[at].trim();
}
/** The line of a fact's source that names both ends, or failing that the nearest mention of one, for facts saved without a quote. */
function passage(r) {
  const names = (id) => [ent(id).name, ...(ent(id).aliases || [])].flatMap((n) => [n, n.split(" ")[0]]);
  const [from, to] = [names(r.from_entity), names(r.to_entity)];
  const has = (line, set) => set.some((n) => n.length > 2 && line.includes(n));
  for (const e of ev(r.id)) {
    const blocks = (S.texts[e.source_version] || "").split(/\n(?=\s*(?:[-*#|]|\d+\.|\n|[A-Z]))/).map((l) =>
      l
        .replace(/:[a-z]+(?::[a-z]+)?:`~?([^`<]+?)(?:\s*<[^>]*>)?`/g, "$1")
        .replace(/``([^`]+)``/g, "$1")
        .replace(/^[#\-*\s]+/, "")
        .replace(/\s+/g, " ")
        .replace(/^\||\|\s*$/g, "")
        .replace(/ *\| */g, " · ")
        .trim(),
    );
    const both = blocks.find((l) => has(l, from) && has(l, to));
    const found = both || blocks.find((l) => has(l, to));
    if (!found) continue;
    const short =
      found.length > 260 ? found.split(/(?<=[.!?])\s/).find((l) => has(l, to)) || found.slice(0, 260) + "…" : found;
    return both ? short : "Nearest mention: " + short;
  }
  return "";
}
function fact(r, subject = "") {
  const c = conf(r.id),
    quote = ev(r.id).find((e) => e.quote)?.quote || passage(r);
  // Is this fact right? The row answers in place: certify it, or delete it. Each opens the same confirm step as before.
  const certify = () =>
    confirmChange(
      "Certify this fact?",
      [p(...triple(r)), p("Record your approval as " + S.meta.person + ".")],
      "Certify",
      (write) => write("certify_relation", { id: r.id, by: S.meta.person }),
      null,
      false,
    );
  const remove = () =>
    confirmChange(
      "Delete this fact?",
      [
        p(...triple(r)),
        p("Removes every version, its evidence, and any decision that uses it as a step. Sources stay. This cannot be undone."),
      ],
      "Delete fact",
      (write) => write("delete_relation", { id: r.id }),
    );
  const verdict = c
    ? A(h("span", { class: "tag hot" }, "In conflict"), caseURL(c), "verdict-link")
    : div(
        "verdict",
        r.certified_by ? h("span", { class: "tag on", title: "Certified by " + r.certified_by }, "Certified") : "",
        writable() && !r.certified_by && h("button", { class: "fit", title: "Certify", "aria-label": "Certify this fact", onclick: certify }, icon("check", 15)),
        writable() && h("button", { class: "fit danger-ic", title: "Delete", "aria-label": "Delete this fact", onclick: remove }, icon("close", 15)),
      );
  const row = div(
    "row fact",
    div(
      "",
      subject
        ? div("value", link(r.from_entity === subject ? r.to_entity : r.from_entity))
        : div("triple", ...triple(r)),
      sub(quote || "No passage saved", r.certified_by ? " · Certified by " + r.certified_by : ""),
    ),
    div("sources", evidence(r.id), sub("since " + day(begins(r)))),
    verdict,
  );
  // The row and its arrow on the graph name each other: resting on either lights the other.
  row.dataset.fact = r.id;
  row.addEventListener("mouseenter", () => lightFact(r));
  row.addEventListener("mouseleave", () => markCode([]));
  row.addEventListener("focusin", () => lightFact(r));
  row.addEventListener("focusout", () => markCode([]));
  return row;
}
function priority(a, b) {
  let rank = (r) => (conf(r.id) ? 0 : r.certified_by ? 1 : r.type === "RELATED_TO" ? 3 : 2);
  return rank(a) - rank(b) || newestFirst(a, b);
}
function replacedBy(r) {
  const next = S.rels.find((x) => x.id === r.invalidated_by);
  return next
    ? sub("Replaced by ", link(next.from_entity === r.from_entity ? next.to_entity : next.from_entity))
    : null;
}
function source(id) {
  const v = src(id);
  if (!v) return V.append(title("Source unavailable"));
  if (writtenLater().has(v.id))
    return V.append(
      title("Not written yet"),
      p("This source was written after " + day(S.asOf) + "."),
      B("Back to today", () => travel(null), "primary"),
    );
  let rs = S.current.filter((x) => ev(x.id).some((e) => e.source_version === v.id));
  V.append(
    sub(v.source_id.startsWith("note:") ? "Note · " : "Source · ", when(v.created_at)),
    title(v.source_id.replace(/^note:/, "")),
    div("source", S.texts[v.id] || "No stored text is available."),
    bar(plural(rs.length, "current fact")),
    ...rs.sort(priority).map((r) => fact(r)),
    div("more", A("All changes", "#/writes"), sub(v.id)),
  );
}
const headline = (v) =>
  (S.texts[v.id] || "")
    .split("\n", 1)[0]
    .replace(/^#+\s*/, "")
    .slice(0, 160);
const synced = (v) => v.source_id.includes("/") && !v.source_id.includes(":");
function mergeView() {
  V.append(title("Automatic merges"), p("Undo any pair that is not the same thing."));
  if (!S.merges.length) V.append(p("No active merges."));
  for (const m of S.merges) {
    let name = m.absorbed?.name || m.absorbed_id,
      rewrites = m.rewrites || [];
    const preview = () =>
      confirmChange(
        "Restore " + name + "?",
        [
          p("Separates ", code(m.absorbed_id), " from ", link(m.survivor_id), "."),
          p(plural(rewrites.length, "recorded rewrite") + " to reverse."),
          ...rewrites.map((x) =>
            div(
              "row rewrite",
              code(x.original?.from_entity || x.id),
              code(x.original?.type || x.kind),
              code(x.original?.to_entity || ""),
            ),
          ),
        ],
        "Undo merge",
        (write) => write("unmerge_entity", { merge_id: m.id }),
        () => {
          if (S.merges.some((x) => x.id === m.id)) throw Error("Merge still present");
        },
      );
    V.append(
      div(
        "row merge",
        div(
          "",
          B(name, () => paintMap(m.survivor_id), "mergefocus"),
          sub(nameCase(m.absorbed_id.split(":")[0]), " from ", m.source_id),
        ),
        div("", icon("arrow", 14), " ", link(m.survivor_id), sub(ent(m.survivor_id).type)),
        sub(m.reason || "Automatic match", " · ", plural(rewrites.length, "rewrite")),
        writable() && B("Undo merge", preview, "btn"),
      ),
    );
  }
}
const reason = (e) =>
  STOP.has(e.id.slice(6))
    ? "Common word"
    : e.id.slice(6).length <= 2
      ? "Short identifier"
      : isJunk(e.id)
        ? "Encoded fragment"
        : "Unflagged";
async function dry() {
  const r = await call("maintenance_prune", {
    older_than: new Date().toISOString(),
    types: ["Thing"],
    dry_run: true,
  });
  return new Set(r.entity_ids || []);
}
async function noisePreview() {
  try {
    let allowed = await dry();
    const named = (id) =>
      decisionsOn(id).length || S.preferences.some((x) => [x.subject_entity, x.value_entity, x.about_entity].includes(id));
    const ids = [...selection].filter((id) => allowed.has(id) && !named(id));
    const rs = S.current.filter((r) => ids.includes(r.from_entity) || ids.includes(r.to_entity));
    if (!ids.length) return modal("Nothing to remove", p("Every selected word is still in use."));
    confirmChange(
      `Remove ${plural(ids.length, "word")}?`,
      [
        p(
          selection.size > ids.length && plural(selection.size - ids.length, "word") + " still in use, kept. ",
          "Sources stay. This cannot be undone.",
        ),
        div("source", ids.map((id) => ent(id).name).join(", ")),
        fold(plural(rs.length, "linked fact") + " affected", ...rs.map((r) => div("triple", ...triple(r)))),
      ],
      `Delete ${plural(ids.length, "word")}`,
      async (write) => {
        const ok = await dry();
        if (ids.some((id) => !ok.has(id))) throw Error("Eligibility changed");
        for (const id of ids) await write("delete_entity", { id });
      },
      () => {
        selection.clear();
        selectedNoise = "";
        if (ids.some((id) => S.ents[id])) throw Error("Some entities remain");
      },
    );
  } catch (e) {
    modal("Dry run failed", p(e.message));
  }
}
function noise() {
  selection = new Set([...selection].filter((id) => S.ents[id]));
  const list = (noiseFilter === "Flagged" ? S.flags : S.things).slice().sort((a, b) => a.name.localeCompare(b.name));
  let detail = div("inspect"),
    controls = div("actions words-actions"),
    words = div("wordlist");
  function update() {
    controls.replaceChildren(
      selection.size ? sub(selection.size + " selected") : "",
      selection.size
        ? B("Clear", () => {
            selection.clear();
            render();
          })
        : S.flags.length
          ? B("Select flagged", () => {
              selection = new Set(S.flags.map((e) => e.id));
              render();
            })
          : "",
      selection.size ? B("Check removals", noisePreview, "primary") : "",
    );
  }
  function show(e) {
    selectedNoise = e.id;
    paintMap(e.id);
    words.querySelectorAll("label").forEach((x) => x.classList.toggle("selected", x.dataset.id === e.id));
    detail.scrollTop = 0;
    let rs = affected(e.id),
      v = src(ev(e.id)[0]?.source_version),
      txt = S.texts[v?.id] || "",
      i = txt.indexOf(e.name);
    detail.replaceChildren(
      bar(e.name, sub(reason(e))),
      div("sources", evidence(e.id)),
      p(
        i < 0
          ? "No exact text match in the first source."
          : mark(txt.slice(Math.max(0, txt.lastIndexOf(" ", Math.max(0, i - 55)) + 1), i + 130).trim() + "…", e.name),
      ),
      bar(plural(rs.length, "linked fact")),
      ...rs.map((x) => div("triple", ...triple(x))),
    );
  }
  V.append(
    title("Suspect words", writable() && controls),
    div(
      "tabs",
      ...["Flagged", "All words"].map((k) =>
        B(
          [k === "Flagged" && pixel("#ff5719"), k, h("span", {}, k === "Flagged" ? S.flags.length : S.things.length)],
          () => {
            noiseFilter = k;
            render();
          },
          k === noiseFilter ? "active" : "",
        ),
      ),
    ),
    div("split", words, detail),
  );
  for (const e of list) {
    let box = h("input", {
      type: "checkbox",
      "aria-label": "Select " + e.name,
      checked: selection.has(e.id),
      onchange: () => {
        box.checked ? selection.add(e.id) : selection.delete(e.id);
        show(e);
        update();
      },
    });
    words.append(
      h(
        "label",
        { "data-id": e.id },
        box,
        B(e.name, () => show(e), "text"),
        sub(reason(e)),
      ),
    );
  }
  update();
  if (list.length) show(list.find((x) => x.id === selectedNoise) || list[0]);
  else words.append(p("No flagged words left."));
}
document.addEventListener("keydown", (e) => {
  if (D.open && busy && e.key === "Escape") e.preventDefault();
});
document.addEventListener("click", (e) => {
  if (e.target.closest("a") && D.open) D.close();
});
function ib(key, label, fn, style = "") {
  const b = B(icon(key), fn, "ib " + style);
  b.setAttribute("aria-label", label);
  b.title = label;
  return b;
}
function nameCase(s) {
  return s.replace(/^./, (x) => x.toUpperCase());
}
/** The kept fact restated under a one-value limit, which makes the SDK retire the older facts it displaces. */
function restated(c, r) {
  const { id, from_entity, type, to_entity, event_time, properties } = r;
  return {
    facts: { relations: [{ id, from_entity, type, to_entity, event_time, properties: properties || {} }] },
    contradiction: "supersede",
    ...(limitedSides(type) ? {} : { schema: { relations: [{ type, [c.side]: { max_count: 1 } }] } }),
  };
}
const trail = $("#trail"),
  base = $("#base"),
  paper = $("#paper");
function projectInfo() {
  const graphs = div("");
  const files = Object.values(S.ents).filter((e) => isCode(e.id) && isFile(e)).length;
  modal(
    "About this graph",
    div(
      "info-lines",
      p(code(S.meta.store), " store, namespace ", code(S.meta.namespace), "."),
      p(
        plural(Object.keys(S.ents).filter((id) => !isCode(id)).length, "entity", "entities"),
        ", ",
        plural(S.live.length, "current fact"),
        ", ",
        plural(S.decisions.length, "decision"),
        " and ",
        plural(S.versions.length, "source version"),
        S.code.length > 0 ? ", plus " + plural(files, "code file") : "",
        ".",
      ),
      p(S.schema ? "Schema with " + plural(S.schema.relations?.length || 0, "relation type") + "." : "No schema, so limits are guessed."),
      p(S.meta.read_only ? "Read-only" : "Read and write, as " + S.meta.person, ". Read at ", when(S.loadedAt), "."),
    ),
    graphs,
  );
  showGraphs(graphs);
}
/** The other graphs in this store, each a namespace, with a button that opens it here. */
async function showGraphs(box) {
  const { namespaces = [] } = await call("list_namespaces").catch(() => ({}));
  const others = namespaces.filter((n) => n.namespace !== S.meta.namespace);
  if (!others.length) return;
  box.append(
    bar("Other graphs in this store"),
    ...others.map((n) =>
      div(
        "row agent",
        div("", h("b", {}, n.namespace), sub(plural(n.entities, "entity", "entities"))),
        B("Open", () => openGraph(n.namespace), "btn"),
      ),
    ),
  );
}
async function openGraph(namespace) {
  D.close();
  try {
    await call("use_namespace", { namespace });
  } catch (e) {
    return notify(e.message, true);
  }
  S.asOf = null;
  S.namespace = "";
  history.replaceState(null, "", "#/browse");
  await boot();
}
const panelTabs = [
  ["review", "review", "Review"],
  ["browse", "layers", "Browse"],
  ["writes", "clock", "Changes"],
  ["code", "code", "Code"],
];
let activeTab = "review",
  lastRoute = "#/review",
  detailReturn = null,
  changeSelection = "";
const nav = $("#nav");
for (const [key, , label] of panelTabs) {
  const a = A([label], url(key));
  a.id = "tab-" + key;
  a.dataset.tab = key;
  a.setAttribute("role", "tab");
  a.setAttribute("aria-controls", "pane");
  if (key === "review") a.append(h("span", { class: "count" }));
  nav.append(a);
}
$("#add").append(icon("plus", 17));
$("#add").onclick = () => addNote();
$("#refresh").append(icon("refresh", 17), h("span", {}, "New writes"));
$("#refresh").onclick = async () => {
  const fresh = $("#refresh").classList.contains("fresh");
  notify("");
  await boot();
  if (!fresh) return;
  changeSelection = "";
  jump("#/writes");
};
nav.addEventListener("keydown", (e) => {
  const items = Array.from(nav.children).filter((a) => !a.hidden),
    i = items.indexOf(e.target);
  if (i < 0) return;
  if (e.key === " ") {
    e.preventDefault();
    items[i].click();
    return;
  }
  const next = {
    ArrowLeft: (i || items.length) - 1,
    ArrowRight: (i + 1) % items.length,
    Home: 0,
    End: items.length - 1,
  }[e.key];
  if (next === undefined) return;
  e.preventDefault();
  items[next].focus();
  items[next].click();
});
function workspace(page, raw) {
  const idx = S.tasks.indexOf(raw),
    isReview = idx >= 0,
    detail = ["entity", "source", "decision", "path"].includes(page);
  if (!detail) {
    activeTab = ["writes", "browse", "code"].includes(page) ? page : page === "decisions" ? "browse" : "review";
    detailReturn = null;
  } else if (!detailReturn || (S.scope === "code") !== (activeTab === "code")) {
    const home = S.scope === "code" ? "code" : activeTab === "code" ? "browse" : activeTab;
    detailReturn = home === activeTab ? lastRoute : "#/" + home;
    activeTab = home;
  }
  if (!detail) lastRoute = raw;
  for (const a of nav.children) {
    const key = a.dataset.tab,
      selected = key === activeTab;
    a.classList.toggle("active", selected);
    a.tabIndex = selected ? 0 : -1;
    a.setAttribute("aria-selected", String(selected));
  }
  $("#pane").setAttribute("aria-labelledby", "tab-" + activeTab);
  const folder = raw.startsWith("#/code/");
  trail.hidden = !isReview && !detail && !folder;
  const to = (dir) => jump(S.tasks[(idx + dir + S.tasks.length) % S.tasks.length]);
  if (isReview)
    trail.replaceChildren(
      A([icon("back"), "All items"], "#/review", "queue-open"),
      S.tasks.length > 1
        ? div(
            "step",
            ib("left", "Previous item", () => to(-1)),
            queueMarks(idx),
            ib("right", "Next item", () => to(1)),
          )
        : "",
    );
  else if (detail)
    trail.replaceChildren(
      B([icon("back"), panelTabs.find((x) => x[0] === activeTab)[2]], () => jump(detailReturn), "queue-open"),
      page === "source" ? sub("Source version") : "",
    );
  else if (folder) trail.replaceChildren(A([icon("back"), "All code"], "#/code", "queue-open"), sub("Folder"));
  else trail.replaceChildren();
  $("#tab-review .count").textContent = S.tasks.length || "";
  $("#project").onclick = projectInfo;
  paper.dataset.page = page;
}
function defaultId() {
  return (
    S.cases[0]?.rels[0].from_entity ||
    S.current.find((r) => r.certified_by)?.from_entity ||
    S.current[0]?.from_entity ||
    Object.keys(S.ents)[0]
  );
}
function mapSource(id) {
  const rs = S.current.filter((r) => ev(r.id).some((e) => e.source_version === id));
  return (
    rs.sort(priority)[0]?.from_entity || Object.keys(S.ents).find((key) => ev(key).some((e) => e.source_version === id))
  );
}
async function render() {
  if (!S.tasks || busy) return;
  const turn = ++epoch;
  D.close();
  try {
    let raw = location.hash || "#/review";
    if (!location.hash && !S.tasks.length) raw = S.live.length || !S.code.length ? "#/browse" : "#/code";
    let [, page, ...rest] = raw.split("/"),
      id = decodeURIComponent(rest.join("/"));
    V.replaceChildren();
    base.replaceChildren();
    V.scrollTop = 0;
    S.scope =
      ["code", "path"].includes(page) || (page === "entity" && isCode(id))
        ? "code"
        : page === "writes"
          ? "changes"
          : "memory";
    document.body.dataset.scope = S.scope;
    leaveBrain(S.asOf ? "" : raw);
    workspace(page, raw);
    const reviewing = !["browse", "decisions", "decision", "writes", "source", "entity"].includes(page);
    if (S.asOf && (reviewing || S.scope === "code")) {
      if (page === "review") paintReview();
      else if (page === "resolve" && mapId) presentGraph(fullData(), mapId);
      else if (S.scope !== "code") paintAll();
      return V.append(
        title(S.scope === "code" ? "Code needs today" : "Review needs today"),
        p(S.scope === "code" ? "The code index keeps only today's code. " : "", "You are reading " + day(S.asOf) + "."),
        B("Back to today", () => travel(null), "primary"),
      );
    }
    const c = page === "resolve" ? S.cases.find((x) => x.key === id) : null;
    if (page !== "resolve") chosen = "";
    if (page === "path") return await codePath(...rest.map(decodeURIComponent));
    if (S.scope === "code") return page === "entity" ? codeItem(id) : codeHome(id);
    if (page === "decision") {
      paintMap(id);
      return decisionView(id);
    }
    const target = { entity: id, source: mapSource(id), merges: S.merges[0]?.survivor_id, noise: selectedNoise }[page];
    if (page === "review") paintReview();
    else if (page === "decisions" && S.decisions.length) paintDecisions();
    else if (page === "decisions" || page === "health") paintAll();
    else if (page !== "browse")
      if (page === "source" && !target) {
        blankMap("No linked entities", "This source has no current facts to map.");
      } else if (page === "source") {
        const sourceFacts = factsForVersions([id]);
        if (sourceFacts.length) paintSubset(sourceFacts, "Source");
        else paintMap(target);
      } else if (page !== "writes") paintMap(c?.subject || target || defaultId(), c);
    if (!S.versions.length && !S.current.length && !Object.keys(S.ents).length) return emptyGraph();
    if (page === "resolve") return resolve(c);
    if (page === "browse") return browse(id);
    if (page === "noise") return noise();
    if (page === "merges") return mergeView();
    if (page === "health") return healthView(id);
    if (page === "decisions") return decisions();
    if (page === "writes") return writes(id);
    if (page === "source") return source(id);
    if (page === "entity") return entity(id);
    review();
  } catch (e) {
    fail(e);
  }
}
let keepNotice = false;
window.addEventListener("hashchange", () => {
  if (location.hash.startsWith("#token=")) return location.reload();
  if (!keepNotice) notify("");
  keepNotice = false;
  render();
});
