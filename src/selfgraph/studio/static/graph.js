const ns = "http://www.w3.org/2000/svg";
function svg(tag, attrs = {}, text = "") {
  const el = document.createElementNS(ns, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  if (text) el.textContent = text;
  return el;
}
const FLAT = 20;
const CELL = { w: 158, h: 44, gapX: 60, gapY: [16, 44], tall: 560, chars: 22 };
const SMALLEST = 0.78;
const STRONGEST = 2;
const BUSY = 18;
const SWEEPS = 12;
const clip = (text, n) => (text.length > n ? text.slice(0, n - 1) + "…" : text);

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

/** A curve from the right side of one box to the left side of another, or around the right side within a column. */
function curve(p, q, wide) {
  const [start, end] = [p.x + wide / 2, q.x - wide / 2 - 2];
  if (q.x === p.x) return `M${start} ${p.y}C${start + 26} ${p.y} ${start + 26} ${q.y} ${start + 3} ${q.y}`;
  const bend = q.x > p.x ? Math.max(26, (end - start) / 2) : 60;
  return `M${start} ${p.y}C${start + bend} ${p.y} ${end - bend} ${q.y} ${end} ${q.y}`;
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
  const [start, end] = [p.x - wide / 2, q.x + wide / 2 + 2];
  const bend = Math.max(26, (start - end) / 2);
  return `M${start} ${p.y}C${start - bend} ${p.y} ${end + bend} ${q.y} ${end} ${q.y}`;
}

/** Sets one node between what points at it and what it points at, a node that does both on the right. */
function aroundOne(focus, all, limit) {
  const own = all.filter((a) => a.from === focus || a.to === focus);
  const right = [...new Set(own.filter((a) => a.from === focus).map((a) => a.to))];
  const left = [...new Set(own.filter((a) => a.to === focus).map((a) => a.from))].filter((id) => !right.includes(id));
  const said = (id) => {
    const facts = own.filter((a) => a.from === id || a.to === id).flatMap((a) => a.facts);
    const kinds = [...new Set(facts.map((f) => spoken(f.label)))];
    return kinds[0] + (kinds.length > 1 ? ` +${kinds.length - 1}` : "");
  };
  const notes = new Map([...left, ...right].map((id) => [id, said(id)]));
  const order = (ids) => ids.sort((a, b) => notes.get(a).localeCompare(notes.get(b)) || a.localeCompare(b));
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
function mostLinked({ nodes, links }, limit, width) {
  const all = pairs(links);
  const degree = new Map(nodes.map((n) => [n.id, 0]));
  for (const a of all) for (const id of [a.from, a.to]) degree.set(id, (degree.get(id) || 0) + 1);
  const ids = [...degree.keys()].sort((a, b) => degree.get(b) - degree.get(a) || a.localeCompare(b)).slice(0, limit);
  const kept = new Set(ids);
  const arrows = all.filter((a) => kept.has(a.from) && kept.has(a.to));
  const spot = layers(ids, arrows, tied(arrows), columnsIn(width));
  const notes = new Map(nodes.map((n) => [n.id, n.type]));
  if (arrows.length <= SPOKEN) for (const p of spot.values()) p.x *= (CELL.w + FOCUS_GAP) / (CELL.w + CELL.gapX);
  return { spot, notes, arrows, rest: nodes.length - ids.length };
}

/** Draws a memory graph as boxes and arrows: one node with its neighbours, or the most linked ones. */
function drawMemory(data, { focus, limit, width, box, grip }) {
  const names = new Map(data.nodes.map((n) => [n.id, n]));
  const found = focus ? aroundOne(focus, pairs(data.links), limit || ROWS) : mostLinked(data, limit || FLAT, width);
  const { spot, notes, rest } = found;
  const arrows = found.arrows.filter((a) => spot.has(a.from) && spot.has(a.to));
  const lines = arrows.map((a) => {
    const [p, q] = [spot.get(a.from), spot.get(a.to)];
    const el = svg("path", { class: "call", d: between(p, q, CELL.w) });
    const words = label((p.x + q.x) / 2 + (p.x === q.x ? CELL.w / 2 + 34 : 0), (p.y + q.y) / 2 - 5, "", "said");
    words.setAttribute("text-anchor", p.x === q.x ? "start" : "middle");
    return { ...a, el, words };
  });
  const dots = [...spot].map(([id, { x, y }]) => {
    const node = names.get(id);
    const left = -CELL.w / 2;
    const el = box(
      node,
      id === focus ? "box focus" : "box",
      svg("rect", { x: left, y: -CELL.h / 2, width: CELL.w, height: CELL.h, rx: 8 }),
      label(left + 12, -3, clip(node.label, CELL.chars)),
      label(left + 12, 13, clip(id === focus ? node.type : notes.get(id), CELL.chars + 4), "where"),
    );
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
  return { memory: true, whole: true, focus, spot, lines, dots, rest, picture };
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
