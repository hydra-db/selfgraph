const TIME_STOPS = 120;
const TRACK = { y: 17, label: 45, inset: 9 };
const BREAK = 44;
let stops = [];
let travelling = 0;
let place = { x: () => 0, breaks: [], width: 0 };

const today = () => new Date().toISOString().slice(0, 10);
const words = (type) => type.toLowerCase().replace(/_/g, " ");
const plain = (r) => [ent(r.from_entity).name, words(r.type), ent(r.to_entity).name].join(" ");

/** The distinct days a fact started or stopped being true, which are the only times the graph reads differently. */
function drawTimeline() {
  const days = new Map();
  const put = (time, key, r) => {
    const at = time.slice(0, 10);
    if (!days.has(at)) days.set(at, { at, began: [], ended: [] });
    days.get(at)[key].push(r);
  };
  for (const r of S.rels) {
    put(begins(r), "began", r);
    if (r.invalidated_at) put(r.invalidated_at, "ended", r);
  }
  const sorted = [...days.values()].filter((d) => d.at < today()).sort((a, b) => a.at.localeCompare(b.at));
  const step = Math.ceil(sorted.length / TIME_STOPS) || 1;
  let total = 0;
  stops = [];
  for (let i = 0; i < sorted.length; i += step) {
    const group = sorted.slice(i, i + step);
    const began = group.flatMap((d) => d.began);
    const ended = group.flatMap((d) => d.ended);
    total += began.length - ended.length;
    stops.push({ at: group.at(-1).at, began, ended, total });
  }
  const slider = $("#when");
  slider.max = stops.length;
  const at = S.asOf ? stops.findIndex((s) => s.at === S.asOf.slice(0, 10)) : -1;
  slider.value = at < 0 ? stops.length : at;
  $("#time").hidden = $("#stamp").hidden = stops.length < 2;
  drawChart();
}

/** Positions on a real time axis, where a gap that would swallow the chart is cut short and marked as a break. */
function timeScale(width) {
  const knots = [...stops.map((s) => Date.parse(s.at)), Date.now()];
  const gaps = knots.slice(1).map((t, i) => t - knots[i]);
  const cut = new Set();
  const span = () => gaps.reduce((n, g, i) => (cut.has(i) ? n : n + g), 0);
  for (let round = 0; round < 3; round++) {
    const i = gaps.findIndex((g, n) => !cut.has(n) && g > span() * 0.3);
    if (i < 0 || gaps.length - cut.size < 4) break;
    cut.add(i);
  }
  const room = width - TRACK.inset * 2;
  const whole = span();
  const xs = [TRACK.inset];
  gaps.forEach((g, i) => {
    xs.push(xs[i] + (cut.has(i) ? BREAK : (room - BREAK * cut.size) * (g / whole)));
  });
  const x = (t) => {
    const i = Math.min(
      Math.max(
        knots.findLastIndex((k) => k <= t),
        0,
      ),
      gaps.length - 1,
    );
    return xs[i] + (xs[i + 1] - xs[i]) * ((t - knots[i]) / gaps[i]);
  };
  const inBreak = (t) => [...cut].some((i) => t > knots[i] && t < knots[i + 1]);
  return { x, xs, knots, inBreak, width, breaks: [...cut].map((i) => (xs[i] + xs[i + 1]) / 2) };
}

function axisLabels({ x, knots, inBreak, width }) {
  const found = [];
  const taken = [[width - 52, width]];
  const put = (t, text) => {
    const at = x(t);
    const half = text.length * 3.2;
    const [left, right] = [Math.max(0, at - half), Math.max(0, at - half) + half * 2];
    if (inBreak(t) || right > width - 46 || taken.some(([a, b]) => left < b + 14 && right > a - 14)) return false;
    taken.push([left, right]);
    found.push({ at: left, text });
    return true;
  };
  const start = new Date(knots[0]);
  const month = (t) => new Date(t).toLocaleDateString("en-GB", { month: "short", timeZone: "UTC" });
  let year = 0;
  for (let n = 1; n < 1200; n++) {
    const t = Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + n, 1);
    if (t > knots.at(-1)) break;
    const its = new Date(t).getUTCFullYear();
    if (put(t, its === year ? month(t) : month(t) + " " + its)) year = its;
  }
  if (found.length < 2) {
    found.length = 0;
    taken.length = 1;
    for (const s of stops) put(Date.parse(s.at), day(s.at));
  }
  return found;
}

function drawChart() {
  const art = $("#chart");
  const width = art.clientWidth;
  if (!width || stops.length < 2) return stamp();
  place = timeScale(width);
  const most = Math.max(...stops.map((s) => s.began.length + s.ended.length), 1);
  const line = (name, from, to) => svg("path", { class: name, d: `M${from} ${TRACK.y}H${to}` });
  const text = (x, value, anchor = "start") => {
    const el = svg("text", { x, y: TRACK.label, "text-anchor": anchor });
    el.textContent = value;
    return el;
  };
  const dot = (s, i) => {
    const size = 3.5 + 5 * Math.sqrt((s.began.length + s.ended.length) / most);
    return svg("circle", { class: s.ended.length ? "stop ended" : "stop", cx: place.xs[i], cy: TRACK.y, r: size });
  };
  art.replaceChildren(
    line("later", place.xs[0], place.xs.at(-1)),
    line("elapsed", place.xs[0], place.xs.at(-1)),
    ...place.breaks.flatMap((x) => [
      svg("rect", { class: "break", x: x - 4, y: TRACK.y - 4, width: 8, height: 8 }),
      svg("path", { class: "break", d: `M${x - 6} ${TRACK.y + 5}l4 -10M${x + 2} ${TRACK.y + 5}l4 -10` }),
    ]),
    ...stops.map(dot),
    svg("circle", { class: "stop", cx: place.xs.at(-1), cy: TRACK.y, r: 5 }),
    svg("circle", { class: "head", cy: TRACK.y }),
    ...axisLabels(place).map((l) => text(l.at, l.text)),
    text(width, "Today", "end"),
  );
  stamp();
}

