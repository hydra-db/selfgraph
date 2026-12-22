const LANE = 18;
const ROW = 34;
const MAX_LANES = 10;
const MAX_HEADS = 8;
const DIFF_ROWS = 30;
const KINDS = { certified: "Certified", retired: "Retired", deleted: "Deleted", merged: "Merged" };

const said = (r) => [link(r.from_entity), ` ${words(r.type)} `, link(r.to_entity)];

/** Every stored write as a commit, newest first. The keys name what it wrote, so branches can find both their ends. */
function commits() {
  const made = [];
  const commit = (at, keys, kind, text, more = {}) =>
    made.push({ at, keys, kind, text, adds: [], drops: [], decisions: [], names: [], versions: [], ...more });
  const wrote = new Map();
  const put = (key, x) => {
    for (const e of ev(x.id)) {
      if (!wrote.has(e.source_version)) wrote.set(e.source_version, { adds: [], decisions: [], names: [] });
      const held = wrote.get(e.source_version)[key];
      if (!held.includes(x)) held.push(x);
    }
  };
  for (const r of S.rels) put("adds", r);
  for (const d of S.decisions) put("decisions", d);
  for (const e of Object.values(S.ents)) if (!isCode(e.id)) put("names", e);
  const from = (vs) => {
    const all = (key) => [...new Set(vs.flatMap((v) => wrote.get(v.id)?.[key] || []))];
    return { adds: all("adds"), decisions: all("decisions"), names: all("names"), versions: vs };
  };
  const folders = new Map();
  const runs = new Map();
  for (const v of S.versions) {
    if (/^(git-)?commit:/.test(v.source_id)) continue;
    if (S.ents["file:" + v.source_id]) {
      const run = v.created_at.slice(0, 16);
      if (!runs.has(run)) runs.set(run, []);
      runs.get(run).push(v);
      continue;
    }
    if (!synced(v)) {
      commit(v.created_at, [v.id], "source", [v.source_id], { detail: headline(v), ...from([v]) });
      continue;
    }
    const key = v.source_id.split("/")[0] + v.created_at.slice(0, 19);
    if (!folders.has(key)) folders.set(key, []);
    folders.get(key).push(v);
  }
  for (const vs of folders.values())
    commit(
      vs[0].created_at,
      vs.map((v) => v.id),
      "source",
      ["Synced " + vs[0].source_id.split("/")[0] + "/"],
      {
        detail: plural(vs.length, "file"),
        ...from(vs),
      },
    );
  for (const vs of runs.values())
    commit(
      vs[0].created_at,
      vs.map((v) => v.id),
      "source",
      [A("Indexed code", "#/code")],
      { detail: plural(vs.length, "file"), versions: vs },
    );
  for (const d of S.decisions.filter((d) => !ev(d.id).length))
    commit(d.created_at, ["decided:" + d.id], "source", ["Decided ", A(d.title, decisionURL(d))], {
      detail: d.rationale || d.summary,
      decisions: [d],
    });
  for (const x of S.preferences.filter((x) => !ev(x.id).length))
    commit(
      x.created_at,
      ["preferred:" + x.id],
      "source",
      [link(x.subject_entity), x.stance === "preference" ? " prefers " : " avoids ", link(x.value_entity)],
      {
        detail: "For " + words(x.key),
      },
    );
  for (const r of S.rels.filter((r) => !ev(r.id).length))
    commit(r.created_at, ["added:" + r.id], "source", ["Added ", ...said(r)], { adds: [r] });
  for (const r of S.rels.filter((r) => r.certified_at))
    commit(r.certified_at, ["certified:" + r.id], "certified", ["Certified ", ...said(r)], {
      detail: "By " + r.certified_by,
    });
  for (const r of S.diff.relations_retired || [])
    commit(r.invalidated_known_at || r.invalidated_at, ["retired:" + r.id], "retired", ["Retired ", ...said(r)], {
      detail: replacedBy(r),
      drops: [r],
    });
  for (const d of S.diff.relations_deleted || [])
    commit(
      d.deleted_at,
      ["deleted:" + d.id],
      "deleted",
      ["Deleted ", ent(d.from_entity || "").name, " ", d.type ? words(d.type) : d.id, " ", ent(d.to_entity || "").name],
      { drops: [d] },
    );
  for (const d of S.diff.entities_deleted || [])
    commit(d.deleted_at, ["deleted:" + d.id], "deleted", ["Deleted entity ", code(d.id)]);
  for (const m of S.diff.entities_merged || []) {
    const kind = nameCase(m.absorbed_id.split(":")[0]);
    const name = `${m.absorbed?.name || m.absorbed_id} (${kind})`;
    commit(m.created_at, ["merged:" + m.id], "merged", ["Merged ", name, " into ", link(m.survivor_id)]);
    if (m.reverted_at)
      commit(m.reverted_at, ["restored:" + m.id], "source", ["Restored ", name, " from ", link(m.survivor_id)]);
  }
  return made.filter((c) => c.at && heldAt({ event_time: c.at }, S.asOf)).sort((a, b) => b.at.localeCompare(a.at));
}

