/* Count bars drawn the way the HydraDB dashboard draws its Logs bar: 2px cells on a 3px pitch,
   an 8x8 Bayer pattern, a dim dot track the full width, the share lit in ink with a solid edge.
   On first paint the lit cells print in over four hard steps; reduced motion shows the last step. */
const DITHER_BAYER = [
  [0, 48, 12, 60, 3, 51, 15, 63],
  [32, 16, 44, 28, 35, 19, 47, 31],
  [8, 56, 4, 52, 11, 59, 7, 55],
  [40, 24, 36, 20, 43, 27, 39, 23],
  [2, 50, 14, 62, 1, 49, 13, 61],
  [34, 18, 46, 30, 33, 17, 45, 29],
  [10, 58, 6, 54, 9, 57, 5, 53],
  [42, 26, 38, 22, 41, 25, 37, 21],
];
const DITHER_PITCH = 3;
const DITHER_CELL = 2;
const DITHER_QUIET = "#6b6b66";

const ditherHash = (a, b) => {
  let x = (a * 374761393 + b * 668265263) | 0;
  x = Math.imul(x ^ (x >>> 13), 1274126177);
  return ((x ^ (x >>> 16)) >>> 0) / 4294967296;
};

/** Paints one bar: `share` of the width lit, at `step` of 4 while it prints in. */
function paintDither(c, share, ink, step) {
  const W = Math.round(c.clientWidth);
  const H = Math.round(c.clientHeight);
  if (!W || !H) return;
  const dpr = Math.max(1, Math.round(window.devicePixelRatio || 1));
  if (c.width !== W * dpr || c.height !== H * dpr) {
    c.width = W * dpr;
    c.height = H * dpr;
  }
  const x = c.getContext("2d");
  x.setTransform(dpr, 0, 0, dpr, 0, 0);
  x.clearRect(0, 0, W, H);
  const cols = Math.floor((W + 1) / DITHER_PITCH);
  const rows = Math.max(1, Math.floor((H + 1) / DITHER_PITCH));
  x.translate(0, Math.floor((H - (rows * DITHER_PITCH - 1)) / 2));
  // The track: every cell a dim dot, a little dust.
  x.fillStyle = "#1c1c1a";
  for (let col = 0; col < cols; col++)
    for (let row = 0; row < rows; row++) {
      x.globalAlpha = ditherHash(col, row) < 0.04 ? 0.2 : 0.09;
      x.fillRect(col * DITHER_PITCH, row * DITHER_PITCH, DITHER_CELL, DITHER_CELL);
    }
  x.globalAlpha = 1;
  const lit = share > 0 ? Math.max(1, Math.round(share * cols)) : 0;
  const end = Math.round((lit * step) / 4);
  x.fillStyle = ink;
  for (let col = 0; col < end; col++) {
    // Density rises toward the edge, and the edge column is solid.
    const fr = lit > 1 ? col / (lit - 1) : 1;
    const level = 0.42 + 0.38 * fr;
    for (let row = 0; row < rows; row++)
      if (col === end - 1 || DITHER_BAYER[row & 7][col & 7] < level * 64)
        x.fillRect(col * DITHER_PITCH, row * DITHER_PITCH, DITHER_CELL, DITHER_CELL);
  }
}

const ditherWatch =
  typeof ResizeObserver === "undefined"
    ? null
    : new ResizeObserver((entries) => {
        for (const { target: c } of entries) {
          if (!c.clientWidth) continue;
          const share = +c.dataset.share;
          const ink = c.dataset.ink;
          const still = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
          if (c.dataset.printed || still) {
            paintDither(c, share, ink, 4);
            c.dataset.printed = 1;
            continue;
          }
          c.dataset.printed = 1;
          for (let step = 1; step <= 4; step++) setTimeout(() => paintDither(c, share, ink, step), (step - 1) * 55);
        }
      });

/** A count with its dithered bar, as the right edge of a list row. */
function meter(n, most, title, ink) {
  const c = h("canvas", { class: "dots", "aria-hidden": "true", "data-share": most ? n / most : 0, "data-ink": ink || DITHER_QUIET });
  ditherWatch?.observe(c);
  return h("span", { class: "degree", title }, c, h("span", { class: "n" }, n));
}
