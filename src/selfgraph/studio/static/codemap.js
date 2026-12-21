const CALLING = new Set(["CALLS", "CONSTRUCTS"]);
const USING = new Set([...CALLING, "IMPORTS", "EXTENDS", "IMPLEMENTS", "REEXPORTS"]);
const FOLDERS = 10;
const FEW = 12;
const BOX = { w: 204, h: 26, gapX: 56, gapY: 4, chars: 24 };
const FRAME = { top: 24, pad: 8, gap: 14 };
/** Space between the drawing and the canvas edge, so the first column lines up with the logo. */
const RAIL = 36;
const COLUMN = 6;
const WAYS = 3;
const PARTS = 2;
let shownFiles = FEW;
let codeView = null;
let openColumns = new Set();
let pinned = [];

const known = (id) => S.ents[id] || id.startsWith("dir:");
const fileOf = (id) => {
  const path = S.ents[id]?.properties?.path;
  return path ? "file:" + path : null;
};
const baseName = (path) => path.split("/").slice(-2).join("/");

/** The folders of an index, split from the top down while few enough to read, each with the files it stands for. */
function foldersOf(files) {
  const under = (path, held) => {
    const parts = new Map();
    for (const f of held) {
      const rest = f.slice(path ? path.length + 1 : 0).split("/");
      const key = rest.length > 1 ? (path ? path + "/" : "") + rest[0] : path;
      parts.set(key, [...(parts.get(key) || []), f]);
    }
    return [...parts].map(([name, files]) => ({ name, files, whole: name === path }));
  };
  let found = [{ name: "", files, whole: false }];
  for (;;) {
    const next = [...found].sort((a, b) => b.files.length - a.files.length).find((g) => !g.whole);
    if (!next) return found;
    const parts = under(next.name, next.files).sort((a, b) => b.files.length - a.files.length);
    const rest = found.filter((g) => g !== next);
    if (rest.length + parts.length <= FOLDERS) found = [...rest, ...parts];
    else if (rest.length) next.whole = true;
    else {
      const small = parts.slice(FOLDERS - 1).flatMap((g) => g.files);
      found = [...parts.slice(0, FOLDERS - 1), { name: "Other folders", files: small, whole: true }];
    }
  }
}

/** Relations as arrows between nodes, with `end` naming the node each side belongs to and repeats counted once. */
function arrows(types, end = (id) => id) {
  const found = new Map();
  for (const r of S.code) {
    if (!types.has(r.type)) continue;
    const [from, to] = [end(r.from_entity), end(r.to_entity)];
    if (!from || !to || from === to || !known(from) || !known(to)) continue;
    const key = from + "\n" + to;
    if (!found.has(key)) found.set(key, { from, to, n: 0, facts: [] });
    found.get(key).n++;
    found.get(key).facts.push(r);
  }
  return [...found.values()];
}

/** Files whose declarations are mostly one to three letters long, which is bundled code no one reads by name. */
function minified() {
  const names = new Map();
  for (const e of Object.values(S.ents)) {
    const file = e.properties?.line && fileOf(e.id);
    if (file) names.set(file, [...(names.get(file) || []), e.name.split(".").at(-1)]);
  }
  return new Set(
    [...names]
      .filter(([, all]) => all.length > 20 && all.filter((n) => n.length < 4).length * 2 > all.length)
      .map((x) => x[0]),
  );
}

const codeFiles = () =>
  Object.values(S.ents)
    .filter((e) => isFile(e) && isCode(e.id))
    .map((e) => e.name);
const wholeCodeFiles = (folder) => foldersOf(codeFiles()).find((g) => (g.name || "/") === folder)?.files || [];

