/* The whole code map of a small index as blocks: each file lists the declarations that reach into or are reached from other files, and each call is a line from the calling row to the called row. */
const BLOCK = { w: 196, gapX: 66, row: 21, head: 31, foot: 7, gapY: 22, chars: 25 };
/** One colour per file, so a line can be traced to the file it calls into. Brand orange stays for what needs a person. */
const FILE_INK = ["#2f6bdb", "#0f8b74", "#c2417a", "#b7791f", "#8b3d86", "#1b8db3", "#5e8c31", "#8c5a3c"];
/** Kinds of link a block row is joined by: a call, a construction, or one class building on another. */
const JOINING = new Set(["CALLS", "CONSTRUCTS", "EXTENDS", "IMPLEMENTS"]);
/** Above this many rows the blocks stop being readable on one screen, and the file map is drawn instead. */
const BLOCK_ROWS = 64;

/** Links between declarations in different files, one per pair, with the files each side lives in. */
function crossCalls() {
  const found = new Map();
  for (const r of S.code) {
    if (!JOINING.has(r.type)) continue;
    const [from, to] = [r.from_entity, r.to_entity];
    const [ff, ft] = [fileOf(from), fileOf(to)];
    if (!ff || !ft || ff === ft || !S.ents[from] || !S.ents[to] || !S.ents[ff] || !S.ents[ft]) continue;
    const key = from + "\n" + to;
    if (!found.has(key)) found.set(key, { from, to, ff, ft, n: 0, facts: [], kind: r.type });
    found.get(key).n++;
    found.get(key).facts.push(r);
  }
  return [...found.values()];
}

/** Each file that calls across files gets its colour, the same in the graph and in the panel. */
let inkCache = null;
function fileInks() {
  if (inkCache?.code === S.code) return inkCache.inks;
  const files = [...new Set(crossCalls().flatMap((c) => [c.ff, c.ft]))].sort();
  const inks = new Map(files.map((f, i) => [f, FILE_INK[i % FILE_INK.length]]));
  inkCache = { code: S.code, inks };
  return inks;
}
/** The colour of a declaration's file, or of a file itself. */
const codeInk = (id) => {
  const inks = fileInks();
  return inks.get(id) || inks.get(fileOf(id));
};

/** Whether the index is small enough to draw as blocks. */
function blocksFit() {
  const calls = crossCalls();
  const rows = new Set(calls.flatMap((c) => [c.from, c.to]));
  return calls.length > 0 && rows.size <= BLOCK_ROWS;
}

/** Each file's column: how many files lie on the longest chain of calls leading to it, squeezed into what fits. */
function blockColumns(files, calls, most) {
  const into = new Map(files.map((f) => [f, new Set()]));
  for (const c of calls) into.get(c.ft)?.add(c.ff);
  const depth = new Map();
  const walk = (f, seen) => {
    if (depth.has(f)) return depth.get(f);
    if (seen.has(f)) return 0;
    seen.add(f);
    const d = Math.max(-1, ...[...into.get(f)].map((g) => walk(g, seen))) + 1;
    seen.delete(f);
    depth.set(f, d);
    return d;
  };
  for (const f of files) walk(f, new Set());
  const deepest = Math.max(...depth.values());
  const squeeze = deepest + 1 > most ? (most - 1) / deepest : 1;
  return new Map(files.map((f) => [f, Math.round(depth.get(f) * squeeze)]));
}