function stamp() {
  const i = Number($("#when").value);
  const past = i < stops.length;
  const label = past ? day(stops[i].at) : "Today";
  const held = past ? stops[i].total : S.live.length;
  const note = plural(held, "fact") + (past ? (held === 1 ? " was true" : " were true") : " true now");
  $("#stamp-text").textContent = label;
  $("#stamp-note").textContent = note;
  $("#when").setAttribute("aria-valuetext", `${label}, ${note}`);
  $("#now").hidden = !past;
  $("#earlier").disabled = i <= 0;
  $("#later").disabled = !past;
  document.body.classList.toggle("past", past);
  const x = place.xs?.[i];
  if (x === undefined) return;
  const dots = [...$("#chart").querySelectorAll(".stop")];
  dots.forEach((el, n) => el.classList.toggle("ahead", n > i));
  $("#chart .elapsed")?.setAttribute("d", `M${place.xs[0]} ${TRACK.y}H${x}`);
  const head = $("#chart .head");
  if (!head) return;
  head.setAttribute("cx", x);
  head.setAttribute("r", Number(dots[i].getAttribute("r")) + 4.5);
}

function nearest(e) {
  const x = e.clientX - $("#chart").getBoundingClientRect().left;
  let best = 0;
  place.xs.forEach((at, i) => {
    if (Math.abs(at - x) <= Math.abs(place.xs[best] - x)) best = i;
  });
  return best;
}

function tip(i) {
  const box = $("#tip");
  const s = stops[i];
  $("#chart")
    .querySelectorAll(".stop")
    .forEach((el, n) => el.classList.toggle("near", n === i));
  box.hidden = !s;
  if (!s) return;
  const lines = [...s.began.map((r) => ["began", r]), ...s.ended.map((r) => ["ended", r])];
  box.replaceChildren(
    h("strong", {}, day(s.at)),
    ...lines.slice(0, 4).map(([kind, r]) => div(kind, plain(r), kind === "ended" && " ended")),
    lines.length > 4 ? sub(`and ${lines.length - 4} more`) : "",
  );
  const half = box.offsetWidth / 2;
  box.style.left = Math.min(Math.max(place.xs[i], half), Math.max(place.width - half, half)) + "px";
}

async function travel(time) {
  const turn = ++travelling;
  try {
    const past = time ? await asOf(time) : null;
    if (turn !== travelling) return;
    S.asOf = time;
    S.current = past ? past.current : S.live;
    S.preferencesThen = past?.preferences ?? null;
    if (!time) $("#when").value = stops.length;
    stamp();
    $("#add").hidden = !writable();
    render();
  } catch (e) {
    fail(e);
  }
}

/** Shows a day on the graph while the handle is still moving, from the facts already loaded. */
function preview(i) {
  if (!graphState.data) return;
  const end = stops[i] && stops[i].at + "T23:59:59.999Z";
  const held = end
    ? S.rels.filter((r) => begins(r).slice(0, 10) <= stops[i].at && !(r.invalidated_at && r.invalidated_at <= end))
    : S.live;
  updateGraph({ shown: partsOf(held, end) });
}

function arrive() {
  const stop = stops[Number($("#when").value)];
  const time = stop ? stop.at + "T23:59:59.999Z" : null;
  if (time !== S.asOf) travel(time);
}

function moveTo(i) {
  if (Number($("#when").value) === i) return;
  $("#when").value = i;
  stamp();
  preview(i);
}

$("#when").addEventListener("input", stamp);
$("#when").addEventListener("change", arrive);
$("#earlier").append(icon("left", 15));
$("#later").append(icon("right", 15));
for (const [id, by] of [
  ["#earlier", -1],
  ["#later", 1],
])
  $(id).onclick = () => {
    moveTo(Number($("#when").value) + by);
    arrive();
  };
$("#now").onclick = () => travel(null);

const track = $("#time");
let dragging = false;
track.addEventListener("pointerdown", (e) => {
  if (e.button) return;
  dragging = true;
  track.setPointerCapture(e.pointerId);
  moveTo(nearest(e));
});
track.addEventListener("pointermove", (e) => {
  const i = nearest(e);
  if (dragging) moveTo(i);
  tip(i);
});
for (const end of ["pointerup", "pointercancel"])
  track.addEventListener(end, () => {
    if (dragging) arrive();
    dragging = false;
    if (end === "pointercancel") tip(-1);
  });
track.addEventListener("pointerleave", () => {
  if (!dragging) tip(-1);
});
new ResizeObserver(() => S.live && drawChart()).observe(track);

boot().then(watch);