/** The oldest write that stated any of these facts, as its place in the log, which is where their branch forks. */
function forkOf(facts, rows) {
  const at = facts.flatMap((r) => [...ev(r.id).map((e) => e.source_version), "added:" + r.id].map((k) => rows.get(k)));
  return Math.max(...at.filter((i) => i !== undefined));
}
const logRowsOf = (list) => new Map(list.flatMap((c, i) => c.keys.map((key) => [key, i])));

/** Facts that left the main line, as branches between rows of the log. A conflict stays open up to its own row at the top, and a retired fact joins again where it was retired. The newest fork takes the nearest lane, so no fork crosses another. */
function branches(list, heads) {
  const rows = logRowsOf([...heads.map(() => ({ keys: [] })), ...list]);
  const found = heads.map((c, to) => {
    const at = [...new Set(c.rels.map((r) => forkOf([r], rows)))].filter(Number.isFinite).sort((a, b) => b - a);
    return { from: at[0], to, open: true, dots: at.slice(1), facts: c.rels };
  });
  const joined = new Map();
  for (const r of S.diff.relations_retired || []) {
    const [from, to] = [forkOf([r], rows), rows.get("retired:" + r.id)];
    if (!Number.isFinite(from) || !(to < from)) continue;
    const key = from + "/" + to;
    if (!joined.has(key)) joined.set(key, { from, to, open: false, dots: [], facts: [] });
    joined.get(key).facts.push(r);
  }
  const lanes = [];
  return [...found.filter((b) => b.from !== undefined), ...joined.values()]
    .sort((a, b) => a.from - b.from || b.to - a.to)
    .map((b) => {
      let lane = lanes.findIndex((held) => held.every((x) => x.from < b.to || x.to > b.from));
      if (lane < 0) lane = lanes.push([]) - 1;
      lanes[lane].push(b);
      return { ...b, lane: lane + 1 };
    })
    .filter((b) => b.lane <= MAX_LANES);
}

function drawLanes(list, heads, lines) {
  const x = (lane) => 8 + lane * LANE;
  const y = (row) => row * ROW + ROW / 2;
  const total = heads.length + list.length;
  const art = svg("svg", {
    class: "lanes",
    width: x(Math.max(0, ...lines.map((b) => b.lane))) + 8,
    height: total * ROW,
    "aria-hidden": "true",
  });
  art.append(svg("path", { class: "trunk", d: `M${x(0)} ${y(heads.length)}V${y(total - 1)}` }));
  for (const b of [...lines].sort((a, z) => z.lane - a.lane)) {
    const [from, to, across] = [y(b.from), y(b.to), x(b.lane)];
    const bend = Math.min(ROW, (from - to) / 2);
    const out = `M${x(0)} ${from}C${x(0)} ${from - bend * 0.8} ${across} ${from - bend * 0.2} ${across} ${from - bend}`;
    const back = `V${to + bend}C${across} ${to + bend * 0.2} ${x(0)} ${to + bend * 0.8} ${x(0)} ${to}`;
    const path = svg("path", { class: b.open ? "open" : "past", "data-to": b.to, d: out + (b.open ? `V${to}` : back) });
    const label = svg("title");
    label.textContent = b.facts.map(plain).join("\n");
    path.append(label);
    art.append(path);
    for (const row of b.dots) art.append(svg("circle", { class: "rival", cx: across, cy: y(row), r: 3.5 }));
    if (b.open) art.append(svg("circle", { class: "open", cx: across, cy: to, r: 5 }));
  }
  list.forEach((c, i) => {
    art.append(svg("circle", { class: c.kind, cx: x(0), cy: y(i + heads.length), r: 5 }));
  });
  // The write on show: a ring round its dot that slides along the trunk to the next one picked.
  art.append(svg("circle", { class: "ring", cx: x(0), cy: 0, r: 9 }));
  return art;
}