/** What one screen of the map holds: the folders of a large index, or the most linked files of a folder or a small one. */
function wholeCode(folder) {
  const files = codeFiles();
  const folders = foldersOf(files);
  if (!folder && files.length > FLAT && folders.length > 1) {
    const home = new Map(folders.flatMap((g) => g.files.map((f) => ["file:" + f, "dir:" + g.name])));
    const end = (id) => home.get(S.ents[id] && isFile(ent(id)) ? id : fileOf(id));
    const size = new Map(folders.map((g) => ["dir:" + g.name, g.files.length]));
    return { nodes: [...size.keys()], links: arrows(USING, end), total: size.size, size, end };
  }
  const own = new Set((folder ? wholeCodeFiles(folder) : files).map((f) => "file:" + f));
  const end = (id) => (S.ents[id] && isFile(ent(id)) ? id : fileOf(id));
  const all = arrows(USING, end).filter((a) => own.has(a.from) && own.has(a.to));
  const degree = new Map([...own].map((id) => [id, 0]));
  for (const a of all) for (const id of [a.from, a.to]) degree.set(id, degree.get(id) + 1);
  const ids = [...own].sort((a, b) => degree.get(b) - degree.get(a) || a.localeCompare(b));
  const kept = new Set(own.size <= FLAT ? ids : ids.slice(0, shownFiles));
  const links = all.filter((a) => kept.has(a.from) && kept.has(a.to));
  return { nodes: [...kept], links, total: own.size, end };
}

/** An item's own parts: one column beside what it joins outside, or split by call order when nothing outside is linked. */
function inOrder(own, links, joined) {
  if (joined) return [own, []];
  const inside = links.filter((a) => own.includes(a.from) && own.includes(a.to));
  const level = new Map(own.map((id) => [id, 0]));
  for (let round = 1; round < PARTS; round++)
    for (const a of inside) if (level.get(a.from) === round - 1 && level.get(a.to) < round) level.set(a.to, round);
  return Array.from({ length: PARTS }, (_, n) => own.filter((id) => level.get(id) === n));
}

/** What to set left and right of an item: who reaches it, itself with its parts, and what it reaches. */
function around(e) {
  const uniq = (ids) => [...new Set(ids)].filter((id) => S.ents[id]);
  const all = arrows(CALLING);
  if (e.type === "Commit")
    return {
      columns: [[e.id], uniq(codeFrom(e.id, "CHANGES").map((r) => r.to_entity))],
      links: arrows(new Set(["CHANGES"])),
      names: ["Commit", "Changed"],
    };
  if (e.type === "Endpoint") {
    const asks = arrows(new Set(["REQUESTS"])).filter((a) => a.to === e.id);
    const serves = arrows(new Set(["EXPOSES"])).filter((a) => a.to === e.id);
    const links = [...asks, ...serves.map((a) => ({ ...a, from: e.id, to: a.from }))];
    const ends = (of) => uniq(of.map((a) => a.from));
    return { columns: [ends(asks), [e.id], ends(serves)], links, names: ["Requests it", "Endpoint", "Handles it"] };
  }
  if (isFile(e)) {
    const own = new Set(
      Object.values(S.ents)
        .filter((x) => x.properties?.line && fileOf(x.id) === e.id)
        .map((x) => x.id),
    );
    own.add(e.id);
    const end = (id) => (own.has(id) ? id : fileOf(id));
    const links = arrows(USING, end).filter((a) => own.has(a.from) || own.has(a.to));
    const before = uniq(links.filter((a) => !own.has(a.from)).map((a) => a.from));
    const after = uniq(links.filter((a) => !own.has(a.to)).map((a) => a.to)).filter((id) => !before.includes(id));
    const parts = uniq(links.flatMap((a) => [a.from, a.to]).filter((id) => own.has(id)));
    return {
      columns: [before, ...inOrder([...new Set([e.id, ...parts])], links, before.length + after.length), after],
      links,
      names: ["Files that use it", "In this file", "Then", "Files it uses"],
    };
  }
  const members = codeFrom(e.id, "CONTAINS").map((r) => r.to_entity);
  const own = new Set([e.id, ...members]);
  const direct = uniq(all.filter((a) => own.has(a.to) && !own.has(a.from)).map((a) => a.from));
  const seen = new Set([...own, ...direct]);
  const after = uniq(all.filter((a) => own.has(a.from) && !seen.has(a.to)).map((a) => a.to));
  const parts = inOrder(uniq([...own]), all, direct.length + after.length);
  return {
    columns: [direct, ...parts, after],
    links: all,
    names: ["Calls it", e.type, "Then", "It calls"],
  };
}

