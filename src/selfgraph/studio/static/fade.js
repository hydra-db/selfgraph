/* Keeps the dock's scroll-edge fade honest when its content stops overflowing (ported from the
   dashboard's useScrollFade): Chrome leaves the top fade resolved at its last value, so a page
   that no longer scrolls would wear a dissolved top edge. Replaying the animations clears it. */
(() => {
  const el = document.getElementById("view");
  if (!el?.getAnimations || typeof ResizeObserver === "undefined") return;
  let raf = 0;
  const refresh = () => {
    raf = 0;
    if (el.scrollHeight > el.clientHeight) return;
    for (const a of el.getAnimations()) {
      a.cancel();
      a.play();
    }
  };
  const schedule = () => {
    if (!raf) raf = requestAnimationFrame(refresh);
  };
  new ResizeObserver(schedule).observe(el);
  new MutationObserver(schedule).observe(el, { childList: true, subtree: true });
  schedule();
})();