const KEEP =
  "No fact was saved from this. For each source below, call insert_text with the same text and source_id, and facts holding what is worth keeping. Name any source that holds nothing worth keeping.";
const withText = (v) => `${v.source_id}:\n${S.texts[v.id] || "(text not stored)"}`;

/** A change as an agent needs it: what it added and removed with ids, its source, and how to read what came after. */
function changeBrief(c) {
  const line = (r) => `- ${r.from_entity || "?"} ${r.type || "?"} ${r.to_entity || "?"}, id ${r.id}`;
  const part = (name, rows) => rows.length > 0 && [name, ...rows].join("\n");
  return [
    `A change in ${graphName()}, saved ${c.at}: ${c.label}.`,
    part("Added:", c.adds.map(line)),
    part("Removed:", c.drops.map(line)),
    part(
      "Decisions:",
      c.decisions.map((d) => `- ${d.title}, id ${d.id}`),
    ),
    part(
      "Sources:",
      c.versions.map((v) => `- ${v.source_id}, version ${v.id}`),
    ),
    unread(c) ? [KEEP, ...c.versions.map(withText)].join("\n\n") : "",
    `To read everything saved after it, call graph_diff with since "${c.at}".`,
  ]
    .filter(Boolean)
    .join("\n\n");
}
/** Whether a source was stored but nothing it says became a fact. */
const unread = (c) =>
  c.kind === "source" && c.versions.length > 0 && !c.adds.length && !c.decisions.length && !isCodeRun(c);
const isCodeRun = (c) => c.versions.some((v) => S.ents["file:" + v.source_id]);

/** What the graph held right after a write: its facts, and the conflicts open at that point. */
function heldAfter(c) {
  const now = factsAt(momentFacts(), c.at);
  const open = S.cases.filter((k) => k.rels.filter((r) => now.has(r.id)).length > 1);
  return div(
    "held",
    h("span", {}, h("b", {}, String(now.size)), now.size === 1 ? " fact held" : " facts held"),
    open.length
      ? A([h("b", {}, String(open.length)), open.length === 1 ? " conflict open" : " conflicts open"], caseURL(open[0]), "hot")
      : h("span", {}, "no conflict open"),
  );
}
/** The selected change as a diff. */
function showChange(c) {
  const live = new Set(S.live.map((r) => r.id));
  const line = (sign) => (r) => {
    const open = sign === "+" && conf(r.id);
    return div(
      "diff " + (sign === "+" ? "add" : "drop"),
      h("i", {}, sign),
      div("", ...(r.from_entity ? triple(r) : [code(r.id)])),
      open
        ? A("Conflict", caseURL(open), "tag hot")
        : sign === "+" && !live.has(r.id) && h("span", { class: "tag" }, "Retired since"),
    );
  };
  const group = (name, rows, to) => {
    if (!rows.length) return null;
    const list = div("", ...rows.slice(0, DIFF_ROWS).map(to));
    if (rows.length > DIFF_ROWS)
      list.append(moreRow(rows.length - DIFF_ROWS, () => list.replaceChildren(...rows.map(to))));
    return div("change", bar(name, sub(rows.length)), list);
  };
  const one = c.versions.length === 1 && c.versions[0];
  const text = one && S.texts[one.id];
  V.replaceChildren(
    ...[
      title(
        h("span", {}, ...c.text),
        handTo(() => changeBrief(c)),
      ),
      sub(KINDS[c.kind] ? KINDS[c.kind] + " " : "Saved ", when(c.at)),
      heldAfter(c),
      c.detail && !text && !c.decisions.length && !(c.versions.length > 1) && p(c.detail),
      unread(c) && p("No fact was saved from this."),
      group("Removed", c.drops, line("-")),
      group("Added", c.adds, line("+")),
      group("Decisions", c.decisions, decisionRow),
      !c.adds.length &&
        c.names.length > 0 &&
        div("change", bar("Names", sub(c.names.length)), div("names", ...c.names.map((e) => link(e.id)))),
      text && div("change", bar("Source", A(one.source_id, url("source", one.id), "open")), div("source", text)),
      c.versions.length > 1 &&
        group("Files", c.versions, (v) =>
          div("file", isCodeRun(c) && S.ents["file:" + v.source_id]
            ? A(v.source_id, url("entity", "file:" + v.source_id))
            : A(v.source_id, url("source", v.id)))),
    ].filter(Boolean),
  );
  V.scrollTop = 0;
}

