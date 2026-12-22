/* The canvas moves instead of jumping. When a click redraws the graph, every box that is in both pictures travels
   from where it was on screen to where it now sits (pan and zoom included), its lines follow it, boxes that leave
   fade where they stood and boxes that arrive fade in once the rest has moved. Reset view glides the camera. */
const GLIDE = { min: 280, max: 440, curve: (t) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2) };
const stillMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
let glide = null;
/** The view whose boxes are on the canvas now. The code views set codeView before they draw, so it can't be read from there. */
let onCanvas = null;

/** Where each box is on screen right now, mid-move or not, measured by its own outline. */
function onScreen(view) {
  const at = new Map();
  for (const { el, id } of view?.dots || []) {
    if (!el.isConnected) continue;
    const r = (el.querySelector("rect") || el).getBoundingClientRect();
    if (r.width) at.set(id, { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width });
  }
  return at;
}

function stopGlide() {
  if (!glide) return;
  cancelAnimationFrame(glide.frame);
  glide.ghost?.remove();
  glide.finish?.();
  glide = null;
}

/** Runs a redraw of the main canvas so the old picture turns into the new one. */
function carry(draw) {
  const view = onCanvas;
  const before = stillMotion() ? new Map() : onScreen(view);
  const old = canvas.querySelector(":scope > g");
  stopGlide();
  draw();
  markSelected(canvas);
  onCanvas = codeView;
  if (!before.size || !codeView || codeView === view) return;
  morph({ before, old, oldView: view, view: codeView, picture: canvas.querySelector(":scope > g"), k: camera.k, host: canvas });
}

/** Turns one drawn picture into the next inside `host`: shared boxes travel, their lines follow, the rest fade. */
function morph({ before, old, oldView, view, picture, k, host }) {
  if (!picture) return;
  const after = onScreen(view);
  const moves = new Map();
  let far = 0;
  for (const [id, b] of before) {
    const a = after.get(id);
    if (!a) continue;
    const o = { x: (b.x - a.x) / k, y: (b.y - a.y) / k, s: b.w / a.w };
    moves.set(id, o);
    far = Math.max(far, Math.hypot(b.x - a.x, b.y - a.y));
  }
  // What leaves fades out where it stood, above nothing it could be clicked through.
  const kept = new Set(moves.keys());
  for (const { el, id } of oldView?.dots || []) if (kept.has(id)) el.remove();
  if (old) {
    old.style.pointerEvents = "none";
    host.append(old);
  }
  const ms = moves.size ? Math.min(GLIDE.max, Math.max(GLIDE.min, 240 + far * 0.3)) : 220;
  const dots = view.dots.map((d) => ({ ...d, home: view.spot.get(d.id), move: moves.get(d.id) }));
  const arriving = dots.filter((d) => !d.move).map((d) => d.el);
  // Memory lines are redrawn from their ends each frame; the code maps' lines fade in once the boxes have landed.
  const follow = view.memory && moves.size > 0;
  const rest = follow ? [] : [...picture.children].filter((el) => !view.dots.some((d) => d.el === el));
  const fadeIn = moves.size ? [...arriving, ...rest] : [picture];
  const place = (d, e) => {
    const { x, y } = d.home;
    const o = d.move;
    if (!o) return;
    const left = 1 - e;
    const s = 1 + (o.s - 1) * left;
    d.el.setAttribute("transform", `translate(${x + o.x * left} ${y + o.y * left})${Math.abs(s - 1) > 0.001 ? ` scale(${s})` : ""}`);
  };
  const where = (id, e) => {
    const d = dots.find((x) => x.id === id);
    const o = d?.move;
    return o ? { x: d.home.x + o.x * (1 - e), y: d.home.y + o.y * (1 - e) } : view.spot.get(id);
  };
  const relay = (e) => {
    for (const line of view.lines) {
      const [p, q] = [where(line.from, e), where(line.to, e)];
      const way = view.route ? view.route(p, q) : { d: between(p, q, CELL.w), at: { x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 - 5 } };
      line.el.setAttribute("d", way.d);
      line.grip?.setAttribute("d", way.d);
      if (line.words) {
        line.words.setAttribute("x", way.at.x);
        line.words.setAttribute("y", way.at.y);
      }
    }
  };
  const start = performance.now();
  const frame = (now) => {
    if (!picture.isConnected) return stopGlide();
    const t = Math.min(1, (now - start) / ms);
    const e = GLIDE.curve(t);
    for (const d of dots) place(d, e);
    if (follow) relay(e);
    // Leaving boxes are gone in the first third; arriving ones come in over the last half.
    if (old) old.style.opacity = String(Math.max(0, 1 - t * 3));
    const show = moves.size ? Math.max(0, (t - 0.5) * 2) : t;
    for (const el of fadeIn) el.style.opacity = String(show);
    if (t < 1) glide.frame = requestAnimationFrame(frame);
    else stopGlide();
  };
  glide = {
    ghost: old,
    finish: () => {
      for (const d of dots) place(d, 1);
      if (follow) relay(1);
      for (const el of fadeIn) el.style.opacity = "";
    },
  };
  for (const d of dots) place(d, 0);
  if (follow) relay(0);
  for (const el of fadeIn) el.style.opacity = "0";
  glide.frame = requestAnimationFrame(frame);
}

/** A hand on the canvas stops a camera glide where it is, so a drag or a scroll is never fought. */
function holdCamera() {
  if (!glide?.camera) return;
  cancelAnimationFrame(glide.frame);
  glide = null;
}

/** Moves the camera to where it should be, over a short glide, instead of cutting to it. */
function glideCamera(from) {
  const to = { ...camera };
  if (stillMotion() || !from) return aim();
  stopGlide();
  const far = Math.hypot(to.x - from.x, to.y - from.y) + Math.abs(to.k - from.k) * 400;
  if (far < 1) return aim();
  const ms = Math.min(GLIDE.max, Math.max(GLIDE.min, 240 + far * 0.3));
  const start = performance.now();
  const frame = (now) => {
    const t = Math.min(1, (now - start) / ms);
    const e = GLIDE.curve(t);
    camera = { x: from.x + (to.x - from.x) * e, y: from.y + (to.y - from.y) * e, k: from.k + (to.k - from.k) * e };
    aim();
    if (t < 1) glide.frame = requestAnimationFrame(frame);
    else glide = null;
  };
  glide = { camera: true, finish: () => ((camera = to), aim()) };
  glide.frame = requestAnimationFrame(frame);
}
