/* A colour for each file that calls into another, shared by the code pages and the panel. */
/** One colour per file, so a line can be traced to the file it calls into. Brand orange stays for what needs a person. */
const FILE_INK = ["#2f6bdb", "#0f8b74", "#c2417a", "#b7791f", "#8b3d86", "#1b8db3", "#5e8c31", "#8c5a3c"];
/** Kinds of link a block row is joined by: a call, a construction, or one class building on another. */
const JOINING = new Set(["CALLS", "CONSTRUCTS", "EXTENDS", "IMPLEMENTS"]);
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