/** Every write as a git log: the graph and one line each on the canvas, the selected one as a diff beside it. */
function writes(key) {
  const list = commits();
  const log = $("#log");
  if (!list.length) {
    log.replaceChildren();
    $("#legend").replaceChildren();
    return V.append(title("Changes"), p("Nothing has been written yet."));
  }
  const at = logRowsOf(list);
  const heads = (S.asOf ? [] : S.cases)
    .slice(0, MAX_HEADS)
    .map((c) => ({ ...c, fork: forkOf(c.rels, at) }))
    .sort((a, b) => b.fork - a.fork);
  const lines = branches(list, heads);
  const rows = list.map((c, i) => {
    c.label = div("", ...c.text).textContent;
    const at = new Date(c.at).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
    const before = i && new Date(list[i - 1].at).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
    const el = h(
      "button",
      { class: "commit", "data-key": c.keys[0] },
      h("b", {}, c.label),
      h("span", { class: "gist" }, c.detail?.textContent ?? c.detail ?? ""),
      unread(c) && h("span", { class: "tag" }, "No facts"),
      i === 0 && h("span", { class: "tag on" }, "Now"),
      h(
        "span",
        { class: "stat" },
        c.adds.length > 0 && h("ins", {}, "+" + c.adds.length),
        c.drops.length > 0 && h("del", {}, "−" + c.drops.length),
      ),
      h("time", {}, at === before ? clock(c.at) : at + " " + clock(c.at)),
    );
    el.onclick = () => pick(i);
    return el;
  });
  const pick = (i) => {
    changeSelection = list[i].keys[0];
    lastRoute = url("writes", changeSelection);
    history.replaceState(null, "", lastRoute);
    rows.forEach((el, n) => {
      el.setAttribute("aria-pressed", String(n === i));
      el.tabIndex = n === i ? 0 : -1;
    });
    const ring = log.querySelector(".lanes .ring");
    if (ring) {
      ring.style.transform = `translateY(${(i + heads.length) * ROW + ROW / 2}px)`;
      requestAnimationFrame(() => ring.classList.add("ready"));
    }
    showChange(list[i]);
    showMoment(list, i);
    keepInView(log, rows[i]);
  };
  const lit = (i, el) => {
    const light = (on) => () => {
      const art = log.querySelector(".lanes");
      art.classList.toggle("lit", on);
      art.querySelector(`path[data-to="${i}"]`)?.classList.toggle("hot", on);
    };
    el.onmouseenter = el.onfocus = light(true);
    el.onmouseleave = el.onblur = light(false);
    return el;
  };
  const open = heads.map((c, i) =>
    lit(
      i,
      A(
        [
          h("span", { class: "tag hot" }, "Conflict"),
          h("span", { class: "gist" }, ...claim(c, c.rels.map((r) => val(c, r)).join(" or "))),
          h("span", { class: "act" }, "Settle"),
        ],
        caseURL(c),
        "commit head",
      ),
    ),
  );
  log.replaceChildren(div("history", drawLanes(list, heads, lines), div("rows", ...open, ...rows)));
  momentCanvas();
  log.onkeydown = (e) => {
    const step = { ArrowDown: 1, ArrowUp: -1, j: 1, k: -1 }[e.key];
    const to = step && rows.indexOf(document.activeElement) + step;
    if (!rows.includes(document.activeElement) || !rows[to]) return;
    e.preventDefault();
    pick(to);
    rows[to].focus();
  };
  const merged = lines.filter((b) => !b.open).length;
  $("#legend").replaceChildren(
    h("span", { class: "mapinfo" }, plural(list.length, "write")),
    ...(S.cases.length ? [A(plural(S.cases.length, "open conflict"), "#/review", "key open")] : []),
    ...(merged ? [h("span", { class: "key past" }, "Retired later")] : []),
  );
  const want = key || changeSelection;
  const start = Math.max(
    0,
    list.findIndex((c) => c.keys.includes(want)),
  );
  pick(start);
}

