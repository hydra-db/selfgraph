/* Code home as a map: topics found from what calls what, drawn as glowing knots joined by threads; open one to see its own shape. */
const INK = { ground: "#f3f3f2", text: "#20201f", dim: "#8d8d88", call: "98,98,96", warm: "161,68,28", ink: "32,32,31" };
const brain = {
  canvas: null,
  grain: null,
  nodes: [],
  links: [],
  byId: new Map(),
  near: new Map(),
  groups: [],
  cross: new Map(),
  level: null,
  view: { x: 0, y: 0, k: 1 },
  hover: null,
  picked: null,
  found: new Set(),
  anim: null,
  hits: [],
  frame: 0,
  built: "",
};

/** A stable number in [-0.5, 0.5) from an id, so the same code always draws the same way. */
function brainSeed(id, salt) {
  let x = 2166136261 ^ salt;
  for (let i = 0; i < id.length; i++) x = Math.imul(x ^ id.charCodeAt(i), 16777619);
  return (x >>> 0) / 4294967296 - 0.5;
}

/** The canvas the map is drawn on, made once under everything else in the atlas. */
function brainCanvas() {
  if (brain.canvas) return brain.canvas;
  const c = h("canvas", { id: "brain", "aria-label": "Code graph" });
  $("#atlas").prepend(c);
  brain.canvas = c;
  new ResizeObserver(() => brainSize()).observe(c);
  brainInput(c);
  return c;
}

/** Matches the canvas to its box at the screen's pixel ratio and redraws. */
function brainSize() {
  const c = brain.canvas;
  const { width, height } = c.getBoundingClientRect();
  const r = devicePixelRatio || 1;
  c.width = Math.round(width * r);
  c.height = Math.round(height * r);
  brainDraw();
}

/** Groups the dots by Louvain modularity: each dot joins the group it shares the most weight with, then groups merge, until nothing moves. */
function brainCommunities(count, edges) {
  let of = Array.from({ length: count }, (_, i) => i);
  let n = count;
  let list = edges;
  for (let level = 0; level < 6; level++) {
    const adj = Array.from({ length: n }, () => []);
    const k = new Float64Array(n);
    let m2 = 0;
    for (const [a, b, w] of list) {
      k[a] += w;
      k[b] += w;
      m2 += 2 * w;
      if (a !== b) adj[a].push(b, w), adj[b].push(a, w);
    }
    if (!m2) break;
    const c = Int32Array.from({ length: n }, (_, i) => i);
    const tot = Float64Array.from(k);
    let moved = false;
    for (let pass = 0; pass < 16; pass++) {
      let any = false;
      for (let i = 0; i < n; i++) {
        const own = c[i];
        const into = new Map();
        for (let j = 0; j < adj[i].length; j += 2) into.set(c[adj[i][j]], (into.get(c[adj[i][j]]) || 0) + adj[i][j + 1]);
        tot[own] -= k[i];
        let best = own;
        let gain = (into.get(own) || 0) - (tot[own] * k[i]) / m2;
        for (const [to, w] of into) {
          const g = w - (tot[to] * k[i]) / m2;
          if (g > gain + 1e-12) [best, gain] = [to, g];
        }
        tot[best] += k[i];
        if (best !== own) (c[i] = best), (any = moved = true);
      }
      if (!any) break;
    }
    if (!moved) break;
    const ids = new Map();
    for (let i = 0; i < n; i++) if (!ids.has(c[i])) ids.set(c[i], ids.size);
    of = of.map((s) => ids.get(c[s]));
    const sum = new Map();
    for (const [a, b, w] of list) {
      const [p, q] = [ids.get(c[a]), ids.get(c[b])].sort((x, y) => x - y);
      sum.set(p * 1e6 + q, (sum.get(p * 1e6 + q) || 0) + w);
    }
    list = [...sum].map(([key, w]) => [Math.floor(key / 1e6), key % 1e6, w]);
    n = ids.size;
  }
  return of;
}

/** A short key for the indexed code, so the map is rebuilt only when the code changed. */
const brainKey = () => S.code.map((r) => r.id + ":" + (r.revision ?? "")).sort().join("|") + "#" + Object.keys(S.ents).filter(isCode).length;

/** Files and declarations with their links, the topics they fall into, and where each topic sits. */
function brainBuild() {
  const key = brainKey();
  if (brain.built === key) return false;
  brain.built = key;
  const was = { level: brain.level?.name, picked: brain.picked?.id };
  const nodes = [];
  const byId = new Map();
  const add = (e, file) => {
    const n = { id: e.id, name: file ? e.name.split("/").at(-1) : e.name.split(".").at(-1), file, path: file ? e.name : e.properties.path, deg: 0, i: nodes.length };
    nodes.push(n);
    byId.set(e.id, n);
  };
  for (const e of Object.values(S.ents)) if (isCode(e.id) && isFile(e)) add(e, true);
  for (const e of Object.values(S.ents)) if (isCode(e.id) && e.properties?.line && byId.has(fileOf(e.id))) add(e, false);
  const links = [];
  const seen = new Set();
  const link = (a, b, kind) => {
    if (!a || !b || a === b) return;
    const k = a.id < b.id ? a.id + "\n" + b.id : b.id + "\n" + a.id;
    if (seen.has(k)) return;
    seen.add(k);
    links.push({ a, b, kind });
    a.deg++;
    b.deg++;
  };
  for (const n of nodes) if (!n.file) link(n, byId.get(fileOf(n.id)), "holds");
  for (const r of S.code) if (CALLING.has(r.type) || r.type === "IMPORTS") link(byId.get(r.from_entity), byId.get(r.to_entity), r.type === "IMPORTS" ? "imports" : "calls");
  const near = new Map(nodes.map((n) => [n, new Set()]));
  for (const l of links) near.get(l.a).add(l.b), near.get(l.b).add(l.a);
  const dir = new Set();
  const calls = new Map();
  for (const r of S.code) {
    const [a, b] = [byId.get(r.from_entity), byId.get(r.to_entity)];
    if (!a || !b || !(CALLING.has(r.type) || r.type === "IMPORTS")) continue;
    dir.add(a.id + "\n" + b.id);
    const at = calls.get(a) || calls.set(a, new Map()).get(a);
    for (const line of r.properties?.lines || []) (at.get(line) || at.set(line, new Set()).get(line)).add(b);
  }

  const of = brainCommunities(nodes.length, links.map((l) => [l.a.i, l.b.i, l.kind === "holds" ? 2 : 1]));
  const sets = new Map();
  nodes.forEach((n, i) => (sets.get(of[i]) || sets.set(of[i], []).get(of[i])).push(n));
  const ranked = [...sets.values()].sort((a, b) => b.length - a.length || (a[0].id < b[0].id ? -1 : 1));
  const groups = ranked.filter((m) => m.length >= 15).slice(0, 14).map((members, i) => ({ i, members }));
  const loose = { i: groups.length, members: [], loose: true };
  const home = new Map();
  for (const g of groups) for (const n of g.members) home.set(n, g);
  for (const m of ranked)
    if (!home.has(m[0]))
      for (const n of m) {
        const tally = new Map();
        for (const o of near.get(n)) if (home.has(o)) tally.set(home.get(o), (tally.get(home.get(o)) || 0) + 1);
        const best = [...tally].sort((a, b) => b[1] - a[1] || a[0].i - b[0].i)[0];
        (best ? best[0] : loose).members.push(n);
      }
  if (loose.members.length) groups.push(loose);
  const used = new Set();
  for (const g of groups) {
    for (const n of g.members) n.g = g;
    const files = new Map();
    for (const n of g.members) files.set(n.path, (files.get(n.path) || 0) + 1 + n.deg);
    g.file = [...files].sort((a, b) => b[1] - a[1])[0][0];
    let name = g.loose ? "loose ends" : g.file.split("/").at(-1).replace(/\.\w+$/, "");
    if (used.has(name)) name += " · " + (g.members.filter((n) => !n.file).sort((a, b) => b.deg - a.deg)[0]?.name ?? g.i);
    used.add(name);
    g.name = name;
    g.count = g.inside = g.outside = 0;
  }
  const cross = new Map();
  for (const l of links) {
    if (l.kind !== "holds") l.a.g === l.b.g ? l.a.g.inside++ : (l.a.g.outside++, l.b.g.outside++);
    l.a.g.count++;
    if (l.a.g === l.b.g) continue;
    l.b.g.count++;
    const [p, q] = l.a.g.i < l.b.g.i ? [l.a.g, l.b.g] : [l.b.g, l.a.g];
    const k = p.i + "|" + q.i;
    (cross.get(k) || cross.set(k, { p, q, links: [] }).get(k)).links.push(l);
  }
  Object.assign(brain, { nodes, links, byId, near, dir, calls, groups, cross, level: null, picked: null, hover: null, found: new Set() });
  brainTopicLayout();
  const picked = byId.get(was.picked) || null;
  const level = picked?.g || groups.find((g) => g.name === was.level) || null;
  if (level) brainInner(level);
  Object.assign(brain, { level, picked });
  brainFind();
  return true;
}

