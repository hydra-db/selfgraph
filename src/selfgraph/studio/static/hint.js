/* One small ink tooltip in place of the browser's grey one, for every `title` in Studio, HTML or SVG.
   The text moves to data-hint on first hover so the native tooltip never shows; names stay on aria-label. */
(() => {
  const box = document.createElement("div");
  box.id = "hint";
  box.setAttribute("role", "tooltip");
  box.hidden = true;
  document.body.append(box);
  let timer = 0;
  let over = null;

  const source = (start) => {
    for (let el = start; el && el !== document.body; el = el.parentNode) {
      if (!(el instanceof Element)) continue;
      // A title set again later (a label that changed) wins over the stored hint.
      if (el.hasAttribute("title")) {
        el.dataset.hint = el.getAttribute("title");
        if (!el.hasAttribute("aria-label") && !el.textContent.trim()) el.setAttribute("aria-label", el.dataset.hint);
        el.removeAttribute("title");
        return el;
      }
      if (el.dataset?.hint != null) return el;
      const t = el instanceof SVGElement && [...el.children].find((c) => c.tagName === "title");
      if (t) {
        el.dataset.hint = t.textContent;
        t.remove();
        return el;
      }
    }
    return null;
  };
  const hide = () => {
    clearTimeout(timer);
    over = null;
    box.hidden = true;
  };
  const show = (el) => {
    const text = el.dataset.hint;
    if (!text || !el.isConnected) return;
    (el.closest("dialog[open]") || document.body).append(box);
    box.textContent = text;
    box.hidden = false;
    const r = el.getBoundingClientRect();
    const b = box.getBoundingClientRect();
    const x = Math.min(innerWidth - b.width - 8, Math.max(8, r.left + r.width / 2 - b.width / 2));
    const above = r.top - b.height - 8;
    const y = above > 8 ? above : r.bottom + 8;
    box.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
  };
  document.addEventListener("pointerover", (e) => {
    const el = source(e.target);
    if (el === over) return;
    hide();
    if (!el) return;
    over = el;
    timer = setTimeout(() => show(el), 380);
  });
  document.addEventListener("pointerdown", hide, true);
  document.addEventListener("scroll", hide, true);
  document.addEventListener("keydown", hide, true);
  document.addEventListener("pointerleave", hide);
})();