/* The graph as it stood at the selected write, drawn above the log. It is rebuilt from the times the store keeps:
   a fact holds from its created_at until it is retired (invalidated_known_at) or deleted (deleted_at), and a merge
   undone in thought puts a fact back on the entity it was first saved against. Nothing here reads today's graph as the past. */
const MOMENT_FADE = 140;
const MOMENT_RAIL = 36;

/** Scrolls only the log so the selected row stays visible, never the page. */
function keepInView(box, row) {
  const [b, r] = [box.getBoundingClientRect(), row.getBoundingClientRect()];
  const room = ROW;
  if (r.top < b.top + room) box.scrollTop -= b.top + room - r.top;
  else if (r.bottom > b.bottom - room) box.scrollTop += r.bottom - (b.bottom - room);
}

function momentCanvas() {
  let el = $("#moment");
  if (!el) {
    el = svg("svg", { id: "moment", "aria-hidden": "true" });
    const defs = svg("defs");
    for (const [id, cls] of [["moment-tip", ""], ["moment-tip-add", "add"], ["moment-tip-hot", "hot"]]) {
      const marker = svg("marker", {
        id,
        viewBox: "0 0 8 8",
        refX: 7,
        refY: 4,
        markerWidth: 7,
        markerHeight: 7,
        markerUnits: "userSpaceOnUse",
        orient: "auto",
      });
      marker.append(svg("path", { d: "M0 0.5L8 4L0 7.5z", class: cls }));
      defs.append(marker);
    }
    el.append(defs);
    $("#log").before(el);
  }
  return el;
}

/** Every fact the store still knows about, today's and the retired or deleted ones, with when it held. */
function momentFacts() {
  const seen = new Map();
  for (const r of S.rels) seen.set(r.id, { r, from: r.created_at, until: r.invalidated_known_at || null });
  for (const r of S.diff.relations_retired || [])
    if (!seen.has(r.id) && r.from_entity && r.created_at)
      seen.set(r.id, { r, from: r.created_at, until: r.invalidated_known_at || r.invalidated_at || null });
  for (const r of S.diff.relations_deleted || [])
    if (!seen.has(r.id) && r.from_entity && r.to_entity && r.created_at)
      seen.set(r.id, { r, from: r.created_at, until: r.deleted_at });
  return seen;
}

/** A merge rewrote facts onto the surviving entity; before it, they pointed at the absorbed one. */
function endsAt(r, t, undo = new Set()) {
  let [from, type, to] = [r.from_entity, r.type, r.to_entity];
  const merges = (S.diff.entities_merged || [])
    .filter((m) => m.created_at > t || undo.has(m.id) || (m.reverted_at && m.reverted_at <= t))
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
  for (const m of merges)
    for (const w of m.rewrites || []) {
      if (w.kind !== "relation") continue;
      const [a, b] = [w.rewritten, w.original];
      if (a.from_entity === from && a.type === type && a.to_entity === to) [from, to] = [b.from_entity, b.to_entity];
    }
  return [from, to];
}

