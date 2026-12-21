const ns = "http://www.w3.org/2000/svg";
function svg(tag, attrs = {}, text = "") {
  const el = document.createElementNS(ns, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  if (text) el.textContent = text;
  return el;
}
const FLAT = 20;
/** How far a link inside one column loops out past its boxes; fitting code leaves this much room on the right. */
const LOOP = 34;
const CELL = { w: 184, h: 44, gapX: 60, gapY: [16, 44], tall: 560, chars: 26 };
const SMALLEST = 0.78;
const STRONGEST = 2;
const BUSY = 18;
const SWEEPS = 12;
/** Shortens a name to the width of n average characters, measured in the label font so wide names never spill out of their box. Paths keep their end; words break at a space so two long names stay told apart. */
const ruler = document.createElement("canvas").getContext("2d");
const clip = (text, n) => {
  ruler.font = "600 12px Geist, system-ui, sans-serif";
  const room = n * 6.15;
  if (ruler.measureText(text).width <= room) return text;
  const tail = text.includes("/") && !text.includes(" ");
  let keep = text.length - 1;
  const cut = (k) => (tail ? "…" + text.slice(text.length - k) : text.slice(0, k).trimEnd() + "…");
  while (keep > 1 && ruler.measureText(cut(keep)).width > room) keep--;
  if (tail) return cut(keep);
  const space = text.slice(0, keep + 1).lastIndexOf(" ");
  return space > keep * 0.85 ? cut(space) : cut(keep);
};

/** Each node's strongest arrows, one way only between two nodes that use each other. They place it and stay drawn while the rest wait until it is pointed at. */
function backbone(links) {
  const size = new Map(links.map((a) => [a.from + "\n" + a.to, a.n]));
  const out = new Map();
  for (const a of links) {
    const back = size.get(a.to + "\n" + a.from) || 0;
    if (back > a.n || (back === a.n && a.to < a.from)) continue;
    out.set(a.from, [...(out.get(a.from) || []), a]);
  }
  const each = links.length > BUSY ? 1 : STRONGEST;
  return new Set([...out.values()].flatMap((as) => as.sort((a, b) => b.n - a.n).slice(0, each)));
}

/** Puts callers before what they call, breaking each cycle at the node that calls most beyond it. */
function callOrder(nodes, links) {
  const left = new Set(nodes);
  const [first, last] = [[], []];
  const count = (id, side, far) => links.filter((a) => a[side] === id && left.has(a[far])).length;
  while (left.size) {
    let best;
    for (const id of left) {
      const [out, into] = [count(id, "from", "to"), count(id, "to", "from")];
      const rank = !out ? Infinity : !into ? 1e6 : out - into;
      if (!best || rank > best.rank) best = { id, rank };
    }
    left.delete(best.id);
    if (best.rank === Infinity) last.unshift(best.id);
    else first.push(best.id);
  }
  return [...first, ...last];
}

/** Nodes as columns that read left to right, users first, each node level with the ones it joins. */
function layers(nodes, links, strong, most) {
  const drawn = [...strong];
  const order = new Map(callOrder(nodes, drawn).map((id, i) => [id, i]));
  const level = new Map(nodes.map((id) => [id, 0]));
  const ahead = drawn.filter((a) => order.get(a.from) < order.get(a.to));
  for (const id of order.keys())
    for (const a of ahead) if (a.from === id) level.set(a.to, Math.max(level.get(a.to), level.get(id) + 1));
  for (const id of [...order.keys()].reverse()) {
    const next = ahead.filter((a) => a.from === id).map((a) => level.get(a.to));
    if (next.length) level.set(id, Math.min(...next) - 1);
  }
  const sorted = [...nodes].sort((a, b) => level.get(a) - level.get(b) || order.get(a) - order.get(b));
  const columns = [...new Set(sorted.map((id) => level.get(id)))].map((l) =>
    sorted.filter((id) => level.get(id) === l),
  );
  while (columns.length > most) {
    const cost = (c) => {
      const [a, b] = [new Set(columns[c]), new Set(columns[c + 1])];
      return drawn.filter((l) => a.has(l.from) && b.has(l.to)).length * 4 + a.size + b.size;
    };
    const at = columns.slice(1).reduce((best, _, c) => (cost(c) < cost(best) ? c : best), 0);
    columns.splice(at, 2, [...columns[at], ...columns[at + 1]]);
  }
  const near = new Map(nodes.map((id) => [id, []]));
  for (const a of strong) {
    near.get(a.from).push(a.to);
    near.get(a.to).push(a.from);
  }
  const y = new Map();
  const rows = Math.max(...columns.map((ids) => ids.length));
  const step = CELL.h + Math.min(CELL.gapY[1], Math.max(CELL.gapY[0], CELL.tall / rows - CELL.h));
  const seat = (ids) => ids.forEach((id, i) => y.set(id, (i - (ids.length - 1) / 2) * step));
  columns.forEach(seat);
  for (let sweep = 0; sweep < SWEEPS; sweep++)
    for (const ids of sweep % 2 ? [...columns].reverse() : columns) {
      const own = new Set(ids);
      const want = new Map(
        ids.map((id) => {
          const ys = near
            .get(id)
            .filter((x) => !own.has(x))
            .map((x) => y.get(x));
          return [id, ys.length ? ys.reduce((n, v) => n + v, 0) / ys.length : y.get(id)];
        }),
      );
      seat(ids.sort((a, b) => want.get(a) - want.get(b)));
    }
  return new Map(columns.flatMap((ids, c) => ids.map((id) => [id, { x: c * (CELL.w + CELL.gapX), y: y.get(id), c }])));
}

const label = (x, y, text, cls = "") => svg("text", { x, y, class: cls }, text);

function arrowHead() {
  const defs = svg("defs");
  for (const id of ["tip", "tip-hot"]) {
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
    marker.append(svg("path", { d: "M0 0.5L8 4L0 7.5z" }));
    defs.append(marker);
  }
  return defs;
}

/** Radius of the bends in a drawn link. */
const BEND = 8;
/** A straight run with rounded right-angle bends from (x1, y1) to (x2, y2), turning at x = mid. */
function elbow(x1, y1, x2, y2, mid) {
  if (Math.abs(y2 - y1) < 1) return `M${x1} ${y1}H${x2}`;
  const s = Math.sign(y2 - y1);
  const r = Math.min(BEND, Math.abs(y2 - y1) / 2, Math.abs(mid - x1), Math.abs(x2 - mid));
  const a = Math.sign(mid - x1) || 1;
  const b = Math.sign(x2 - mid) || 1;
  return `M${x1} ${y1}H${mid - a * r}Q${mid} ${y1} ${mid} ${y1 + s * r}V${y2 - s * r}Q${mid} ${y2} ${mid + b * r} ${y2}H${x2}`;
}

/** A link from the port on the right side of one box to the port on the left side of another, or out and back on the right within a column. */
function curve(p, q, wide) {
  const [start, end] = [p.x + wide / 2 + 3, q.x - wide / 2 - 3];
  if (q.x === p.x) {
    // Links inside one column step out to the right; a longer span steps further, so they nest instead of sharing one path.
    const out = 14 + Math.min(LOOP - 14, Math.abs(q.y - p.y) * 0.08);
    return elbow(start, p.y, start, q.y, start + out);
  }
  if (q.x > p.x) return elbow(start, p.y, end, q.y, Math.round(start + (end - start) / 2));
  const bend = 60;
  return `M${start} ${p.y}C${start + bend} ${p.y} ${end - bend} ${q.y} ${end} ${q.y}`;
}

/** The small squares on a box's sides where its links leave (right) and arrive (left). */
function ports(wide, into, out) {
  const s = 6;
  return [
    ...(into ? [svg("rect", { class: "port in", x: -wide / 2 - s / 2, y: -s / 2, width: s, height: s })] : []),
    ...(out ? [svg("rect", { class: "port out", x: wide / 2 - s / 2, y: -s / 2, width: s, height: s })] : []),
  ];
}

/** How many columns fit in a width while their names stay readable. */
const columnsIn = (width) =>
  Math.min(4, Math.max(2, Math.floor((width / SMALLEST - CELL.gapX) / (CELL.w + CELL.gapX))));

const ROWS = 8;
const FOCUS_GAP = 110;
const SPOKEN = 12;
const spoken = (type) => type.toLowerCase().replaceAll("_", " ");

/** Links as arrows, one for each ordered pair of nodes, keeping every fact between them. */
function pairs(links) {
  const found = new Map();
  for (const { id, ends, label } of links) {
    const [from, to] = ends;
    const key = from + "\n" + to;
    if (from === to) continue;
    if (!found.has(key)) found.set(key, { from, to, n: 0, facts: [] });
    found.get(key).n++;
    found.get(key).facts.push({ id, label });
  }
  return [...found.values()];
}

/** The backbone, with one more arrow for each node it leaves without any. */
function tied(arrows) {
  const strong = backbone(arrows);
  const joined = new Set([...strong].flatMap((a) => [a.from, a.to]));
  for (const a of [...arrows].sort((x, y) => y.n - x.n)) {
    if (joined.has(a.from) && joined.has(a.to)) continue;
    strong.add(a);
    joined.add(a.from).add(a.to);
  }
  return strong;
}

/** A curve between the sides of two boxes that face each other, so a link back to the left stays short. */
function between(p, q, wide) {
  if (q.x >= p.x) return curve(p, q, wide);
  const [start, end] = [p.x - wide / 2 - 3, q.x + wide / 2 + 3];
  const bend = Math.max(26, (start - end) / 2);
  return `M${start} ${p.y}C${start - bend} ${p.y} ${end + bend} ${q.y} ${end} ${q.y}`;
}

/** A path through points with square turns rounded to BEND, skipping points that don't turn. */
function orth(points) {
  const pts = points.filter((p, i) => i === 0 || p[0] !== points[i - 1][0] || p[1] !== points[i - 1][1]);
  const keep = pts.filter((p, i) => {
    if (i === 0 || i === pts.length - 1) return true;
    const [a, b] = [pts[i - 1], pts[i + 1]];
    return !((a[0] === p[0] && p[0] === b[0]) || (a[1] === p[1] && p[1] === b[1]));
  });
  let d = `M${keep[0][0]} ${keep[0][1]}`;
  for (let i = 1; i < keep.length; i++) {
    const [x, y] = keep[i];
    const next = keep[i + 1];
    if (!next) {
      d += `L${x} ${y}`;
      break;
    }
    const [px, py] = keep[i - 1];
    const r = Math.min(BEND, Math.hypot(x - px, y - py) / 2, Math.hypot(next[0] - x, next[1] - y) / 2);
    const [ux, uy] = [Math.sign(x - px), Math.sign(y - py)];
    const [vx, vy] = [Math.sign(next[0] - x), Math.sign(next[1] - y)];
    d += `L${x - ux * r} ${y - uy * r}Q${x} ${y} ${x + vx * r} ${y + vy * r}`;
  }
  return d;
}

/** A link laid out like a circuit trace: it leaves its box's side, turns in the gap beside it, crosses any columns it
    skips along a corridor clear of their boxes, and turns again in the gap beside the box it reaches. Links back to the
    left leave and arrive on the sides that face each other. Returns the path and where its words go. */
function route(p, q, wide, spot, tall = CELL.h) {
  if (Math.abs(q.x - p.x) < 1) return { d: curve(p, q, wide), at: { x: p.x + wide / 2 + 34, y: (p.y + q.y) / 2 - 5, side: true } };
  const ahead = q.x > p.x;
  const half = wide / 2 + 3;
  const [start, end] = ahead ? [p.x + half, q.x - half] : [p.x - half, q.x + half];
  const [lo, hi] = [Math.min(p.x, q.x), Math.max(p.x, q.x)];
  const cols = [...new Set([...(spot?.values() || [])].map((s) => s.x))].filter((x) => x > lo + 1 && x < hi - 1).sort((a, b) => a - b);
  if (!ahead) cols.reverse();
  if (!cols.length) {
    const mid = Math.round((start + end) / 2);
    return { d: orth([[start, p.y], [mid, p.y], [mid, q.y], [end, q.y]]), at: { x: mid, y: (p.y + q.y) / 2 - 5 } };
  }
  // The gaps beside the two ends, then the clearest corridor through the columns in between.
  const dir = ahead ? 1 : -1;
  const g1 = Math.round((p.x + dir * wide / 2 + cols[0] - dir * wide / 2) / 2);
  const last = cols[cols.length - 1];
  const g2 = Math.round((last + dir * wide / 2 + q.x - dir * wide / 2) / 2);
  const inCols = [...spot.values()].filter((s) => cols.some((x) => Math.abs(s.x - x) < 1));
  const clear = (y) => inCols.every((s) => Math.abs(s.y - y) > tall / 2 + 5);
  const ys = [...new Set(inCols.map((s) => s.y))].sort((a, b) => a - b);
  const tries = [p.y, q.y, (p.y + q.y) / 2];
  for (let i = 0; i < ys.length - 1; i++) tries.push((ys[i] + ys[i + 1]) / 2);
  if (ys.length) tries.push(ys[0] - tall / 2 - 14, ys[ys.length - 1] + tall / 2 + 14);
  const y = tries.filter(clear).sort((a, b) => Math.abs(a - p.y) + Math.abs(a - q.y) - (Math.abs(b - p.y) + Math.abs(b - q.y)))[0] ?? (p.y + q.y) / 2;
  return { d: orth([[start, p.y], [g1, p.y], [g1, y], [g2, y], [g2, q.y], [end, q.y]]), at: { x: (g1 + g2) / 2, y: y - 5 } };
}

/** Sets one node between what points at it and what it points at, a node that does both on the right. */
function aroundOne(focus, all, limit, rank = null) {
  const own = all.filter((a) => a.from === focus || a.to === focus);
  const right = [...new Set(own.filter((a) => a.from === focus).map((a) => a.to))];
  const left = [...new Set(own.filter((a) => a.to === focus).map((a) => a.from))].filter((id) => !right.includes(id));
  const said = (id) => {
    const facts = own.filter((a) => a.from === id || a.to === id).flatMap((a) => a.facts);
    const kinds = [...new Set(facts.map((f) => spoken(f.label)))];
    return kinds[0] + (kinds.length > 1 ? ` +${kinds.length - 1}` : "");
  };
  const notes = new Map([...left, ...right].map((id) => [id, said(id)]));
  // A given rank (the order the panel lists rival values in) wins, so the graph and the choices read in the same order.
  const at = (id) => (rank && rank.includes(id) ? rank.indexOf(id) : Infinity);
  const order = (ids) =>
    ids.sort((a, b) => at(a) - at(b) || notes.get(a).localeCompare(notes.get(b)) || a.localeCompare(b));
  const spot = new Map([[focus, { x: 0, y: 0 }]]);
  const sides = [
    [order(left).slice(0, limit), -1],
    [order(right).slice(0, limit), 1],
  ];
  for (const [ids, side] of sides)
    ids.forEach((id, i) => {
      spot.set(id, { x: side * (CELL.w + FOCUS_GAP), y: (i - (ids.length - 1) / 2) * (CELL.h + CELL.gapY[0]) });
    });
  return { spot, notes, arrows: own, rest: left.length + right.length - (spot.size - 1) };
}

/** The most linked nodes of a graph in columns, or all of them when there are few. */
function mostLinked({ nodes, links }, limit, width, height = 0) {
  const all = pairs(links);
  const degree = new Map(nodes.map((n) => [n.id, 0]));
  for (const a of all) for (const id of [a.from, a.to]) degree.set(id, (degree.get(id) || 0) + 1);
  const ids = [...degree.keys()].sort((a, b) => degree.get(b) - degree.get(a) || a.localeCompare(b)).slice(0, limit);
  const kept = new Set(ids);
  const arrows = all.filter((a) => kept.has(a.from) && kept.has(a.to));
  const lay = (n) => {
    const at = layers(ids, arrows, tied(arrows), n);
    if (arrows.length <= SPOKEN) for (const p of at.values()) p.x *= (CELL.w + FOCUS_GAP) / (CELL.w + CELL.gapX);
    return at;
  };
  // With the canvas height known, the column count that lets the names be read largest wins; a tie keeps more columns.
  let spot = lay(columnsIn(width));
  if (height) {
    const zoom = (at) => {
      const [xs, ys] = [[...at.values()].map((p) => p.x), [...at.values()].map((p) => p.y)];
      const w = Math.max(...xs) - Math.min(...xs) + CELL.w + 2 * 36 + LOOP;
      const h = Math.max(...ys) - Math.min(...ys) + CELL.h + 60;
      return Math.min(width / w, height / h, 1.25);
    };
    let best = zoom(spot);
    for (let n = columnsIn(width) - 1; n >= 2; n--) {
      const at = lay(n);
      const k = zoom(at);
      if (k > best + 0.04) [spot, best] = [at, k];
    }
  }
  const notes = new Map(nodes.map((n) => [n.id, n.type]));
  return { spot, notes, arrows, rest: nodes.length - ids.length };
}

/** A colour per family of types, so a glance tells code from decisions from people. Orange is kept for what needs a person. */
const FAMILY = [
  ["#2f6bdb", ["File", "Module", "Class", "Method", "Function", "Exception", "Algorithm", "Command", "Interface", "Variable"]],
  ["#8b3d86", ["Decision", "Feature", "Setting", "Review", "Style", "Policy", "Requirement", "Concept"]],
  ["#c2417a", ["Issue", "Incident", "Bug", "Risk"]],
  ["#0d7a66", ["System", "Tool", "Host", "Runtime", "Project", "Service", "Library", "Repository", "Product"]],
  ["#9a6212", ["Person", "Team", "Customer", "Organization", "Company", "Role"]],
];
const familyInk = (type) => FAMILY.find(([, types]) => types.includes(type))?.[0];

/** Draws a memory graph as boxes and arrows: one node with its neighbours, or the most linked ones. */
/* A narrow screen draws narrower boxes so the names stay readable (about 11px or more on a 390px phone) instead of
   shrinking the whole picture. The size is swapped for this one drawing; the view keeps the size it was drawn at. */
function drawMemory(data, opts) {
  const base = { ...CELL };
  Object.assign(CELL, opts.cell || {});
  try {
    const view = drawSized(data, opts);
    const cell = { ...CELL };
    return { ...view, cell, route: (p, q) => route(p, q, cell.w, view.spot, cell.h) };
  } finally {
    Object.assign(CELL, base);
  }
}
function drawSized(data, { focus, limit, width, height, box, grip, rank }) {
  const names = new Map(data.nodes.map((n) => [n.id, n]));
  const found = focus ? aroundOne(focus, pairs(data.links), limit || ROWS, rank) : mostLinked(data, limit || FLAT, width, height);
  const { spot, notes, rest } = found;
  const arrows = found.arrows.filter((a) => spot.has(a.from) && spot.has(a.to));
  const lines = arrows.map((a) => {
    const [p, q] = [spot.get(a.from), spot.get(a.to)];
    const way = route(p, q, CELL.w, spot);
    const el = svg("path", { class: "call" + (q.x < p.x ? " back" : ""), d: way.d });
    const words = label(way.at.x, way.at.y, "", "said");
    words.setAttribute("text-anchor", way.at.side ? "start" : "middle");
    return { ...a, el, words };
  });
  const into = new Set(arrows.map((a) => a.to));
  const out = new Set(arrows.map((a) => a.from));
  const disputed = new Set(focus && rank ? rank : []);
  for (const l of lines) if (disputed.has(l.from === focus ? l.to : l.to === focus ? l.from : "")) l.el.classList.add("disputed");
  const dots = [...spot].map(([id, { x, y }]) => {
    const node = names.get(id);
    const left = -CELL.w / 2;
    const ink = familyInk(node.type);
    const el = box(
      node,
      id === focus ? "box focus" : disputed.has(id) ? "box disputed" : "box",
      svg("rect", { x: left, y: -CELL.h / 2, width: CELL.w, height: CELL.h, rx: 4 }),
      label(left + 12, -3, clip(node.label, CELL.chars)),
      label(left + 12, 13, clip(id === focus ? node.type : notes.get(id), CELL.chars + 4), focus ? "where" : "where typed"),
      ...ports(CELL.w, into.has(id), out.has(id)),
    );
    if (ink && !focus) {
      el.classList.add("inked");
      el.style.setProperty("--c", ink);
    }
    el.setAttribute("transform", `translate(${x} ${y})`);
    return { el, id };
  });
  for (const line of lines) line.grip = grip(line);
  const picture = svg("g");
  picture.append(
    ...lines.map((l) => l.el),
    ...lines.map((l) => l.grip),
    ...dots.map((d) => d.el),
    ...lines.map((l) => l.words),
  );
  return { memory: true, whole: true, focus, spot, lines, dots, rest, picture, route: (p, q) => route(p, q, CELL.w, spot) };
}

/** Shows only what held at a time, in the places everything already has. */
function holdMemory(view, shown) {
  const held = new Map();
  for (const line of view.lines) {
    const facts = line.facts.filter((f) => shown.links.has(f.id));
    if (facts.length) held.set(line, { from: line.from, to: line.to, n: facts.length, facts });
  }
  const strong = view.focus ? null : tied([...held.values()]);
  for (const line of view.lines) {
    const now = held.get(line);
    line.open = Boolean(now && (!strong || strong.has(now) || view.lines.length <= BUSY));
    line.el.classList.toggle("gone", !now);
    line.el.classList.toggle("quiet", !line.open);
    line.grip.classList.toggle("gone", !line.open);
    line.words.textContent = now ? clip([...new Set(now.facts.map((f) => spoken(f.label)))].join(", "), 20) : "";
  }
  const ends = new Set([...held.values()].flatMap((a) => [a.from, a.to]));
  for (const { el, id } of view.dots)
    el.classList.toggle("gone", id !== view.focus && !(view.focus ? ends : shown.nodes).has(id));
}

/* The selected box stays a white box like the rest; what marks it sits around it, not in it.
   Options while we choose (?sel= in the URL): brackets, halo, corners, plate. */
const SEL_INK = "#20201f";
/** The 8x8 ordered-dither table, the same one the Logs bars use. */
const SEL_BAYER = [
  [0, 48, 12, 60, 3, 51, 15, 63],
  [32, 16, 44, 28, 35, 19, 47, 31],
  [8, 56, 4, 52, 11, 59, 7, 55],
  [40, 24, 36, 20, 43, 27, 39, 23],
  [2, 50, 14, 62, 1, 49, 13, 61],
  [34, 18, 46, 30, 33, 17, 45, 29],
  [10, 58, 6, 54, 9, 57, 5, 53],
  [42, 26, 38, 22, 41, 25, 37, 21],
];
const SEL_KINDS = ["brackets", "halo", "corners", "plate"];
const selKind = () => {
  const asked = new URLSearchParams(location.search).get("sel");
  return SEL_KINDS.includes(asked) ? asked : "corners";
};

/** An ordered-dither mark around a w x h box: 2-unit squares on a 3-unit pitch, Bayer-ordered.
    `halo`: a field all round, densest at the box. Otherwise a bracket at each corner, solid in the corner and
    thinning to nothing along each arm. `fill` (0-1) prints it in step by step, the way the Logs bars do. */
const selCache = new Map();
function selDither(w, h, reach, halo, fill = 1) {
  const key = [w, h, reach, halo, fill].join();
  if (selCache.has(key)) return selCache.get(key);
  const scale = 3;
  const [W, H] = [w + reach * 2, h + reach * 2];
  const c = document.createElement("canvas");
  c.width = Math.ceil(W * scale);
  c.height = Math.ceil(H * scale);
  const g = c.getContext("2d");
  g.fillStyle = SEL_INK;
  const pitch = 3;
  // Arms stop short of the middle of each side, where the ports sit.
  const [armX, armY] = [Math.min(30, w / 3), Math.min(14, h * 0.32)];
  for (let r = 0; r * pitch < H; r++)
    for (let q = 0; q * pitch < W; q++) {
      const [x, y] = [q * pitch, r * pitch];
      const [cx, cy] = [x + 1, y + 1];
      const dx = Math.max(reach - cx, cx - (reach + w), 0);
      const dy = Math.max(reach - cy, cy - (reach + h), 0);
      const out = Math.max(dx, dy);
      if (out < 2.5 || out > reach) continue;
      let level;
      if (halo) level = (1 - (out - 2.5) / (reach - 2.5)) ** 1.6;
      else {
        // Distance along the edge from the nearest corner; 0 in the corner square itself.
        const ax = dx ? 0 : Math.min(cx - reach, reach + w - cx);
        const ay = dy ? 0 : Math.min(cy - reach, reach + h - cy);
        const arm = ax ? armX : armY;
        const along = Math.max(ax, ay);
        if (along > arm) continue;
        level = 1 - (along / arm) ** 1.4;
      }
      if (SEL_BAYER[r & 7][q & 7] < level * fill * 64) g.fillRect(x * scale, y * scale, 2 * scale, 2 * scale);
    }
  const href = c.toDataURL();
  selCache.set(key, href);
  return href;
}

/** Puts the selection mark on every selected box under `root`. */
function markSelected(root) {
  const kind = selKind();
  for (const box of root.querySelectorAll(".box.focus")) {
    if (box.querySelector(":scope > .sel")) continue;
    const rect = box.querySelector(":scope > rect");
    if (!rect) continue;
    const [x, y, w, h] = ["x", "y", "width", "height"].map((a) => Number(rect.getAttribute(a)));
    const mark = svg("g", { class: "sel sel-" + kind, "aria-hidden": "true" });
    if (kind === "brackets") {
      const o = 5,
        arm = 9;
      const [l, t, r, b] = [x - o, y - o, x + w + o, y + h + o];
      mark.append(
        svg("path", {
          d: `M${l} ${t + arm}V${t}H${l + arm}M${r - arm} ${t}H${r}V${t + arm}M${r} ${b - arm}V${b}H${r - arm}M${l + arm} ${b}H${l}V${b - arm}`,
        }),
      );
      box.append(mark);
      continue;
    }
    if (kind === "plate") {
      mark.append(svg("rect", { x: x + 4, y: y + 4, width: w, height: h, rx: 4 }));
      box.prepend(mark);
      continue;
    }
    const reach = kind === "halo" ? 16 : 6.5;
    const halo = kind === "halo";
    const img = svg("image", { href: selDither(w, h, reach, halo), x: x - reach, y: y - reach, width: w + reach * 2, height: h + reach * 2 });
    mark.append(img);
    box.prepend(mark);
    // Prints in over four steps once the box has arrived.
    if (!matchMedia("(prefers-reduced-motion: reduce)").matches) {
      const steps = [0.25, 0.5, 0.75, 1];
      img.setAttribute("href", selDither(w, h, reach, halo, 0));
      steps.forEach((f, i) => setTimeout(() => img.setAttribute("href", selDither(w, h, reach, halo, f)), 140 + i * 55));
    }
  }
}

/* Keyboard focus on a canvas box: a rounded grey ring that follows the box shape, the same ring every other control
   shows. Drawn as its own rect because an SVG outline ignores the box's corner radius. Selection stays the corner marks. */
function focusRing(evt) {
  for (const old of document.querySelectorAll(":is(#map, #graph) .kring")) old.remove();
  const box = evt.type === "focusin" && evt.target.closest?.(":is(#map, #graph) :is(.box, .more)");
  if (!box || !box.matches(":focus-visible")) return;
  const body = box.querySelector("rect:not(.port)");
  if (!body) return;
  const num = (k) => parseFloat(body.getAttribute(k)) || 0;
  box.append(svg("rect", { class: "kring", x: num("x") - 4, y: num("y") - 4, width: num("width") + 8, height: num("height") + 8, rx: num("rx") + 4 }));
}
document.addEventListener("focusin", focusRing);
document.addEventListener("focusout", focusRing);