/** The shortest ways from one node to another along the arrows, at most one past `WAYS`, none when nothing leads there. */
function routes(from, to, links) {
  const next = new Map();
  for (const a of links) next.set(a.from, [...(next.get(a.from) || []), a]);
  const far = new Map([[from, 0]]);
  const into = new Map();
  for (const id of far.keys()) {
    if (far.has(to) && far.get(id) >= far.get(to)) break;
    for (const a of next.get(id) || []) {
      if (!far.has(a.to)) far.set(a.to, far.get(id) + 1);
      if (far.get(a.to) === far.get(id) + 1) into.set(a.to, [...(into.get(a.to) || []), a]);
    }
  }
  const found = [];
  const back = (id, way) => {
    if (found.length > WAYS) return;
    if (id === from) found.push(way);
    else for (const a of into.get(id) || []) back(a.from, [a, ...way]);
  };
  if (far.has(to) && from !== to) back(to, []);
  return found;
}

/** Stacks the steps of one or more ways top to bottom, the first way in the middle column. */
function stack(ways) {
  const tall = FRAME.top + BOX.h + FRAME.pad;
  const spot = new Map();
  const frames = [];
  const steps = ways[0].length;
  for (let step = 0; step <= steps; step++) {
    const ids = [...new Set(ways.map((way) => (step < steps ? way[step].from : way[step - 1].to)))];
    ids.forEach((id, i) => {
      const x = Math.ceil(i / 2) * (i % 2 ? 1 : -1) * (BOX.w + BOX.gapX / 2);
      const y = step * (tall + 30);
      spot.set(id, { x, y });
      if (fileOf(id) && !isFile(ent(id))) frames.push({ file: fileOf(id), x, y: y - BOX.h / 2 - FRAME.top, h: tall });
    });
  }
  return { spot, frames, heads: [], more: [], links: [...new Set(ways.flat())] };
}

/** Lines the columns up left to right, each node under its file and near the ones it joins, and cuts a long column to a row that opens it. */
function lineUp({ columns: given, links, names: titles }, focus) {
  const used = given.map((_, i) => i).filter((i) => given[i].length);
  const [columns, names] = [used.map((i) => given[i]), used.map((i) => titles[i])];
  const weight = new Map();
  for (const a of links) for (const id of [a.from, a.to]) weight.set(id, (weight.get(id) || 0) + a.n);
  const centre = columns.findIndex((ids) => ids.includes(focus));
  const home = isFile(ent(focus)) ? focus : null;
  const spot = new Map();
  const [heads, more, frames] = [[], [], []];
  const order = columns.map((_, i) => i).sort((a, b) => Math.abs(a - centre) - Math.abs(b - centre));
  for (const c of order) {
    const heavy = [...columns[c]].sort(
      (a, b) => (b === focus) - (a === focus) || (weight.get(b) || 0) - (weight.get(a) || 0) || a.localeCompare(b),
    );
    const cap = openColumns.has(c) ? heavy.length : COLUMN;
    const ids = heavy.slice(0, cap);
    const pull = (id) => {
      const ys = links
        .filter((a) => a.from === id || a.to === id)
        .map((a) => spot.get(a.from === id ? a.to : a.from)?.y)
        .filter((y) => y !== undefined);
      return ys.length ? ys.reduce((n, y) => n + y, 0) / ys.length : 0;
    };
    const want = new Map(ids.map((id) => [id, c === centre ? 0 : pull(id)]));
    const mean = (of) => of.reduce((n, id) => n + want.get(id), 0) / of.length;
    const groups = new Map();
    for (const id of ids.sort((a, b) => want.get(a) - want.get(b))) {
      const file = fileOf(id);
      const key = isFile(ent(id)) || file === home ? "" : file || "";
      groups.set(key, [...(groups.get(key) || []), id]);
    }
    const x = (c - centre) * (BOX.w + BOX.gapX);
    const rows = [];
    let y = 0;
    for (const [file, members] of [...groups].sort((a, b) => mean(a[1]) - mean(b[1]))) {
      const top = y;
      if (file) y += FRAME.top;
      for (const id of members) {
        rows.push([id, y + BOX.h / 2]);
        y += BOX.h + BOX.gapY;
      }
      y -= BOX.gapY;
      if (file) {
        y += FRAME.pad;
        frames.push({ file, x, y: top, h: y - top, c });
      }
      y += FRAME.gap;
    }
    const tall = y - FRAME.gap;
    const top = mean(ids) - tall / 2;
    for (const [id, at] of rows) spot.set(id, { x, y: top + at });
    for (const f of frames) if (f.c === c) f.y += top;
    heads.push({ x, y: top - 14, text: names[c], n: columns[c].length });
    if (heavy.length > cap) more.push({ c, x, y: top + y + BOX.h / 2, n: heavy.length - cap });
  }
  return { spot, heads, more, frames, links: links.filter((a) => spot.has(a.from) && spot.has(a.to)) };
}