function paintBlocks() {
  const calls = crossCalls();
  const rowsOf = new Map();
  for (const c of calls)
    for (const [id, f] of [
      [c.from, c.ff],
      [c.to, c.ft],
    ]) {
      if (!rowsOf.has(f)) rowsOf.set(f, new Set());
      rowsOf.get(f).add(id);
    }
  const files = [...rowsOf.keys()];
  const { width, height } = canvas.getBoundingClientRect();
  const most = columnsIn(width);
  const heightOf = (f) => BLOCK.head + rowsOf.get(f).size * BLOCK.row + BLOCK.foot;
  // As many columns as the call chain needs, but no more than lets the names be read at full size:
  // of the column counts that fit, the one that gives the largest zoom wins (a tie keeps more columns).
  let column = null;
  let best = 0;
  for (let n = Math.max(2, Math.min(most, 4)); n >= 2; n--) {
    const at = blockColumns(files, calls, n);
    const used = Math.max(...at.values()) + 1;
    const tall = [];
    for (const f of files) tall[at.get(f)] = (tall[at.get(f)] || -BLOCK.gapY) + heightOf(f) + BLOCK.gapY;
    const w = used * BLOCK.w + (used - 1) * BLOCK.gapX + 28;
    const h = Math.max(...tall.filter(Boolean)) + BLOCK.row + BLOCK.head * 2 + 28;
    const k = Math.min(width / w, (height || 1e9) / h, 1.25);
    if (k > best + 0.04) {
      best = k;
      column = at;
    }
  }
  const lineOf = (id) => S.ents[id]?.properties?.line ?? 1e9;
  const declared = new Map();
  for (const e of Object.values(S.ents)) {
    const f = e.properties?.line && fileOf(e.id);
    if (f) declared.set(f, (declared.get(f) || 0) + 1);
  }

  // Blocks in each column, ordered so a file sits near the files that call it.
  const cols = [];
  for (const f of files) (cols[column.get(f)] ||= []).push(f);
  const spot = new Map();
  const blocks = new Map();
  cols.forEach((list, c) => {
    if (!list) return;
    const pull = (f) => {
      const ys = calls.filter((k) => k.ft === f && spot.has(k.from)).map((k) => spot.get(k.from).y);
      return ys.length ? ys.reduce((a, b) => a + b, 0) / ys.length : 0;
    };
    list.sort((a, b) => pull(a) - pull(b) || heightOf(b) - heightOf(a));
    const total = list.reduce((sum, f) => sum + heightOf(f), 0) + BLOCK.gapY * (list.length - 1);
    let y = -total / 2;
    const x = c * (BLOCK.w + BLOCK.gapX);
    for (const f of list) {
      const rows = [...rowsOf.get(f)].sort((a, b) => lineOf(a) - lineOf(b) || a.localeCompare(b));
      blocks.set(f, { x, y, h: heightOf(f), rows, c });
      rows.forEach((id, i) => spot.set(id, { x: x + BLOCK.w / 2, y: y + BLOCK.head + i * BLOCK.row + BLOCK.row / 2, f }));
      y += heightOf(f) + BLOCK.gapY;
    }
  });

  const inkOf = fileInks();

  // Lines: forward calls turn in the gap before the called column, each called row on its own lane so lines into one row share a run.
  const lanes = new Map();
  const laneOf = (gap, to) => {
    if (!lanes.has(gap)) lanes.set(gap, []);
    const list = lanes.get(gap);
    if (!list.includes(to)) list.push(to);
    return list;
  };
  for (const k of calls) {
    const [p, q] = [spot.get(k.from), spot.get(k.to)];
    const [cp, cq] = [blocks.get(k.ff).c, blocks.get(k.ft).c];
    if (cq > cp) laneOf("g" + cq, k.to);
    else if (cq === cp) laneOf("s" + cq, k.to);
  }
  for (const list of lanes.values()) list.sort((a, b) => spot.get(a).y - spot.get(b).y);
  const lines = calls.map((k) => {
    const [p, q] = [spot.get(k.from), spot.get(k.to)];
    const [bp, bq] = [blocks.get(k.ff), blocks.get(k.ft)];
    const [start, end] = [bp.x + BLOCK.w + 3, bq.x - 3];
    let d;
    let cls = "call";
    if (bq.c > bp.c) {
      const list = lanes.get("g" + bq.c);
      const room = BLOCK.gapX - 30;
      const step = Math.min(7, room / Math.max(1, list.length - 1));
      const mid = end - 14 - (list.length - 1 - list.indexOf(k.to)) * step;
      d = elbow(start, p.y, end, q.y, Math.round(mid));
    } else if (bq.c === bp.c) {
      const list = lanes.get("s" + bq.c);
      const out = start + 12 + list.indexOf(k.to) * 5;
      d = elbow(start, p.y, start, q.y, out);
      cls += " loop";
    } else {
      const back = bq.x + BLOCK.w + 3;
      d = `M${bp.x - 3} ${p.y}C${bp.x - 60} ${p.y} ${back + 60} ${q.y} ${back} ${q.y}`;
      cls += " back";
    }
    if (k.kind === "EXTENDS" || k.kind === "IMPLEMENTS") cls += " kin";
    const el = svg("path", { class: cls + " tinted", d, style: `--c:${inkOf.get(k.ft)}` });
    return { el, from: k.from, to: k.to, n: k.n, facts: k.facts, open: true };
  });

  // Ports: where a row's lines leave (right) and arrive (left), on the block's edges.
  const leaves = new Set(calls.filter((k) => blocks.get(k.ft).c >= blocks.get(k.ff).c).map((k) => k.from));
  const arrives = new Set(calls.filter((k) => blocks.get(k.ft).c > blocks.get(k.ff).c).map((k) => k.to));
  const loopsIn = new Set(calls.filter((k) => blocks.get(k.ft).c === blocks.get(k.ff).c).map((k) => k.to));
  const backOut = new Set(calls.filter((k) => blocks.get(k.ft).c < blocks.get(k.ff).c).map((k) => k.from));
  const backIn = new Set(calls.filter((k) => blocks.get(k.ft).c < blocks.get(k.ff).c).map((k) => k.to));

  const under = [];
  for (const [f, b] of blocks) {
    const path = ent(f).name;
    const last = path.split("/").at(-1);
    const name = last === "__init__.py" || last.startsWith("index.") ? baseName(path) : last;
    const others = (declared.get(f) || 0) - b.rows.length;
    const frame = svg("rect", { class: "block", x: b.x, y: b.y, width: BLOCK.w, height: b.h, rx: 4 });
    const head = svg("text", { class: "block-name", x: b.x + 12, y: b.y + 20, style: `--c:${inkOf.get(f)}` }, clip(name, BLOCK.chars - 6));
    head.append(svg("title", {}, path));
    const rest = svg("text", { class: "block-more", x: b.x + BLOCK.w - 12, y: b.y + 20, "text-anchor": "end" }, others > 0 ? `+${others}` : "");
    const rule = svg("line", { class: "block-rule", x1: b.x, x2: b.x + BLOCK.w, y1: b.y + BLOCK.head - 6, y2: b.y + BLOCK.head - 6 });
    head.onclick = () => {
      if (panned < 4) jump(url("entity", f));
    };
    under.push(frame, rule, head, rest);
  }
  const dots = [...spot].map(([id, { y, f }]) => {
    const b = blocks.get(f);
    const e = ent(id);
    const s = 6;
    const parts = [
      svg("rect", { class: "hit", x: 0, y: -BLOCK.row / 2, width: BLOCK.w, height: BLOCK.row }),
      label(12, 4, clip(e.name, BLOCK.chars)),
      svg("text", { class: "where", x: BLOCK.w - 12, y: 4, "text-anchor": "end" }, e.properties?.line ? ":" + e.properties.line : ""),
    ];
    if (arrives.has(id)) parts.push(svg("rect", { class: "port in", x: -s / 2, y: -s / 2, width: s, height: s }));
    if (loopsIn.has(id) || backIn.has(id))
      parts.push(svg("rect", { class: "port in", x: BLOCK.w - s / 2, y: -s / 2, width: s, height: s }));
    if (leaves.has(id)) parts.push(svg("rect", { class: "port out", x: BLOCK.w - s / 2, y: -s / 2, width: s, height: s }));
    if (backOut.has(id)) parts.push(svg("rect", { class: "port out", x: -s / 2, y: -s / 2, width: s, height: s }));
    const el = codeNode(id, "box line-row", ...parts);
    el.style.setProperty("--c", inkOf.get(f));
    el.setAttribute("transform", `translate(${b.x} ${y})`);
    return { el, id };
  });
  const end = (id) => (spot.has(id) ? id : null);
  codeView = { whole: true, blocks: true, most, spot, lines, dots, end, folder: "", rest: 0 };
  showCode(`${plural(files.length, "file")} · ${plural(calls.length, "call")} across files`, under, []);
}