/** What held at a time, inclusive: fact id to its ends then. A write's facts carry its own timestamp. */
function factsAt(facts, t, undo) {
  const held = new Map();
  if (!t) return held;
  for (const [id, f] of facts) if (f.from <= t && (!f.until || f.until > t)) held.set(id, endsAt(f.r, t, undo));
  return held;
}

function momentName(id) {
  const e = S.ents[id];
  if (e) return { id, label: e.name || id, type: e.type };
  for (const m of S.diff.entities_merged || [])
    if (m.absorbed_id === id) return { id, label: m.absorbed?.name || id, type: m.absorbed?.type || nameCase(id.split(":")[0]) };
  return { id, label: id.split(":").slice(1).join(":") || id, type: nameCase(id.split(":")[0]) };
}

/** The facts one write touched: what it stated, retired, deleted, certified, or moved in a merge. */
function touchedBy(c, facts) {
  const ids = new Set([...c.adds, ...c.drops].map((r) => r.id).filter((id) => facts.has(id)));
  for (const key of c.keys) {
    const [kind, id] = [key.split(":")[0], key.slice(key.indexOf(":") + 1)];
    if (["certified", "added", "retired", "deleted"].includes(kind) && facts.has(id)) ids.add(id);
    if (kind === "merged" || kind === "restored") {
      const m = (S.diff.entities_merged || []).find((x) => x.id === id);
      for (const w of m?.rewrites || []) {
        if (w.kind !== "relation") continue;
        const r = S.rels.find(
          (x) => x.from_entity === w.rewritten.from_entity && x.type === w.rewritten.type && x.to_entity === w.rewritten.to_entity,
        );
        if (r) ids.add(r.id);
      }
    }
  }
  return ids;
}