const canvas = $("#map");
let camera = { x: 0, y: 0, k: 1 };
function aim() {
  canvas.querySelector("g")?.setAttribute("transform", `translate(${camera.x} ${camera.y}) scale(${camera.k})`);
}

/** Fits the drawing in the space, but never so small that its names stop being readable. */
function fitCode(smooth = false) {
  const from = smooth === true ? { ...camera } : null;
  const { width, height } = canvas.getBoundingClientRect();
  if (!codeView || !width) return;
  const spots = [...codeView.spot.values()];
  const pad = codeView.blocks
    ? { x: BLOCK.w / 2 + 14, y: BLOCK.row / 2 + BLOCK.head + 14 }
    : codeView.whole
    ? { x: CELL.w / 2 + RAIL, y: CELL.h / 2 + 30 }
    : { x: Math.max(BOX.w / 2 + FRAME.pad + 14, CELL.w / 2 + RAIL), y: BOX.h / 2 + 46 };
  const [xs, ys] = [spots.map((p) => p.x), spots.map((p) => p.y)];
  const box = {
    l: Math.min(...xs) - pad.x,
    r: Math.max(...xs) + pad.x + (codeView.whole ? LOOP : 0),
    t: Math.min(...ys) - pad.y,
    b: Math.max(...ys) + pad.y,
  };
  const k = Math.min(width / (box.r - box.l), height / (box.b - box.t), 1.25);
  camera = { k: Math.max(k, codeView.blocks ? 0.72 : codeView.whole ? 0.55 : 0.66) };
  const focus = codeView.spot.get(codeView.focus);
  const place = (low, high, room, at) => {
    const [start, end] = [-low * camera.k, room - high * camera.k];
    if (start <= end || !focus) return (start + end) / 2;
    return Math.min(start, Math.max(end, room / 2 - at * camera.k));
  };
  camera.x = place(box.l, box.r, width, focus?.x);
  camera.y = place(box.t, box.b, height, focus?.y);
  if (from) glideCamera(from);
  else aim();
}

/** Lights nodes with their arrows, or the search matches alone when nothing is pointed at. */
function markCode(ids) {
  const searching = !ids.length;
  const lit = new Set((searching ? pinned : ids).filter((id) => codeView?.spot.has(id)));
  const near = new Set(lit);
  const hot = new Set();
  const pair = codeView?.memory && lit.size > 1;
  if (!searching || pair)
    for (const line of codeView?.lines || [])
      if (pair ? lit.has(line.from) && lit.has(line.to) : lit.has(line.from) || lit.has(line.to)) {
        hot.add(line);
        near.add(line.from).add(line.to);
      }
  light(lit, near, hot, searching && pinned.length > 0);
}