/** The dots whose name or file holds the search words. */
function brainFind() {
  const words = codeFilter.trim().toLowerCase();
  brain.found = new Set(words ? brain.nodes.filter((x) => x.name.toLowerCase().includes(words) || x.path.toLowerCase().includes(words)) : []);
}

/** The two topics' shared links, if any. */
const brainTie = (p, q) => brain.cross.get(Math.min(p.i, q.i) + "|" + Math.max(p.i, q.i));

/** Places the topics: every pair pushes apart, linked pairs pull together, the busiest settle in the middle. */
function brainTopicLayout() {
  const { groups } = brain;
  groups.forEach((g, i) => {
    g.r = 16 + Math.sqrt(g.members.length) * 3.6;
    g.x = Math.cos(i * 2.39996) * 140 * Math.sqrt(i + 1);
    g.y = Math.sin(i * 2.39996) * 140 * Math.sqrt(i + 1);
  });
  const ties = [...brain.cross.values()].map((c) => ({ p: c.p, q: c.q, w: c.links.length }));
  for (let t = 0; t < 600; t++) {
    const a = 1 - t / 600;
    for (const g of groups) (g.vx = -g.x * 0.012), (g.vy = -g.y * 0.012);
    for (let i = 0; i < groups.length; i++)
      for (let j = i + 1; j < groups.length; j++) {
        const [p, q] = [groups[i], groups[j]];
        const dx = q.x - p.x;
        const dy = q.y - p.y;
        const d = Math.hypot(dx, dy) || 1;
        const want = p.r + q.r + 170;
        const f = 16000 / (d * d) + (d < want ? (want - d) * 0.25 : 0);
        p.vx -= (dx / d) * f;
        p.vy -= (dy / d) * f;
        q.vx += (dx / d) * f;
        q.vy += (dy / d) * f;
      }
    for (const { p, q, w } of ties) {
      const dx = q.x - p.x;
      const dy = q.y - p.y;
      const d = Math.hypot(dx, dy) || 1;
      const f = (d - (p.r + q.r) * 2.8) * 0.0025 * Math.log1p(w);
      p.vx += (dx / d) * f;
      p.vy += (dy / d) * f;
      q.vx -= (dx / d) * f;
      q.vy -= (dy / d) * f;
    }
    for (const g of groups) (g.x += g.vx * a), (g.y += g.vy * a);
  }
  for (const g of groups)
    for (const n of g.members) {
      const turn = (brainSeed(n.id, 7) + 0.5) * Math.PI * 2;
      const reach = (g.r * (0.06 + 1.2 * (brainSeed(n.id, 8) + 0.5) ** 1.8)) / (1 + Math.sqrt(n.deg) * 0.07);
      n.kx = g.x + Math.cos(turn) * reach;
      n.ky = g.y + Math.sin(turn) * reach;
    }
}

/** A Barnes-Hut tree over the dots, so pushing every pair apart costs n log n. */
function brainTree(nodes) {
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const n of nodes) [x0, y0, x1, y1] = [Math.min(x0, n.x), Math.min(y0, n.y), Math.max(x1, n.x), Math.max(y1, n.y)];
  const root = { x0, y0, size: Math.max(x1 - x0, y1 - y0) + 1, mass: 0, cx: 0, cy: 0, kids: null, node: null };
  const put = (q, n, depth) => {
    q.cx = (q.cx * q.mass + n.x) / (q.mass + 1);
    q.cy = (q.cy * q.mass + n.y) / (q.mass + 1);
    q.mass++;
    if (!q.kids && !q.node) return void (q.node = n);
    if (!q.kids) {
      if (depth > 24) return;
      q.kids = [null, null, null, null];
      const was = q.node;
      q.node = null;
      down(q, was, depth);
    }
    down(q, n, depth);
  };
  const down = (q, n, depth) => {
    const half = q.size / 2;
    const i = (n.x >= q.x0 + half ? 1 : 0) + (n.y >= q.y0 + half ? 2 : 0);
    q.kids[i] ||= { x0: q.x0 + (i & 1 ? half : 0), y0: q.y0 + (i & 2 ? half : 0), size: half, mass: 0, cx: 0, cy: 0, kids: null, node: null };
    put(q.kids[i], n, depth + 1);
  };
  for (const n of nodes) put(root, n, 0);
  return root;
}

/** One step of the force layout inside a topic. */
function brainTick(nodes, links, a) {
  const tree = brainTree(nodes);
  for (const n of nodes) {
    const stack = [tree];
    while (stack.length) {
      const q = stack.pop();
      if (!q.mass || q.node === n) continue;
      const dx = q.cx - n.x;
      const dy = q.cy - n.y;
      const d2 = dx * dx + dy * dy + 1;
      if (q.kids && (q.size * q.size) / d2 > 0.64) {
        for (const k of q.kids) if (k) stack.push(k);
        continue;
      }
      const f = (-45 * q.mass * a) / d2;
      n.vx += dx * f;
      n.vy += dy * f;
    }
  }
  for (const { a: p, b: q, kind } of links) {
    const dx = q.x - p.x;
    const dy = q.y - p.y;
    const d = Math.sqrt(dx * dx + dy * dy) || 1;
    const f = ((d - (kind === "holds" ? 45 : 50)) / d) * (kind === "holds" ? 0.06 : 0.08 / Math.sqrt(Math.min(p.deg, q.deg))) * a;
    const share = q.deg / (p.deg + q.deg);
    p.vx += dx * f * share;
    p.vy += dy * f * share;
    q.vx -= dx * f * (1 - share);
    q.vy -= dy * f * (1 - share);
  }
  for (const n of nodes) {
    n.vx = (n.vx - n.x * 0.03 * a) * 0.58;
    n.vy = (n.vy - n.y * 0.03 * a) * 0.58;
    n.x += n.vx;
    n.y += n.vy;
  }
}

