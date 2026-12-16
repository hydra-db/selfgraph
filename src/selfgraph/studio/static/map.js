let mapId = "",
  hotCase = null,
  lastGraph = null,
  graphData = null;
let graphState = { data: null, focus: null, limit: 0 };
let memoryView = null;
/** The graph over all time, laid out once so that choosing a day only shows and hides parts of it. */
function fullData() {
  if (lastGraph === S.rels && graphData) return graphData;
  const why = reasons();
  const facts = S.rels
    .filter((r) => S.ents[r.from_entity] && S.ents[r.to_entity])
    .map((r) => ({ id: r.id, ends: [r.from_entity, r.to_entity], label: r.type }));
  const links = [...facts, ...why.links];
  const linked = new Set(links.flatMap((l) => l.ends));
  const shown = Object.values(S.ents).filter((e) => linked.has(e.id) || !isCode(e.id));
  const nodes = [...shown, ...why.nodes].map((e) => ({ id: e.id, label: e.name || e.id, type: e.type }));
  lastGraph = S.rels;
  return (graphData = { nodes, links });
}
/** What of the all-time graph holds at the chosen time. An entity is hidden in the past until a fact names it. */
function shownParts() {
  return partsOf(S.current, S.asOf);
}
function partsOf(facts, time = null) {
  const why = reasons();
  const links = why.links.filter((l) => !time || l.timestamp <= time);
  const named = [...facts.flatMap((r) => [r.from_entity, r.to_entity]), ...links.flatMap((l) => l.ends)];
  return {
    links: new Set([...facts, ...links].map((x) => x.id)),
    nodes: new Set(time ? named : [...Object.keys(S.ents), ...why.nodes.map((n) => n.id)]),
  };
}
const drawn = (data, shown = shownParts()) => data.links.filter((l) => shown.links.has(l.id));
const sameDrawing = (a, b) => {
  const same = (x, y) => x.length === y.length && x.every((item, i) => item.id === y[i].id);
  return a === b || Boolean(a && b && same(a.links, b.links) && same(a.nodes, b.nodes));
};
let subset = null,
  scopeLabel = "",
  showAll = false;
