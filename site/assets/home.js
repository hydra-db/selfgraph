const tabs = $$("[role=tab]");
function choose(tab) {
  for (const t of tabs) {
    const on = t === tab;
    t.setAttribute("aria-selected", String(on));
    t.tabIndex = on ? 0 : -1;
    document.getElementById(t.getAttribute("aria-controls")).hidden = !on;
  }
}
tabs.forEach((tab, i) => {
  tab.onclick = () => choose(tab);
  tab.onkeydown = (e) => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
    if (!step) return;
    const next = tabs[(i + step + tabs.length) % tabs.length];
    choose(next);
    next.focus();
  };
});

const canvas = $("#graph");
const slider = $("#when");
const SHOWN = 14;
let state = { focus: null, shown: null };
let view;
let sample;
let stops;

function box(node, cls, ...parts) {
  const el = svg("g", { class: cls, tabindex: 0, role: "button", "aria-label": node.label });
  const open = () => {
    state.focus = state.focus === node.id ? null : node.id;
    draw();
  };
  el.append(...parts);
  el.onmouseenter = el.onfocus = () => light([node.id]);
  el.onmouseleave = el.onblur = () => light([]);
  el.onclick = open;
  el.onkeydown = (e) => e.key === "Enter" && open();
  return el;
}
function grip(line) {
  const el = svg("path", { class: "grip", d: line.el.getAttribute("d") });
  el.onmouseenter = () => light([line.from, line.to], line);
  el.onmouseleave = () => light([]);
  return el;
}
function light(ids, only) {
  const near = new Set(ids);
  const hot = view.lines.filter((l) => (only ? l === only : ids.includes(l.from) || ids.includes(l.to)));
  for (const line of hot) near.add(line.from).add(line.to);
  canvas.classList.toggle("lit", near.size > 0);
  for (const line of view.lines) {
    line.el.classList.toggle("hot", hot.includes(line));
    line.words.classList.toggle("hot", hot.includes(line) && !view.focus);
  }
  for (const { el, id } of view.dots) el.classList.toggle("near", near.has(id));
}
function draw() {
  const { width } = canvas.getBoundingClientRect();
  if (!sample || !width) return;
  view = drawMemory(wholeGraph(), { focus: state.focus, limit: state.focus ? 0 : SHOWN, width, box, grip });
  canvas.replaceChildren(arrowHead(), view.picture);
  canvas.classList.remove("lit");
  fit();
  hold();
}
function fit() {
  const { width, height } = canvas.getBoundingClientRect();
  const spots = [...view.spot.values()];
  const [xs, ys] = [spots.map((p) => p.x), spots.map((p) => p.y)];
  const [wide, tall] = [CELL.w + 56, CELL.h + 40];
  const [left, right, top, low] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  const k = Math.min(width / (right - left + wide), height / (low - top + tall), 1.15);
  const at = `translate(${width / 2 - ((left + right) / 2) * k} ${height / 2 - ((top + low) / 2) * k}) scale(${k})`;
  view.picture.setAttribute("transform", at);
}
function hold() {
  holdMemory(view, state.shown);
  $("#whole").hidden = !state.focus;
}

const nameOf = (id) => sample.entities.find((e) => e.id === id).name;
const sentence = (r) => `${nameOf(r.from)} ${r.type.toLowerCase().replaceAll("_", " ")} ${nameOf(r.to)}`;
const long = (day) =>
  new Date(day).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