/** A topic opened: its members laid out by their own links, and the topics it reaches set round the rim. */
function brainInner(g) {
  if (g.inner) return g.inner;
  const set = new Set(g.members);
  const pts = g.members.map((n) => ({ n, x: (n.kx - g.x) * 5, y: (n.ky - g.y) * 5, vx: 0, vy: 0, deg: 1 }));
  const at = new Map(pts.map((p) => [p.n, p]));
  const ties = [];
  const inside = [];
  for (const l of brain.links)
    if (set.has(l.a) && set.has(l.b)) {
      const [p, q] = [at.get(l.a), at.get(l.b)];
      p.deg++;
      q.deg++;
      ties.push({ a: p, b: q, kind: l.kind });
      inside.push(l);
    }
  for (let t = 0; t < 240; t++) brainTick(pts, ties, 1 - t / 240);
  const reach = pts.map((p) => Math.hypot(p.x, p.y)).sort((a, b) => a - b);
  const s = 300 / (reach[Math.floor(reach.length * 0.95)] || 1);
  for (const p of pts) Object.assign(p.n, { lx: p.x * s, ly: p.y * s, ldeg: p.deg - 1 });
  const out = new Map();
  for (const l of brain.links) {
    const [m, o] = set.has(l.a) && !set.has(l.b) ? [l.a, l.b] : set.has(l.b) && !set.has(l.a) ? [l.b, l.a] : [];
    if (m) (out.get(o.g) || out.set(o.g, []).get(o.g)).push({ m, o, kind: l.kind });
  }
  const rim = [...out]
    .sort((a, b) => b[1].length - a[1].length)
    .slice(0, 10)
    .map(([o, list]) => ({ g: o, list, t: Math.atan2(o.y - g.y, o.x - g.x) }))
    .sort((a, b) => a.t - b.t);
  for (let pass = 0; pass < 80; pass++)
    for (let i = 0; i < rim.length; i++) {
      const [p, q] = [rim[i], rim[(i + 1) % rim.length]];
      if (p === q) break;
      const gap = (q.t - p.t + Math.PI * 4) % (Math.PI * 2);
      if (gap < 0.5) (p.t -= (0.5 - gap) / 2), (q.t += (0.5 - gap) / 2);
    }
  for (const r of rim) Object.assign(r, { x: Math.cos(r.t) * 520, y: Math.sin(r.t) * 520, r: 10 + Math.sqrt(r.g.members.length) * 1.5 });
  const hubs = new Set([...g.members].sort((a, b) => b.ldeg - a.ldeg).slice(0, 10));
  g.inner = { links: inside, rim, hubs };
  return g.inner;
}

/** The film grain laid over the ground. */
function brainGrain(g) {
  if (!brain.grain) {
    const c = document.createElement("canvas");
    c.width = c.height = 192;
    const x = c.getContext("2d");
    const img = x.createImageData(192, 192);
    for (let i = 0; i < img.data.length; i += 4) {
      const v = Math.random() * 90;
      img.data.set([v, v, v, Math.random() < 0.35 ? 5 + Math.random() * 7 : 0], i);
    }
    x.putImageData(img, 0, 0);
    brain.grain = g.createPattern(c, "repeat");
  }
  return brain.grain;
}

const brainEase = (t) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);
const brainMix = (a, b, e) => ({ k: Math.exp(Math.log(a.k) + (Math.log(b.k) - Math.log(a.k)) * e), x: a.x + (b.x - a.x) * e, y: a.y + (b.y - a.y) * e });

/** Draws the ground, then the level on show, or both while the camera moves between them. */
function brainDraw() {
  const c = brain.canvas;
  if (!c || c.hidden) return;
  const g = c.getContext("2d");
  const r = devicePixelRatio || 1;
  const W = c.width / r;
  const H = c.height / r;
  g.setTransform(r, 0, 0, r, 0, 0);
  g.globalCompositeOperation = "source-over";
  g.fillStyle = INK.ground;
  g.fillRect(0, 0, W, H);
  const shade = g.createRadialGradient(W / 2, H / 2, Math.min(W, H) * 0.2, W / 2, H / 2, Math.max(W, H) * 0.75);
  shade.addColorStop(0, "rgba(255,255,255,0.5)");
  shade.addColorStop(1, "rgba(255,255,255,0)");
  g.fillStyle = shade;
  g.fillRect(0, 0, W, H);
  g.fillStyle = brainGrain(g);
  g.fillRect(0, 0, W, H);
  brain.hits = [];
  const a = brain.anim;
  if (a) {
    const e = brainEase(Math.min(1, (performance.now() - a.start) / 700));
    brainScene(g, W, H, a.from, brainMix(a.v0, a.v1, e), 1 - e, false);
    brainScene(g, W, H, a.to, brainMix(a.w0, a.w1, e), e, e > 0.85);
  } else brainScene(g, W, H, brain.level, brain.view, 1, true);
}

/** Draws one level: the topic map, or a topic opened. */
function brainScene(g, W, H, level, v, alpha, named) {
  if (alpha < 0.01) return;
  const r = devicePixelRatio || 1;
  g.setTransform(r * v.k, 0, 0, r * v.k, r * (W / 2 + v.x), r * (H / 2 + v.y));
  g.globalCompositeOperation = "multiply";
  if (level) brainInnerScene(g, W, H, v, alpha, named, level);
  else brainTopicScene(g, W, H, v, alpha, named);
  g.globalCompositeOperation = "source-over";
  g.globalAlpha = 1;
  g.shadowBlur = 0;
}

/** A dark core with a soft halo, the mark of a knot. */
function brainCore(g, x, y, R, a) {
  const glow = g.createRadialGradient(x, y, 0, x, y, R);
  glow.addColorStop(0, `rgba(32,32,31,${0.85 * a})`);
  glow.addColorStop(0.07, `rgba(98,98,96,${0.42 * a})`);
  glow.addColorStop(0.3, `rgba(150,150,146,${0.1 * a})`);
  glow.addColorStop(1, "rgba(255,255,255,0)");
  g.fillStyle = glow;
  g.beginPath();
  g.arc(x, y, R, 0, Math.PI * 2);
  g.fill();
}