let momentKey = "";
/** The picture on the moment canvas now, so the next write's picture can grow out of it. */
let momentView = null;
/** Draws the graph as it stood at write i of the log, with what that write changed marked on it. */
function showMoment(list, i) {
  const canvas = momentCanvas();
  const c = list[i];
  if (momentKey === c.keys[0] + "|" + S.loadedAt) return;
  momentKey = c.keys[0] + "|" + S.loadedAt;
  const facts = momentFacts();
  // After the write: everything held at its time. Before it: the same graph without what this write itself did,
  // so writes that share a timestamp (a folder sync and the merges it caused) still show their own change.
  // Merges stamped with the same time ran as one step: each records its rewrites from the original ends straight
  // to the final ones, so there is no state between them. Before such a merge, all of them are undone.
  const own = c.keys.filter((k) => k.startsWith("merged:")).map((k) => k.slice(7));
  const merges = S.diff.entities_merged || [];
  const pair = merges.filter((m) => own.includes(m.id));
  const together = merges.filter((m) => pair.some((p) => p.created_at === m.created_at)).map((m) => m.id);
  const now = factsAt(facts, c.at);
  const earlier = list.slice(i + 1).find((x) => x.kind === "source" && x.versions.length && x.at < c.at)?.at || "";
  const added = new Set(c.adds.filter((r) => now.has(r.id) && r.created_at > earlier).map((r) => r.id));
  const undo = new Set(together);
  const before = new Map();
  for (const [id, e] of now) if (!added.has(id)) before.set(id, undo.size ? endsAt(facts.get(id).r, c.at, undo) : e);
  for (const r of c.drops) if (facts.has(r.id)) before.set(r.id, endsAt(facts.get(r.id).r, c.at));
  const touched = touchedBy(c, facts);
  // A conflict this write is part of brings its rival values along, so both read as current side by side.
  const open = S.cases.filter((k) => k.rels.filter((r) => now.has(r.id)).length > 1);
  for (const k of open) if (k.rels.some((r) => touched.has(r.id))) for (const r of k.rels) touched.add(r.id);
  const rivals = new Set(open.flatMap((k) => k.rels.map((r) => r.id)));
  const ends = (id) => now.get(id) || before.get(id);
  let keep = new Set(touched);
  if (touched.size) {
    // One step of context around what the write touched, from facts that held on either side of it.
    const near = new Set([...touched].flatMap((id) => ends(id) || []));
    if (near.size <= FLAT)
      for (const [id, e] of [...before, ...now]) if (e.some((x) => near.has(x))) keep.add(id);
  } else if (pair.length) {
    // A merge that moved no fact: the survivor with what it was already part of.
    const near = new Set(pair.map((m) => m.survivor_id));
    for (const [id, e] of now) if (e.some((x) => near.has(x))) keep.add(id);
  } else keep = new Set(now.keys());
  const links = [];
  const add = (id, e, tag) => links.push({ id: id + tag, fact: id, ends: e, label: facts.get(id).r.type });
  for (const id of keep) {
    const [a, b] = [now.get(id), before.get(id)];
    if (a) add(id, a, "@now");
    if (b && (!a || a.join() !== b.join())) add(id, b, "@before");
  }
  // A merge always shows its pair: the absorbed entity as it was, the one it became.
  if (!links.length && !pair.length) for (const [id, e] of now) links.push({ id: id + "@now", fact: id, ends: e, label: facts.get(id).r.type });
  for (const m of pair) links.push({ id: m.id + "@merge", fact: m.id, ends: [m.absorbed_id, m.survivor_id], label: "" });
  const named = new Set([...links.flatMap((l) => l.ends), ...pair.flatMap((m) => [m.absorbed_id, m.survivor_id])]);
  const data = { nodes: [...named].map(momentName), links };
  const box = (node, cls, ...parts) => {
    const el = svg("g", { class: cls });
    el.append(svg("title", {}, `${node.label}\n${node.type}`), ...parts);
    return el;
  };
  const grip = () => svg("path", { class: "grip" });
  const { width, height } = canvas.getBoundingClientRect();
  // Fewer columns rather than names too small to read: the same floor the main canvas keeps.
  let room = width;
  let view = drawMemory(data, { focus: null, limit: FLAT, width: room - MOMENT_RAIL * 2, height: height - 24, box, grip });
  while (fitMoment(canvas, view, width, height) < SMALLEST && columnsIn(room) > 2) {
    room -= (CELL.w + CELL.gapX) * SMALLEST;
    view = drawMemory(data, { focus: null, limit: FLAT, width: room - MOMENT_RAIL * 2, height: height - 24, box, grip });
  }
  const status = (f) => {
    const id = f.id;
    if (id.endsWith("@merge")) return "merge";
    const fact = id.replace(/@(now|before)$/, "");
    const was = id.endsWith("@before");
    if (rivals.has(fact) && now.has(fact) && !was) return "rival";
    if (!was && added.has(fact)) return "add";
    if (before.has(fact) && (!now.has(fact) || was)) return "ended";
    if (touched.has(fact)) return "touched";
    return "";
  };
  // Before: what held just ahead of this write, each fact on the ends it had then.
  const beforeShown = {
    links: new Set(links.filter((l) => before.has(l.fact) && (l.id.endsWith("@before") || before.get(l.fact).join() === l.ends.join())).map((l) => l.id)),
    nodes: new Set([...before.values()].flat()),
  };
  const nowShown = { links: new Set(links.filter((l) => l.id.endsWith("@now")).map((l) => l.id)), nodes: new Set([...now.values()].flat()) };
  for (const m of pair) {
    beforeShown.nodes.add(m.absorbed_id);
    beforeShown.nodes.add(m.survivor_id);
    nowShown.nodes.add(m.survivor_id);
    nowShown.links.add(m.id + "@merge");
  }
  const survivors = new Set(pair.map((m) => m.survivor_id));
  const picture = view.picture;
  picture.classList.add("still");
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const was = still ? new Map() : onScreen(momentView);
  const old = canvas.querySelector(":scope > g");
  stopGlide();
  old?.remove();
  canvas.append(picture);
  if (was.size) {
    const k = fitMoment(canvas, view, width, height);
    morph({ before: was, old, oldView: momentView, view, picture, k, host: canvas });
  }
  momentView = view;
  holdMemory(view, beforeShown);
  const mark = () => {
    holdMemory(view, nowShown);
    const lit = new Set();
    const kindOf = new Map(
      view.lines.map((line) => {
        const kinds = line.facts.map(status);
        return [line, ["merge", "rival", "add", "ended", "touched"].find((k) => kinds.includes(k)) || ""];
      }),
    );
    // Name the changed links only while they are few enough to read; a bulk write shows its shape, not its words.
    const speak = [...kindOf.values()].filter(Boolean).length <= 6;
    for (const line of view.lines) {
      const kind = kindOf.get(line);
      for (const k of ["merge", "add", "rival", "ended", "touched"]) {
        line.el.classList.toggle(k, k === kind);
        line.words.classList.toggle(k, k === kind && speak);
      }
      if (kind === "ended" || kind === "merge") line.el.classList.remove("gone", "quiet");
      const said = [...new Set(line.facts.map((f) => spoken(f.label)))].join(", ");
      line.words.textContent = kind === "merge" ? "" : (kind === "add" ? "+ " : "") + clip(said, 20);
      if (kind) [line.from, line.to].forEach((id) => lit.add(id + "|" + kind));
    }
    spreadWords(view.lines.filter((line) => speak && kindOf.get(line)).map((line) => line.words));
    for (const { el, id } of view.dots) {
      const fresh = nowShown.nodes.has(id) && !beforeShown.nodes.has(id);
      const gone = !nowShown.nodes.has(id) && beforeShown.nodes.has(id);
      el.classList.toggle("add", fresh);
      el.classList.toggle("rival", view.lines.some((l) => l.to === id && l.el.classList.contains("rival")));
      el.classList.toggle("ended", gone);
      el.classList.toggle("touched", survivors.has(id));
      if (gone) el.classList.remove("gone");
    }
    canvas.classList.toggle("marked", lit.size > 0 && view.lines.length > lit.size);
  };
  const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (calm) {
    picture.classList.remove("still");
    mark();
    return;
  }
  picture.getBoundingClientRect();
  requestAnimationFrame(() => {
    picture.classList.remove("still");
    mark();
  });
}