function wholeGraph() {
  return {
    links: sample.relations.map((r) => ({ id: r.id, ends: [r.from, r.to], label: r.type })),
    nodes: sample.entities
      .filter((e) => sample.relations.some((r) => r.from === e.id || r.to === e.id))
      .map((e) => ({ id: e.id, label: e.name, type: e.type })),
  };
}
function shownOn(day) {
  const held = sample.relations.filter((r) => r.since <= day && (!r.until || r.until > day));
  return { links: new Set(held.map((r) => r.id)), nodes: new Set(held.flatMap((r) => [r.from, r.to])) };
}
function describe(day) {
  const ended = sample.relations.find((r) => r.until === day);
  if (ended) return `No longer true: ${sentence(ended)}.`;
  const begun = sample.relations.filter((r) => r.since === day);
  return begun.length > 4 ? `${begun.length} facts begin.` : `New: ${sentence(begun[0])}.`;
}
const TRACK = { y: 14, label: 42, inset: 9 };
let spots = [];
function drawTrack() {
  const chart = $("#chart");
  const width = chart.clientWidth;
  if (!stops || !width) return;
  const [first, last] = [stops[0], stops.at(-1)].map(Date.parse);
  const x = (t) => TRACK.inset + ((t - first) / (last - first)) * (width - TRACK.inset * 2);
  spots = stops.map((day) => x(Date.parse(day)));
  const changes = stops.map((day) => sample.relations.filter((r) => r.since === day || r.until === day).length);
  const most = Math.max(...changes);
  const months = [];
  const begin = new Date(first);
  for (let n = 1, right = 0; ; n++) {
    const t = Date.UTC(begin.getUTCFullYear(), begin.getUTCMonth() + n, 1);
    if (t > last) break;
    const year = months.length ? undefined : "numeric";
    const name = new Date(t).toLocaleDateString("en-GB", { month: "short", year, timeZone: "UTC" });
    const half = name.length * 3.3;
    if (x(t) - half < right || x(t) + half > width) continue;
    right = x(t) + half + 16;
    months.push(svg("text", { x: x(t), y: TRACK.label, "text-anchor": "middle" }, name));
  }
  chart.replaceChildren(
    svg("path", { d: `M${spots[0]} ${TRACK.y}H${spots.at(-1)}` }),
    svg("path", { class: "elapsed" }),
    ...stops.map((day, i) =>
      svg("circle", {
        class: sample.relations.some((r) => r.until === day) ? "stop ended" : "stop",
        cx: spots[i],
        cy: TRACK.y,
        r: 3.5 + 5 * Math.sqrt(changes[i] / most),
      }),
    ),
    svg("circle", { class: "head", cy: TRACK.y }),
    ...months,
  );
  stamp();
}
function stamp() {
  const i = Number(slider.value);
  $("#stamp").textContent = long(stops[i]);
  $("#change").textContent = describe(stops[i]);
  slider.setAttribute("aria-valuetext", `${long(stops[i])}. ${describe(stops[i])}`);
  const dots = $$("#chart .stop");
  if (!dots.length) return;
  dots.forEach((el, n) => el.classList.toggle("ahead", n > i));
  $("#chart .elapsed").setAttribute("d", `M${spots[0]} ${TRACK.y}H${spots[i]}`);
  $("#chart .head").setAttribute("cx", spots[i]);
  $("#chart .head").setAttribute("r", Number(dots[i].getAttribute("r")) + 4.5);
}
function paint() {
  state.shown = shownOn(stops[Number(slider.value)]);
  hold();
}
async function start() {
  sample = await (await fetch("assets/sample_graph.json")).json();
  stops = [...new Set(sample.relations.flatMap((r) => [r.since, r.until].filter(Boolean)))].sort();
  slider.max = stops.length - 1;
  slider.value = stops.indexOf("2025-04-07");
  state.shown = shownOn(stops[Number(slider.value)]);
  drawTrack();
  draw();
}
slider.oninput = () => {
  stamp();
  paint();
};
const track = $("#time");
let dragging = false;
function follow(e) {
  const at = e.clientX - track.getBoundingClientRect().left;
  const near = spots.reduce((best, x, i) => (Math.abs(x - at) < Math.abs(spots[best] - at) ? i : best), 0);
  if (near === Number(slider.value)) return;
  slider.value = near;
  slider.oninput();
}
track.onpointerdown = (e) => {
  dragging = true;
  track.setPointerCapture(e.pointerId);
  follow(e);
};
track.onpointermove = (e) => dragging && follow(e);
track.onpointerup = track.onpointercancel = () => {
  dragging = false;
};
new ResizeObserver(drawTrack).observe(track);
new ResizeObserver(draw).observe(canvas);
$("#whole").onclick = () => {
  state.focus = null;
  draw();
};
start();