/** One curved thread, bent to one side by a stable amount so bundles fan out instead of stacking. */
function brainThread(g, x0, y0, x1, y1, seed, bend) {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const d = Math.hypot(dx, dy) || 1;
  const off = (0.08 + seed * bend) * d;
  g.moveTo(x0, y0);
  g.quadraticCurveTo((x0 + x1) / 2 - (dy / d) * off, (y0 + y1) / 2 + (dx / d) * off, x1, y1);
}

const brainInk = (kind, a) => `rgba(${kind === "imports" ? INK.warm : kind === "holds" ? INK.ink : INK.call},${a})`;

/** The top level: topics as knots, with threads for the links between them. */
function brainTopicScene(g, W, H, v, alpha, named) {
  const focus = brain.hover?.members ? brain.hover : null;
  const searching = brain.found.size > 0;
  const hits = new Map();
  for (const n of brain.found) hits.set(n.g, (hits.get(n.g) || 0) + 1);
  const awake = (gr) => (!focus || gr === focus || brainTie(focus, gr)) && (!searching || hits.has(gr));
  g.lineWidth = 0.9 / v.k;
  for (const c of brain.cross.values()) {
    const on = (!focus || c.p === focus || c.q === focus) && (!searching || (hits.has(c.p) && hits.has(c.q)));
    const strands = Math.min(20, 2 + Math.round(Math.sqrt(c.links.length) * 1.5));
    const a = (on ? (focus ? 0.32 : 0.085) : 0.015) * alpha;
    for (const kind of ["calls", "imports"]) {
      g.strokeStyle = brainInk(kind, a);
      g.beginPath();
      for (let s = 0; s < strands; s++) {
        const l = c.links[Math.floor((s * c.links.length) / strands)];
        if ((l.kind === "imports") !== (kind === "imports")) continue;
        brainThread(g, l.a.kx, l.a.ky, l.b.kx, l.b.ky, brainSeed(l.a.id + l.b.id, 3), 0.14);
      }
      g.stroke();
    }
  }
  for (const gr of brain.groups) {
    const a = alpha * (awake(gr) ? 1 : 0.22);
    g.lineWidth = 0.55 / v.k;
    g.strokeStyle = `rgba(${INK.call},${0.06 * a})`;
    g.beginPath();
    for (const n of gr.members) g.moveTo(gr.x, gr.y), g.lineTo(n.kx, n.ky);
    g.stroke();
    const s = 1.3 / v.k;
    g.fillStyle = `rgba(${INK.ink},${0.55 * a})`;
    for (const n of gr.members) g.fillRect(n.kx - s / 2, n.ky - s / 2, s, s);
    brainCore(g, gr.x, gr.y, gr.r * (gr.loose ? 0.5 : 0.95), a * (gr.loose ? 0.5 : 1));
  }
  if (!named) return;
  const r = devicePixelRatio || 1;
  g.globalCompositeOperation = "source-over";
  g.setTransform(r, 0, 0, r, 0, 0);
  const taken = [];
  const order = [...brain.groups].sort((p, q) => (q === focus) - (p === focus) || q.count - p.count);
  for (const gr of order) {
    const sx = W / 2 + v.x + gr.x * v.k;
    const sy = H / 2 + v.y + gr.y * v.k;
    const off = Math.max(10, gr.r * v.k * 0.55) + 8;
    const left = sx < W / 2;
    const count = searching ? hits.get(gr) || 0 : gr.count;
    const box = brainLabel(g, gr.name, count, left ? sx - off : sx + off, sy + off * 0.75, left ? "right" : "left", 15, alpha * (awake(gr) ? 1 : 0.35), taken, gr === focus, searching);
    if (box) brain.hits.push({ box, target: gr });
  }
}

/** Inside a topic: its members and their links, with the topics it reaches round the rim. */
function brainInnerScene(g, W, H, v, alpha, named, gr) {
  const inner = brainInner(gr);
  const node = brain.hover && !brain.hover.members ? brain.hover : brain.picked?.g === gr ? brain.picked : null;
  const lit = node ? new Set([node, ...brain.near.get(node)]) : null;
  const toward = brain.hover?.members ? brain.hover : null;
  const searching = brain.found.size > 0;
  g.lineWidth = 0.9 / v.k;
  for (const rim of inner.rim) {
    const step = Math.max(1, rim.list.length / 40);
    for (let i = 0; i < rim.list.length; i += step) {
      const t = rim.list[Math.floor(i)];
      const on = node ? t.m === node : toward ? toward === rim.g : true;
      g.strokeStyle = brainInk(t.kind, (on ? (node || toward ? 0.55 : 0.09) : 0.02) * alpha);
      g.beginPath();
      const s = brainSeed(t.o.id, 5);
      brainThread(g, t.m.lx, t.m.ly, rim.x + s * rim.r, rim.y + brainSeed(t.o.id, 6) * rim.r, brainSeed(t.m.id + t.o.id, 4), 0.2);
      g.stroke();
    }
  }
  for (const l of inner.links) {
    const on = node && (l.a === node || l.b === node);
    g.strokeStyle = brainInk(l.kind, (lit ? (on ? 0.8 : 0.025) : l.kind === "holds" ? 0.06 : 0.16) * alpha);
    g.beginPath();
    brainThread(g, l.a.lx, l.a.ly, l.b.lx, l.b.ly, brainSeed(l.a.id + l.b.id, 2), 0.12);
    g.stroke();
  }
  for (const rim of inner.rim) {
    const a = alpha * (toward && toward !== rim.g ? 0.35 : 1);
    const scale = rim.r / rim.g.r;
    g.lineWidth = 0.5 / v.k;
    g.strokeStyle = `rgba(${INK.call},${0.07 * a})`;
    g.beginPath();
    for (const n of rim.g.members.slice(0, 160)) g.moveTo(rim.x, rim.y), g.lineTo(rim.x + (n.kx - rim.g.x) * scale, rim.y + (n.ky - rim.g.y) * scale);
    g.stroke();
    brainCore(g, rim.x, rim.y, rim.r * 1.1, a);
  }
  for (const n of gr.members) {
    const dim = (lit && !lit.has(n)) || (searching && !brain.found.has(n));
    const rad = (1.1 + Math.sqrt(n.ldeg) * 0.4) / v.k;
    if (inner.hubs.has(n) && !dim) brainCore(g, n.lx, n.ly, rad * 9, 0.55 * alpha);
    g.fillStyle = `rgba(${INK.ink},${(dim ? 0.15 : 0.85) * alpha})`;
    g.beginPath();
    g.arc(n.lx, n.ly, rad, 0, Math.PI * 2);
    g.fill();
    if (n === node || brain.found.has(n)) {
      g.lineWidth = 1.2 / v.k;
      g.strokeStyle = n === node ? `rgba(${INK.ink},${alpha})` : `rgba(${INK.warm},${alpha})`;
      g.beginPath();
      g.arc(n.lx, n.ly, rad + 3 / v.k, 0, Math.PI * 2);
      g.stroke();
    }
  }
  if (!named) return;
  const r = devicePixelRatio || 1;
  g.globalCompositeOperation = "source-over";
  g.setTransform(r, 0, 0, r, 0, 0);
  const at = (x, y) => [W / 2 + v.x + x * v.k, H / 2 + v.y + y * v.k];
  const taken = [];
  const top = Math.max(118, at(0, Math.min(...gr.members.map((n) => n.ly)))[1] - 34);
  const [cx] = at(0, 0);
  const head = brainLabel(g, gr.name, inner.links.length, cx, top, "center", 22, alpha, taken, true, false);
  if (head) brainBrackets(g, head, alpha);
  for (const rim of inner.rim) {
    const [sx, sy] = at(rim.x, rim.y);
    const off = rim.r * v.k + 8;
    const left = sx < W / 2;
    const box = brainLabel(g, rim.g.name, rim.list.length, left ? sx - off : sx + off, sy + 5, left ? "right" : "left", 14, alpha * (toward && toward !== rim.g ? 0.4 : 1), taken, rim.g === toward, false);
    if (box) brain.hits.push({ box, target: rim.g });
  }
  const rank = (n) => (n === node ? 4e6 : lit?.has(n) ? 3e6 : brain.found.has(n) ? 2e6 : inner.hubs.has(n) ? 1e6 : 0) + n.ldeg;
  const named2 = [...gr.members].sort((p, q) => rank(q) - rank(p));
  let shown = 0;
  for (const n of named2) {
    if (shown > 34 || (!lit && !searching && rank(n) < 1e6 && v.k < 1.6)) break;
    if (lit && !lit.has(n) && !brain.found.has(n) && shown > 20) break;
    const [sx, sy] = at(n.lx, n.ly);
    if (sx < 0 || sy < 0 || sx > W || sy > H) continue;
    const bright = n === node || lit?.has(n) || brain.found.has(n);
    const box = brainLabel(g, n.name, 0, sx + (1.1 + Math.sqrt(n.ldeg) * 0.4) + 6, sy + 4, "left", 12, alpha * (lit && !bright ? 0.5 : 1), taken, n === node, false, bright ? INK.text : "#7a7a76");
    if (box) (brain.hits.push({ box, target: n }), shown++);
  }
}