/** Moves labels that would cover each other apart, by dy so a redraw of their x and y keeps the gap. */
function spreadWords(labels) {
  const [step, room] = [15, 4];
  const placed = [];
  for (const el of labels) {
    const wide = el.getComputedTextLength();
    if (!wide) continue;
    const [x, y] = ["x", "y"].map((k) => Number(el.getAttribute(k)));
    const left = el.getAttribute("text-anchor") === "middle" ? x - wide / 2 : x;
    const free = (dy) =>
      placed.every((p) => left > p.right + room || left + wide < p.left - room || Math.abs(y + dy - p.y) >= step);
    const dy = [0, -1, 1, -2, 2, -3, 3].map((n) => n * step).find(free) ?? 0;
    el.setAttribute("dy", dy);
    placed.push({ left, right: left + wide, y: y + dy });
  }
}

/** Fits the picture above the log on the page rail, never larger than life. */
function fitMoment(canvas, view, width, height) {
  const spots = [...view.spot.values()];
  if (!spots.length || !width) return 1;
  const [xs, ys] = [spots.map((p) => p.x), spots.map((p) => p.y)];
  const box = {
    l: Math.min(...xs) - CELL.w / 2,
    r: Math.max(...xs) + CELL.w / 2 + LOOP,
    t: Math.min(...ys) - CELL.h / 2 - 12,
    b: Math.max(...ys) + CELL.h / 2 + 12,
  };
  const room = { w: width - MOMENT_RAIL * 2, h: height - 24 };
  const k = Math.min(room.w / (box.r - box.l), room.h / (box.b - box.t), 1);
  const x = MOMENT_RAIL + (room.w - (box.r - box.l) * k) / 2 - box.l * k;
  const y = 12 + (room.h - (box.b - box.t) * k) / 2 - box.t * k;
  view.picture.setAttribute("transform", `translate(${x} ${y}) scale(${k})`);
  return k;
}