function factsForVersions(versions) {
  const set = new Set(versions);
  return S.current.filter((r) => ev(r.id).some((e) => set.has(e.source_version)));
}
function memoryBox(node, cls, ...parts) {
  const el = svg("g", { class: cls, tabindex: 0, role: "link", "aria-label": node.label });
  el.append(svg("title", {}, `${node.label}\n${node.type}`), ...parts);
  el.onmouseenter = el.onfocus = () => markCode([node.id]);
  el.onmouseleave = el.onblur = () => markCode([]);
  el.onclick = () => panned < 4 && openNode(node.id);
  el.onkeydown = (evt) => evt.key === "Enter" && openNode(node.id);
  return el;
}
function memoryGrip(line) {
  const el = svg("path", { class: "grip", d: line.el.getAttribute("d"), tabindex: -1 });
  const name = (id) => fullData().nodes.find((n) => n.id === id).label;
  const said = [...new Set(line.facts.map((f) => spoken(f.label)))].join(", ");
  el.append(svg("title", {}, `${name(line.from)} ${said} ${name(line.to)}`));
  el.onmouseenter = () => light(new Set(), new Set([line.from, line.to]), new Set([line]));
  el.onmouseleave = () => markCode([]);
  el.onclick = () => panned < 4 && openLink(line);
  return el;
}
function updateGraph(patch) {
  const { data, focus, limit } = graphState;
  graphState = { ...graphState, ...patch };
  if (S.scope !== "memory") return;
  const moved = data !== graphState.data || focus !== graphState.focus || limit !== graphState.limit;
  if (graphState.data && (moved || codeView !== memoryView)) {
    const { width } = canvas.getBoundingClientRect();
    memoryView = codeView = drawMemory(graphState.data, { ...graphState, width, box: memoryBox, grip: memoryGrip });
    memoryView.most = columnsIn(width);
    canvas.replaceChildren(arrowHead(), memoryView.picture);
    canvas.classList.remove("lit");
    pinned = [];
    fitCode();
  }
  if (graphState.data) holdMemory(memoryView, graphState.shown);
  if (patch.marked) {
    pinned = patch.marked;
    markCode([]);
  }
  nameTools();
}
function nameTools() {
  const count = $("#map-count"),
    data = graphState.data;
  if (count && data) {
    const links = drawn(data, graphState.shown);
    const nodes = data.nodes.filter((e) => graphState.shown.nodes.has(e.id)).length;
    count.textContent = graphState.focus
      ? plural(links.filter((l) => l.ends.includes(graphState.focus)).length, "direct link")
      : subset && !showAll
        ? scopeLabel + " · " + plural(links.length, "link")
        : memoryView.rest
          ? `${memoryView.dots.length} most linked of ${nodes}`
          : `${plural(nodes, "entity", "entities")} · ${plural(links.length, "link")}`;
  }
  const more = $("#more");
  const rest = (data && memoryView?.rest) || 0;
  more.hidden = !rest;
  more.textContent = `Show ${Math.min(FEW, rest)} more`;
  const scope = $("#scope");
  scope.textContent = subset
    ? showAll
      ? "Back to selection"
      : "Whole graph"
    : graphState.focus
      ? "Whole graph"
      : "Focus on " + (S.decisions.find((d) => d.id === mapId)?.title || (mapId ? ent(mapId).name : "selection"));
  scope.title = scope.textContent;
  scope.hidden = !mapId && !subset;
}
function markRow(el) {
  for (const row of V.querySelectorAll(".in-graph")) {
    row.classList.remove("in-graph");
  }
  if (el) {
    el.classList.add("in-graph");
  }
}
/** Lights up a row's entities on the graph while the pointer is on it. */
function lightOnRest(el, ids) {
  el.addEventListener("mouseenter", () => markCode(ids));
  el.addEventListener("mouseleave", () => markCode([]));
}
function revealRow(el) {
  markRow(el);
  el.scrollIntoView({ block: "nearest", behavior: "instant" });
}
function openNode(id) {
  if (busy || D.open) return;
  if (id.startsWith("decision:")) return jump(url("decision", id));
  if (!S.ents[id]) return;
  const value = hotCase?.rels.find((r) => other(hotCase, r) === id);
  if (value) {
    const radio = [...V.querySelectorAll("input[type=radio]")].find((a) => a.value === value.id);
    if (radio) {
      radio.click();
      radio.scrollIntoView({ block: "nearest" });
      return;
    }
  }
  if (hotCase && id === mapId && !graphState.focus) {
    updateGraph({ focus: id });
    return;
  }
  jump(url("entity", id));
}
/** Opens the facts an arrow stands for: the row that already shows one, else the facts themselves. */
function openLink({ from, to, facts }) {
  if (busy || D.open) return;
  const held = facts.filter((f) => graphState.shown.links.has(f.id)).map((f) => f.id);
  const rs = S.current.filter((r) => held.includes(r.id));
  if (!rs.length) {
    const why = reasons().links.find((l) => held.includes(l.id));
    return why && jump(why.to);
  }
  const row = rs.length === 1 && [...V.querySelectorAll("[data-fact]")].find((e) => e.dataset.fact === rs[0].id);
  if (!row) return modal(plural(rs.length, "fact"), ...rs.map(fact));
  revealRow(row);
  updateGraph({ marked: [from, to] });
}
function blankMap(title, copy) {
  mapId = "";
  hotCase = null;
  subset = null;
  showAll = false;
  const box = $("#blank");
  box.hidden = false;
  box.replaceChildren(h("strong", {}, title), sub(copy));
  $("#legend").replaceChildren();
  $("#graph-tools").hidden = true;
  canvas.replaceChildren();
  codeView = memoryView = null;
  graphState = { data: null, focus: null, limit: 0 };
}
function presentGraph(data, focus) {
  const next = sameDrawing(graphState.data, data) ? graphState.data : data;
  const box = $("#blank");
  box.hidden = drawn(next).length > 0 || !S.asOf;
  if (!box.hidden) box.replaceChildren(h("strong", {}, "None of this was true yet"), sub("Move the time forward."));
  $("#graph-tools").hidden = false;
  $("#legend").replaceChildren(h("span", { class: "mapinfo", id: "map-count" }));
  updateGraph({
    data: next,
    focus,
    marked: [],
    shown: shownParts(),
    limit: graphState.data === next && graphState.focus === focus ? graphState.limit : 0,
  });
}
function paintAll() {
  mapId = "";
  hotCase = null;
  subset = null;
  showAll = false;
  if (!fullData().nodes.length) return blankMap("Nothing stored yet", "Facts appear here as they are saved.");
  presentGraph(fullData(), null);
}
function paintMap(id, c = null) {
  if (!id || !fullData().nodes.some((n) => n.id === id))
    return blankMap("No linked entities", "Select an entity to explore.");
  mapId = id;
  hotCase = c;
  subset = null;
  showAll = false;
  presentGraph(fullData(), id);
}
function paintSubset(rs, label) {
  const ids = new Set(rs.map((r) => r.id)),
    all = fullData(),
    links = all.links.filter((l) => ids.has(l.id));
  if (!links.length) return blankMap("No linked facts", "No current relationships to show for this selection.");
  const named = new Set(links.flatMap((l) => l.ends));
  const nodes = all.nodes.filter((e) => named.has(e.id));
  mapId = "";
  hotCase = null;
  showAll = false;
  scopeLabel = label;
  subset = { nodes, links };
  presentGraph(subset, null);
}
function paintDecisions() {
  paintSubset(
    reasons().links.filter((l) => l.ends[0].startsWith("decision:")),
    "Decisions",
  );
}
function selectPath(id) {
  const r = hotCase?.rels.find((x) => x.id === id);
  if (r) updateGraph({ focus: mapId, marked: [mapId, other(hotCase, r)] });
}
$("#scope").onclick = () => {
  if (subset) {
    showAll = !showAll;
    presentGraph(showAll ? fullData() : subset, null);
    return;
  }
  updateGraph({ focus: graphState.focus ? null : mapId, marked: [], limit: 0 });
};
$("#more").onclick = () => updateGraph({ limit: (graphState.limit || (graphState.focus ? ROWS : FLAT)) + FEW });
$("#reset").onclick = () => {
  updateGraph({ limit: 0, marked: [] });
  fitCode();
};