/** Draws a name, and a link count after it, on a soft patch of the ground; skips it if it would cover a name already drawn. */
function brainLabel(g, name, count, x, y, align, size, alpha, taken, force, warm, ink = INK.text) {
  g.font = `500 ${size}px Geist, system-ui, sans-serif`;
  const wName = g.measureText(name).width;
  g.font = `400 ${size - 2}px Geist, system-ui, sans-serif`;
  const tail = count ? g.measureText(count.toLocaleString()).width + size * 0.95 + 8 : 0;
  const w = wName + tail;
  const x0 = align === "right" ? x - w : align === "center" ? x - w / 2 : x;
  const box = [x0 - 4, y - size, x0 + w + 4, y + size * 0.35];
  if (!force && taken.some((t) => box[0] < t[2] && box[2] > t[0] && box[1] < t[3] && box[3] > t[1])) return null;
  taken.push(box);
  g.globalAlpha = alpha;
  g.textAlign = "left";
  g.shadowColor = INK.ground;
  g.shadowBlur = 10;
  g.font = `500 ${size}px Geist, system-ui, sans-serif`;
  g.fillStyle = ink;
  g.fillText(name, x0, y);
  g.fillText(name, x0, y);
  if (count) {
    const ix = x0 + wName + 8 + size * 0.38;
    g.strokeStyle = g.fillStyle = warm ? `rgb(${INK.warm})` : INK.dim;
    brainLinkIcon(g, ix, y - size * 0.32, size * 0.72);
    g.font = `400 ${size - 2}px Geist, system-ui, sans-serif`;
    g.fillText(count.toLocaleString(), ix + size * 0.55, y);
  }
  g.shadowBlur = 0;
  g.globalAlpha = 1;
  return box;
}

/** A small chain link, the mark beside a count of links. */
function brainLinkIcon(g, x, y, s) {
  g.save();
  g.translate(x, y);
  g.rotate(-Math.PI / 4);
  g.lineWidth = 1.1;
  g.shadowBlur = 0;
  g.beginPath();
  g.roundRect(-s * 0.58, -s * 0.2, s * 0.62, s * 0.4, s * 0.2);
  g.roundRect(-s * 0.04, -s * 0.2, s * 0.62, s * 0.4, s * 0.2);
  g.stroke();
  g.restore();
}

/** Corner marks round the open topic's name. */
function brainBrackets(g, [x0, y0, x1, y1], alpha) {
  const [l, t, r, b, s] = [x0 - 10, y0 - 9, x1 + 10, y1 + 9, 7];
  g.globalAlpha = alpha * 0.8;
  g.strokeStyle = INK.text;
  g.lineWidth = 1;
  g.beginPath();
  for (const [x, y, dx, dy] of [[l, t, 1, 1], [r, t, -1, 1], [l, b, 1, -1], [r, b, -1, -1]]) g.moveTo(x + dx * s, y), g.lineTo(x, y), g.lineTo(x, y + dy * s);
  g.stroke();
  g.globalAlpha = 1;
}

/** The view that fits a level on the canvas. */
function brainFitView(level) {
  const { width, height } = brain.canvas.getBoundingClientRect();
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
  const grow = (x, y, pad) => ([x0, y0, x1, y1] = [Math.min(x0, x - pad), Math.min(y0, y - pad), Math.max(x1, x + pad), Math.max(y1, y + pad)]);
  if (level) {
    for (const n of level.members) grow(n.lx, n.ly, 0);
    for (const r of brainInner(level).rim) grow(r.x, r.y, r.r);
  } else for (const g of brain.groups) grow(g.x, g.y, g.r);
  const k = Math.min(2.5, (width - 300) / (x1 - x0 || 1), (height - 250) / (y1 - y0 || 1));
  return { k, x: (-(x0 + x1) / 2) * k, y: (-(y0 + y1) / 2) * k + 20 };
}

/** Fits the level on show to the canvas. */
function brainFit() {
  brain.view = brainFitView(brain.level);
  brainDraw();
}

/** Flies the camera from the level on show to another. */
function brainGo(to, pick = null) {
  const from = brain.level;
  if (from === to) return void brainPick(pick);
  if (to) brainInner(to);
  const v0 = brain.view;
  const w1 = brainFitView(to);
  let v1;
  let w0;
  if (!from) {
    v1 = { k: v0.k * 6, x: -to.x * v0.k * 6, y: -to.y * v0.k * 6 };
    w0 = { k: w1.k * 0.25, x: w1.x * 0.25, y: w1.y * 0.25 };
  } else {
    const rim = brainInner(from).rim.find((r) => r.g === to);
    v1 = rim ? { k: v0.k * 4, x: -rim.x * v0.k * 4, y: -rim.y * v0.k * 4 } : { k: v0.k * 0.2, x: 0, y: 0 };
    w0 = to ? { k: w1.k * 0.25, x: w1.x * 0.25, y: w1.y * 0.25 } : { k: w1.k * 5, x: -from.x * w1.k * 5, y: -from.y * w1.k * 5 };
  }
  brain.anim = { from, to, v0, v1, w0, w1, start: performance.now() };
  Object.assign(brain, { level: to, view: w1, hover: null, picked: pick });
  cancelAnimationFrame(brain.frame);
  const step = () => {
    brainDraw();
    if (performance.now() - brain.anim.start < 700) brain.frame = requestAnimationFrame(step);
    else (brain.anim = null), brainDraw();
  };
  brain.frame = requestAnimationFrame(step);
  brainTools();
  brainPanel();
}