function light(lit, near, hot, dim = false) {
  canvas.classList.toggle("lit", dim || near.size > 0);
  for (const line of codeView?.lines || []) {
    line.el.classList.toggle("hot", hot.has(line));
    line.words?.classList.toggle("hot", hot.has(line) && hot.size <= SPOKEN && !codeView.focus);
  }
  for (const { el, id } of codeView?.dots || []) {
    el.classList.toggle("hot", lit.has(id));
    el.classList.toggle("near", near.has(id));
  }
}

/** One function's callers on the file map: its file outlined, the calling files near, only the arrows those calls back. */
function lightCallers(id, from) {
  const end = codeView?.end || ((x) => x);
  const home = end(id);
  if (!codeView || !codeView.spot.has(home)) return markCode([]);
  const near = new Set([home]);
  for (const f of from.map(end)) if (f && codeView.spot.has(f)) near.add(f);
  const hot = new Set((codeView.lines || []).filter((l) => l.to === home && near.has(l.from) && l.from !== home));
  light(new Set([home]), near, hot);
}

/** Keeps search matches lit on the map, a declaration standing for its file there, and returns how many it shows. */
function pinCode(ids) {
  pinned = [...new Set(codeView?.end ? ids.map(codeView.end).filter(Boolean) : ids)];
  markCode([]);
  return pinned.filter((id) => codeView?.spot.has(id)).length;
}

/** A wide invisible stroke over an arrow, so a thin line is easy to point at and opens the lines it stands for. */
function grip(line) {
  const el = svg("path", { class: "grip", d: line.el.getAttribute("d"), tabindex: -1 });
  const tip = svg("title");
  tip.textContent = `${ent(line.from).name} → ${ent(line.to).name}\n${plural(line.n, "link")}. Click for the lines.`;
  el.append(tip);
  el.onmouseenter = () => light(new Set(), new Set([line.from, line.to]), new Set([line]));
  el.onmouseleave = () => markCode([]);
  el.onclick = () => {
    if (panned < 4) showLines(line);
  };
  return el;
}

function codeNode(id, cls, ...parts) {
  const folder = id.startsWith("dir:") && id.slice(4);
  const to = folder === false ? url("entity", id) : url("code", folder || "/");
  const el = svg("g", { class: cls, tabindex: 0, role: "link", "aria-label": ent(id).name });
  const tip = svg("title");
  tip.textContent =
    folder === false
      ? `${ent(id).name}
${placeOf(ent(id))}`
      : folder || "Top folder";
  el.append(tip, ...parts);
  el.onmouseenter = el.onfocus = () => markCode([id]);
  el.onmouseleave = el.onblur = () => markCode([]);
  el.onclick = () => {
    if (panned < 4) jump(to);
  };
  el.onkeydown = (evt) => { if (evt.key === "Enter") jump(to); };
  return el;
}
function paintWhole(folder) {
  if (!folder && blocksFit()) return paintBlocks();
  const { nodes, links, total, size, end } = wholeCode(folder);
  const { width } = canvas.getBoundingClientRect();
  const strong = backbone(links);
  const most = columnsIn(width);
  const spot = layers(nodes, links, strong, most);
  const level = (a) => spot.get(a.from).x === spot.get(a.to).x;
  const joined = new Set([...strong].filter((a) => !level(a)).flatMap((a) => [a.from, a.to]));
  for (const a of strong) if (level(a) && joined.has(a.from) && joined.has(a.to)) strong.delete(a);
  const into = new Map();
  for (const a of links) into.set(a.to, (into.get(a.to) || 0) + 1);
  const lines = links.map((a) => {
    const el = svg("path", {
      class: "call" + (strong.has(a) ? "" : " quiet") + (spot.get(a.to).x < spot.get(a.from).x ? " back" : ""),
      d: curve(spot.get(a.from), spot.get(a.to), CELL.w),
    });
    return { el, ...a, open: strong.has(a) };
  });
  const left = -CELL.w / 2;
  const [hasIn, hasOut] = [new Set(links.map((a) => a.to)), new Set(links.map((a) => a.from))];
  const dots = nodes.map((id) => {
    const { x, y } = spot.get(id);
    const full = id.slice(id.indexOf(":") + 1);
    const last = full.split("/").at(-1) || "Top folder";
    const name = last === "__init__.py" || last.startsWith("index.") ? baseName(full) : last;
    const used = into.get(id) || 0;
    const note = size ? plural(size.get(id), "file") : used ? `Used by ${used}` : "Not used here";
    const el = codeNode(
      id,
      "box",
      svg("rect", { x: left, y: -CELL.h / 2, width: CELL.w, height: CELL.h, rx: 4 }),
      label(left + 12, -3, clip(name, CELL.chars)),
      label(left + 12, 13, note, "where"),
      ...ports(CELL.w, hasIn.has(id), hasOut.has(id)),
    );
    el.setAttribute("transform", `translate(${x} ${y})`);
    return { el, id };
  });
  codeView = { whole: true, most, spot, lines, dots, end, folder, rest: size ? 0 : total - nodes.length };
  const kind = size ? "folder" : "file";
  showCode(codeView.rest ? `${nodes.length} most linked of ${plural(total, kind)}` : plural(total, kind));
}