/** Shows a dot in the panel, opening its topic first when it lives in another. */
function brainPick(n) {
  if (n && n.g !== brain.level) return brainGo(n.g, n);
  brain.picked = n;
  brainDraw();
  brainPanel();
}

/** What lies under a point on the canvas: a name, a knot, or a dot. */
function brainAt(px, py) {
  const { width, height } = brain.canvas.getBoundingClientRect();
  const { x, y, k } = brain.view;
  const gx = (px - width / 2 - x) / k;
  const gy = (py - height / 2 - y) / k;
  const dot = (reach) => {
    let best = null;
    let bestD = (reach / k) ** 2;
    for (const n of brain.level.members) {
      const d = (n.lx - gx) ** 2 + (n.ly - gy) ** 2;
      if (d < bestD) [best, bestD] = [n, d];
    }
    return best;
  };
  const under = brain.level && dot(4);
  if (under) return under;
  for (const { box, target } of brain.hits) if (px >= box[0] && px <= box[2] && py >= box[1] && py <= box[3]) return target;
  if (!brain.level) return brain.groups.find((g) => Math.hypot(g.x - gx, g.y - gy) < Math.max(g.r * 0.8, 14 / k)) ?? null;
  const rim = brainInner(brain.level).rim.find((r) => Math.hypot(r.x - gx, r.y - gy) < Math.max(r.r * 1.2, 14 / k));
  return rim ? rim.g : dot(9);
}

/** Pan, zoom, hover, pick and open on the canvas, and Esc to step back. */
function brainInput(c) {
  let pan = null;
  let moved = 0;
  c.addEventListener("pointerdown", (e) => {
    c.setPointerCapture(e.pointerId);
    pan = { x: e.clientX, y: e.clientY };
    moved = 0;
  });
  c.addEventListener("pointermove", (e) => {
    if (brain.anim) return;
    if (pan) {
      moved += Math.abs(e.clientX - pan.x) + Math.abs(e.clientY - pan.y);
      brain.view = { ...brain.view, x: brain.view.x + e.clientX - pan.x, y: brain.view.y + e.clientY - pan.y };
      pan = { x: e.clientX, y: e.clientY };
      if (moved > 3) return void brainDraw();
    }
    const box = c.getBoundingClientRect();
    const at = brainAt(e.clientX - box.left, e.clientY - box.top);
    if (at === brain.hover) return;
    brain.hover = at;
    c.style.cursor = at ? "pointer" : "grab";
    c.title = !at ? "" : at.members ? `${at.name}\n${plural(at.members.length, "member")}` : `${ent(at.id).name}\n${placeOf(ent(at.id))}`;
    brainDraw();
  });
  c.addEventListener("pointerup", () => {
    const at = brain.hover;
    pan = null;
    if (moved > 3 || brain.anim) return;
    if (at?.members) brainGo(at);
    else brainPick(at);
  });
  c.addEventListener("dblclick", () => brain.hover && !brain.hover.members && jump(url("entity", brain.hover.id)));
  c.addEventListener("pointerleave", () => {
    brain.hover = null;
    brainDraw();
  });
  c.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      if (brain.anim) return;
      const box = c.getBoundingClientRect();
      const [px, py] = [e.clientX - box.left - box.width / 2, e.clientY - box.top - box.height / 2];
      const { x, y, k } = brain.view;
      const nk = Math.min(8, Math.max(0.05, k * Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015))));
      const fit = brainFitView(brain.level).k;
      if (!brain.level && nk > fit * 4 && brain.hover?.members) return brainGo(brain.hover);
      if (brain.level && nk < fit * 0.45) return brainGo(null);
      brain.view = { k: nk, x: px - ((px - x) * nk) / k, y: py - ((py - y) * nk) / k };
      brainDraw();
    },
    { passive: false },
  );
  addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || c.hidden || e.target.closest?.("input, textarea")) return;
    if (brain.picked) brainPick(null);
    else if (brain.level) brainGo(null);
  });
}

/** The tools under the map: the way back up, and a reset. */
function brainTools() {
  const up = brain.level ? [B("All topics", () => brainGo(null)), h("span", { class: "brain-here" }, brain.level.name)] : [];
  $("#code-tools").replaceChildren(...up, resetButton(brainFit));
  $("#legend").replaceChildren(h("span", { class: "mapinfo" }, `${plural(brain.groups.length, "topic")} · ${plural(brain.nodes.length, "dot")} · ${plural(brain.links.length, "link")}`));
}

/** Shows the map in the atlas, building it first when the code changed. */
function paintWhole() {
  const c = brainCanvas();
  document.body.classList.add("brain-on");
  c.hidden = false;
  const first = brainBuild();
  codeView = null;
  brainTools();
  brainSize();
  if (first) brainFit();
}

/** The Code tab: the map and its panel. */
function codeHome() {
  paintWhole();
  brainPanel();
}

/** How much of a topic's calls and imports stay inside it, from 0 to 1. */
const brainCohesion = (g) => g.inside / (g.inside + g.outside || 1);

/** How one node relates to another, read from the direction of their link. */
function brainVerb(n, m) {
  if (brain.dir.has(n.id + "\n" + m.id)) return "calls";
  if (brain.dir.has(m.id + "\n" + n.id)) return "called by";
  return n.file ? "declared here" : "in this file";
}

/** What couples a topic to a neighbour: the kinds of link that cross, and the pairs that carry the most. */
function brainCoupling(list) {
  const pairs = new Map();
  let imports = 0;
  for (const t of list) if (t.kind === "imports") imports++;
  const calls = list.length - imports;
  for (const t of list) {
    if (calls && t.kind === "imports") continue;
    const [a, b] = brain.dir.has(t.m.id + "\n" + t.o.id) ? [t.m, t.o] : [t.o, t.m];
    const key = a.name + " → " + b.name;
    pairs.set(key, (pairs.get(key) || 0) + 1);
  }
  const top = [...pairs].sort((x, y) => y[1] - x[1]).slice(0, 2).map(([k]) => k);
  return { calls, imports, top };
}

/** Each language family's comment marks, string forms, keywords and constants, keyed by the indexer's language ids. */
const BRAIN_LANGS = (() => {
  const cish = { line: "//", block: true, quotes: "\"'" };
  const fam = (base, keys, consts, ids) => ids.split(" ").map((id) => [id, { ...base, keys: new Set(keys.split(" ")), consts: new Set(consts.split(" ")) }]);
  return new Map([
    ...fam({ line: "#", triple: true, quotes: "\"'", decorators: true }, "and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield match case type", "True False None self cls", "python"),
    ...fam({ ...cish, quotes: "\"'`", decorators: true }, "abstract as async await break case catch class const continue debugger declare default delete do else enum export extends finally for from function get if implements import in instanceof interface keyof let namespace new of private protected public readonly return satisfies set static super switch this throw try type typeof var void while with yield", "true false null undefined NaN Infinity", "typescript tsx javascript"),
    ...fam({ ...cish, quotes: "\"'`" }, "break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var", "true false nil iota", "go"),
    ...fam({ ...cish, quotes: "\"" }, "as async await break const continue crate dyn else enum extern fn for if impl in let loop match mod move mut pub ref return static struct super trait type unsafe use where while", "true false self Self None Some Ok Err", "rust"),
    ...fam({ ...cish, decorators: true }, "abstract break case catch class const continue default do else enum extends final finally for if implements import instanceof interface native new package private protected public record return static super switch synchronized throw throws try var void volatile while yield fun val object when is in override companion data sealed open internal lateinit init suspend using namespace struct readonly async await get set partial virtual def trait implicit lazy match", "true false null this", "java kotlin c_sharp scala"),
    ...fam({ ...cish, preproc: true }, "auto break case char class const constexpr continue default delete do double else enum explicit extern float for friend goto if inline int long mutable namespace new noexcept operator private protected public register return short signed sizeof static static_cast struct switch template throw try typedef typename union unsigned using virtual void volatile while bool", "true false NULL nullptr this", "c cpp"),
    ...fam({ ...cish, decorators: true }, "as associatedtype break case catch class continue default defer do else enum extension fallthrough fileprivate final for func guard if import in init inout internal is let mutating open operator override private protocol public repeat rethrows return static struct subscript super switch throw throws try typealias var where while async await late required dynamic library part show hide abstract covariant factory external mixin with", "true false nil self Self null this", "swift dart"),
    ...fam({ ...cish, hash: true }, "abstract and array as break case catch class clone const continue declare default do echo else elseif empty extends final finally fn for foreach function global goto if implements include instanceof insteadof interface isset list match namespace new or print private protected public readonly require return static switch throw trait try unset use var while xor yield", "true false null TRUE FALSE NULL", "php"),
    ...fam({ line: "#", quotes: "\"'" }, "alias and begin break case class def defined do else elsif end ensure for if in module next not or redo rescue retry return then undef unless until when while yield require require_relative attr_accessor attr_reader private protected public raise", "true false nil self", "ruby"),
    ...fam({ line: "#", quotes: "\"'" }, "case do done elif else esac export fi for function if in local readonly return select then until while echo source", "true false", "bash"),
    ...fam({ line: "--", quotes: "\"'" }, "and break do else elseif end for function goto if in local not or repeat return then until while", "true false nil self", "lua"),
    ...fam({ line: "#", quotes: "\"'" }, "after alias and case catch cond def defmacro defmodule defp defprotocol defimpl defstruct do else end fn for if import in not or quote raise receive require rescue try unless unquote use when with", "true false nil", "elixir"),
    ...fam({ line: "#", quotes: "\"" }, "abstract baremodule begin break catch const continue do else elseif end export finally for function global if import let local macro module mutable quote return struct try using where while", "true false nothing missing", "julia"),
    ...fam({ line: "#", quotes: "\"'" }, "break else for function if in next repeat return while library require", "TRUE FALSE NULL NA Inf NaN", "r"),
    ...fam({ ...cish }, "abstract anonymous as assembly break catch constant constructor continue contract delete do else emit enum event external fallback for function if import indexed interface internal is library mapping memory modifier new override payable pragma private public pure receive return returns storage struct this throw try type using view virtual while", "true false", "solidity"),
    ...fam({ line: "--", block: true, quotes: "'\"", caseless: true }, "add all alter and as asc begin between by case check column commit constraint create cross database default delete desc distinct drop else end exists foreign from full group having if in index inner insert into is join key left like limit not on or order outer primary references returning right rollback select set table then transaction union unique update using values view when where with", "true false null", "sql"),
  ]);
})();
const BRAIN_DECLARES = new Set("def class function func fn fun struct trait interface enum impl module defmodule defp contract".split(" "));