function paintColumns(layout, id) {
  const { spot, heads, more, frames, links } = layout.ways ? stack(layout.ways) : lineUp(layout, id);
  const half = BOX.w / 2;
  const strong =
    links.length > BUSY && new Set([...backbone(links), ...links.filter((a) => a.from === id || a.to === id)]);
  const lines = links.map((a) => {
    const [p, q] = [spot.get(a.from), spot.get(a.to)];
    const ahead = layout.ways || q.x > p.x;
    const bend = ahead ? Math.max(30, (q.x - p.x - BOX.w) / 2) : 70;
    const end = q.x - half - 3;
    const quiet = !layout.ways && (!ahead || (strong && !strong.has(a)));
    const [low, high] = [p.y + BOX.h / 2, q.y - BOX.h / 2 - 2];
    const el = svg("path", {
      class: "call" + (ahead ? "" : " back") + (quiet ? " quiet" : ""),
      d: layout.ways
        ? `M${p.x} ${low}C${p.x} ${low + 26} ${q.x} ${high - 26} ${q.x} ${high}`
        : q.x === p.x
          ? curve(p, q, BOX.w)
          : ahead
            ? elbow(p.x + half + 3, p.y, end, q.y, Math.round((p.x + half + end) / 2))
            : `M${p.x + half + 3} ${p.y}C${p.x + half + bend} ${p.y} ${end - bend} ${q.y} ${end} ${q.y}`,
    });
    el.style.strokeWidth = Math.min(2.4, 1 + Math.log2(a.n) * 0.35);
    return { el, ...a, open: !quiet };
  });
  const [hasIn, hasOut] = [new Set(links.map((a) => a.to)), new Set(links.map((a) => a.from))];
  const dots = [...spot].map(([key, { x, y }]) => {
    const e = ent(key);
    const { sha, line } = e.properties || {};
    const side = label(half - 10, 4, sha ? shortSha(sha) : line ? ":" + line : "", "where");
    side.setAttribute("text-anchor", "end");
    const el = codeNode(
      key,
      "box" + (key === id || key === layout.target ? " focus" : ""),
      svg("rect", { x: -half, y: -BOX.h / 2, width: BOX.w, height: BOX.h, rx: 4 }),
      label(-half + 10, 4, clip(isFile(e) ? baseName(e.name) : e.name, BOX.chars)),
      side,
      ...(layout.ways ? [] : ports(BOX.w, hasIn.has(key), hasOut.has(key))),
    );
    el.setAttribute("transform", `translate(${x} ${y})`);
    return { el, id: key };
  });
  codeView = { spot, lines, dots, focus: id };
  const around = frames.flatMap(({ file, x, y, h: tall }) => {
    const name = label(x - half + 2, y + 13, clip(baseName(ent(file).name), BOX.chars + 5), "file");
    name.onclick = () => {
      if (panned < 4) S.ents[file] && jump(url("entity", file));
    };
    return [
      svg("rect", { class: "frame", x: x - half - FRAME.pad, y, width: BOX.w + FRAME.pad * 2, height: tall, rx: 6 }),
      name,
    ];
  });
  const extra = more.map(({ c, x, y, n }) => {
    const el = svg("g", { class: "more", tabindex: 0, role: "button", transform: `translate(${x} ${y})` });
    el.append(
      svg("rect", { x: -half, y: -BOX.h / 2, width: BOX.w, height: BOX.h, rx: 4 }),
      label(-half + 10, 4, `Show ${n} more`),
    );
    const open = () => {
      openColumns.add(c);
      paintColumns(layout, id);
    };
    el.onclick = open;
    el.onkeydown = (evt) => { if (evt.key === "Enter") open(); };
    return el;
  });
  const titles = heads.map((t) => label(t.x - half, t.y, `${t.text}${t.n > 1 ? " · " + t.n : ""}`, "head"));
  showCode(`${plural(dots.length, "node")} · ${plural(lines.length, "link")}`, [...extra, ...titles], around);
}