/** Splits source into lines of [class, text] tokens for the file's language: comments, strings, numbers, keywords, constants, types, decorators and names declared or called. */
function brainTokens(text, language) {
  const L = BRAIN_LANGS.get(language) || BRAIN_LANGS.get("javascript");
  const parts = [];
  if (L.triple) parts.push(`(?<s>[rbfuRBFU]{0,2}(?:"""[\\s\\S]*?(?:"""|$(?![\\s\\S]))|'''[\\s\\S]*?(?:'''|$(?![\\s\\S]))))`);
  const line = L.line && L.line.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  const comments = [L.block && "\\/\\*[\\s\\S]*?(?:\\*\\/|$(?![\\s\\S]))", line && `${line}.*`, L.hash && "#.*", L.preproc && "^[ \\t]*#\\w+"].filter(Boolean);
  parts.push(`(?<c>${comments.join("|")})`);
  const quotes = [...L.quotes].map((q) => (q === "`" ? "`(?:[^`\\\\]|\\\\[\\s\\S])*`?" : `${q}(?:[^${q}\\\\\\n]|\\\\.)*${q}?`));
  parts.push(`(?<q>${L.triple ? "(?:[rbfuRBFU]{1,2}(?=[\"']))?" : ""}(?:${quotes.join("|")}))`);
  if (L.decorators) parts.push("(?<d>@[\\w.]+)");
  parts.push("(?<n>\\b(?:0[xob][\\da-fA-F_]+|\\d[\\d_]*(?:\\.\\d[\\d_]*)?(?:[eE][+-]?\\d+)?)[a-zA-Z]*\\b)", "(?<w>[A-Za-z_$][\\w$]*[!?]?)");
  const re = new RegExp(parts.join("|"), "gm");
  const lines = [[]];
  const push = (kind, chunk) => chunk.split("\n").forEach((piece, i) => (i && lines.push([]), piece && lines.at(-1).push([kind, piece])));
  let last = 0;
  let declaring = false;
  for (const m of text.matchAll(re)) {
    const gap = text.slice(last, m.index);
    push("", gap);
    if (/\S/.test(gap)) declaring = false;
    const { w, c, s, q, d, n } = m.groups;
    let kind = c ? "c" : s || q ? "s" : d ? "d" : n ? "n" : "";
    if (w) {
      const key = L.caseless ? w.toLowerCase() : w;
      const called = /^\s*\(/.test(text.slice(m.index + w.length, m.index + w.length + 40));
      kind = L.keys.has(key) ? "k" : L.consts.has(key) ? "n" : declaring ? "fd" : called && (language === "go" || !/^[A-Z][a-z0-9]/.test(w)) ? "f" : /^[A-Z][a-z0-9]/.test(w) && !L.caseless ? "t" : "";
      declaring = BRAIN_DECLARES.has(key);
    } else declaring = false;
    push(kind, m[0]);
    last = m.index + m[0].length;
  }
  if (last < text.length) push("", text.slice(last));
  return lines;
}

/** The picked node's own source, with the lines where it calls out marked; a marked line lights what it calls. */
function brainSource(n) {
  const e = ent(n.id);
  const v = S.versions.find((x) => x.source_id === n.path);
  const text = v && S.texts[v.id];
  const none = (why) => ({ wrap: sub(why), mark: () => {} });
  if (!text?.trim()) return none(v && n.file && (e.properties.lines ?? 0) <= 1 ? "This file is empty." : "No stored source for this file.");
  const all = text.split("\n");
  const from = n.file ? 1 : e.properties.line;
  const to = n.file ? all.length : e.properties.end_line || from;
  const out = brain.calls.get(n) || new Map();
  const lit = brainTokens(all.slice(from - 1, to).join("\n"), ent(n.file ? n.id : fileOf(n.id))?.properties?.language);
  const box = div("bc");
  const line = (_, i) => {
    const at = from + i;
    const hits = out.get(at);
    const code = (lit[i] || []).map(([kind, piece]) => (kind ? h("span", { class: "t" + kind }, piece) : piece));
    const el = div("bc-line" + (hits ? " call" : ""), h("i", {}, at), h("span", {}, code.length ? code : " "));
    el.dataset.line = at;
    if (hits) {
      const [first] = hits;
      el.title = "Calls " + [...hits].map((x) => x.name).join(", ");
      el.onmouseenter = () => ((brain.hover = first.g === brain.level ? first : first.g), brainDraw());
      el.onmouseleave = () => ((brain.hover = null), brainDraw());
      el.onclick = () => brainPick(first);
    }
    return el;
  };
  const show = (last) => box.replaceChildren(...all.slice(from - 1, last).map(line));
  let cap = Math.min(to, from + 59);
  show(cap);
  const wrap = div("", box);
  const more = moreRow(to - cap, () => open());
  const open = () => ((cap = to), show(to), more.remove());
  if (cap < to) wrap.append(more);
  const mark = (m) => {
    const lines = m ? [...out].filter(([, set]) => set.has(m)).map(([at]) => at) : [];
    if (lines.some((at) => at > cap)) open();
    let first = null;
    for (const el of box.children) {
      const on = lines.includes(Number(el.dataset.line));
      el.classList.toggle("on", on);
      if (on && !first) first = el;
    }
    if (first) box.scrollTop = first.offsetTop - box.offsetTop - box.clientHeight / 3;
  };
  return { wrap, mark };
}

/** The panel beside the map: search, the topics, and the dot picked. */
function brainPanel() {
  V.replaceChildren();
  const n = brain.picked;
  const search = h("input", {
    class: "filter",
    placeholder: "Find a file, function, or class",
    "aria-label": "Search the graph",
    value: codeFilter,
    oninput: () => {
      codeFilter = search.value;
      brainFind();
      hits.textContent = codeFilter.trim() ? plural(brain.found.size, "match", "matches") : "";
      brainDraw();
    },
    onkeydown: (e) => {
      if (e.key === "Enter" && brain.found.size) brainPick([...brain.found].sort((a, b) => b.deg - a.deg)[0]);
      if (e.key === "Escape") {
        search.value = codeFilter = "";
        brain.found = new Set();
        hits.textContent = "";
        brainDraw();
      }
    },
  });
  const hits = sub(brain.found.size ? plural(brain.found.size, "match", "matches") : "");
  const source = n ? brainSource(n) : null;
  const row = (m) => {
    const el = B([h("b", {}, ent(m.id).name), sub(brainVerb(n, m), " · ", placeOf(ent(m.id)), m.g !== brain.level ? ` · in ${m.g.name}` : "")], () => brainPick(m), "entity xp-row");
    el.onmouseenter = () => ((brain.hover = m.g === brain.level ? m : m.g), source.mark(m), brainDraw());
    el.onmouseleave = () => ((brain.hover = null), source.mark(null), brainDraw());
    return el;
  };
  const topic = (g, ...about) => {
    const el = B([h("b", {}, g.name), sub(...about)], () => brainGo(g), "entity xp-row");
    el.onmouseenter = () => ((brain.hover = g), brainDraw());
    el.onmouseleave = () => ((brain.hover = null), brainDraw());
    return el;
  };
  const listOf = (items, make, cap = 8) => {
    const list = div("", ...items.slice(0, cap).map(make));
    if (items.length > cap) list.append(moreRow(items.length - cap, () => list.replaceChildren(...items.map(make))));
    return list;
  };
  const picked = n
    ? (() => {
        const e = ent(n.id);
        const ties = [...brain.near.get(n)].sort((a, b) => (b.g === n.g) - (a.g === n.g) || b.deg - a.deg);
        return div(
          "brain-picked",
          h("h2", {}, e.name),
          p(sub(placeOf(e), " · ", A("Open details", url("entity", n.id)), " · ", B("Clear", () => brainPick(null), "linkish"))),
          div("kindred", bar("Code", sub(n.file ? plural(e.properties.lines, "line") : `lines ${e.properties.line}–${e.properties.end_line}`)), source.wrap),
          ties.length ? div("kindred", bar("Linked to", sub(ties.length)), listOf(ties, row)) : "",
        );
      })()
    : "";
  const level = brain.level;
  const kept = (g) => `${Math.round(brainCohesion(g) * 100)}% kept inside`;
  const coupled = (r) => {
    const c = brainCoupling(r.list);
    return [plural(c.calls, "call"), c.imports ? `, ${plural(c.imports, "import")}` : "", c.top.length ? " · " + c.top.join(", ") : ""];
  };
  const holds = level
    ? div(
        "kindred",
        bar("Holds together", sub(kept(level))),
        div("brain-meter", h("i", { style: `width:${brainCohesion(level) * 100}%` })),
        p(sub(`${plural(level.inside, "call")} and imports stay inside, ${plural(level.outside, "link")} cross to other topics.`)),
      )
    : "";
  const topics = level
    ? div("kindred", bar("Coupled with", sub(brainInner(level).rim.length)), listOf(brainInner(level).rim, (r) => topic(r.g, ...coupled(r)), 10))
    : div("kindred", bar("Topics", sub(brain.groups.length)), listOf(brain.groups, (g) => topic(g, plural(g.members.length, "member"), " · ", kept(g)), 16));
  V.append(
    title(level ? level.name : "Code graph"),
    level
      ? p(sub(B("All topics", () => brainGo(null), "linkish"), " / ", level.name), " ", plural(level.members.length, "member"), ", mostly in ", level.file, ".")
      : p(plural(brain.nodes.filter((x) => x.file).length, "file"), " and ", plural(brain.nodes.filter((x) => !x.file).length, "declaration"), ", in ", plural(brain.groups.length, "topic"), " found from what calls what."),
    div("finder", search),
    hits,
    picked || holds || p(sub(level ? "Click a dot to see what it links to, double-click to open it. Scroll out or press Esc to go back." : "Click a topic, or scroll into it, to go in.")),
    picked && holds,
    topics,
  );
}

/** Leaves the map when another view takes the atlas. */
window.addEventListener("hashchange", () => {
  if (/^#\/code(\/[^/]*)?$/.test(location.hash)) return;
  document.body.classList.remove("brain-on");
  if (brain.canvas) brain.canvas.hidden = true;
});