function showCode(count, extra = [], under = []) {
  carry(() => drawCode(count, extra, under));
}
function drawCode(count, extra, under) {
  const all = svg("g");
  const grips = codeView.lines.filter((l) => l.open).map(grip);
  all.append(...under, ...codeView.lines.map((l) => l.el), ...grips, ...extra, ...codeView.dots.map((d) => d.el));
  canvas.replaceChildren(arrowHead(), all);
  canvas.classList.remove("lit");
  $("#legend").replaceChildren(h("span", { class: "mapinfo" }, count));
  const { whole, folder, rest } = codeView;
  const more = () => {
    shownFiles += FEW;
    paintWhole(folder);
  };
  $("#code-tools").replaceChildren(
    ...(rest > 0 ? [B(`Show ${Math.min(FEW, rest)} more`, more)] : []),
    ...(whole && !folder ? [] : [B("All code", () => jump("#/code"))]),
    resetButton(() => fitCode(true)),
  );
  fitCode();
}

/** Draws the whole index, or one item with what reaches it and what it reaches. */
function paintCode(id = "", folder = "") {
  openColumns = new Set();
  shownFiles = FEW;
  pinned = [];
  if (id) paintColumns(around(ent(id)), id);
  else paintWhole(folder);
}

let panned = 0;
let held = null;
canvas.addEventListener("pointerdown", (e) => {
  holdCamera();
  panned = 0;
  if (!e.button) held = { x: e.clientX, y: e.clientY };
});
window.addEventListener("pointermove", (e) => {
  if (!held) return;
  const [dx, dy] = [e.clientX - held.x, e.clientY - held.y];
  panned += Math.abs(dx) + Math.abs(dy);
  camera.x += dx;
  camera.y += dy;
  held = { x: e.clientX, y: e.clientY };
  aim();
});
for (const end of ["pointerup", "pointercancel"])
  window.addEventListener(end, () => {
    held = null;
  });
canvas.addEventListener(
  "wheel",
  (e) => {
    e.preventDefault();
    if (!codeView) return;
    holdCamera();
    const box = canvas.getBoundingClientRect();
    const [x, y] = [e.clientX - box.left, e.clientY - box.top];
    const k = Math.min(3, Math.max(0.15, camera.k * Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015))));
    camera = { k, x: x - ((x - camera.x) * k) / camera.k, y: y - ((y - camera.y) * k) / camera.k };
    aim();
  },
  { passive: false },
);
new ResizeObserver(() => {
  if (S.scope === "changes" || !codeView) return;
  const { width } = canvas.getBoundingClientRect();
  if (!width || !codeView.whole || codeView.focus || columnsIn(width) === codeView.most) return fitCode();
  if (codeView.memory) updateGraph({ data: { ...graphState.data } });
  else paintWhole(codeView.folder);
}).observe(canvas);
