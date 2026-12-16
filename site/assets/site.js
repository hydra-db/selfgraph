const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const root = document.body.dataset.root;

async function copy(button, text) {
  const label = button.textContent;
  try {
    await navigator.clipboard.writeText(await text());
    button.textContent = "Copied";
  } catch {
    button.textContent = "Copy failed";
  }
  setTimeout(() => {
    button.textContent = label;
  }, 1600);
}
for (const button of $$(".copy")) button.onclick = () => copy(button, () => $("pre", button.parentElement).innerText);
for (const el of $$("[data-url]")) el.textContent = new URL(root + el.dataset.url, location.href).href;
for (const button of $$("[data-copy]")) button.onclick = () => copy(button, () => $(button.dataset.copy).innerText);
for (const button of $$("[data-markdown]"))
  button.onclick = () => copy(button, async () => (await fetch(button.dataset.markdown)).text());

function remembered() {
  try {
    return localStorage.getItem("language");
  } catch {
    return null;
  }
}
function showLanguage(lang) {
  for (const pair of $$(".pair"))
    for (const el of $$("[data-lang]", pair)) {
      if (el.tagName === "BUTTON") el.setAttribute("aria-pressed", String(el.dataset.lang === lang));
      else el.hidden = el.dataset.lang !== lang;
    }
}
showLanguage(remembered() === "typescript" ? "typescript" : "python");
for (const button of $$(".langs button"))
  button.onclick = () => {
    const before = button.getBoundingClientRect().top;
    showLanguage(button.dataset.lang);
    scrollBy(0, button.getBoundingClientRect().top - before);
    try {
      localStorage.setItem("language", button.dataset.lang);
    } catch {}
  };

const menu = $(".menu");
if (menu) {
  const toggle = (open) => {
    document.body.classList.toggle("open", open);
    menu.setAttribute("aria-expanded", String(open));
  };
  menu.onclick = () => toggle(!document.body.classList.contains("open"));
  document.addEventListener("keydown", (e) => e.key === "Escape" && toggle(false));
  $("#ui-nav [aria-current]")?.scrollIntoView({ block: "center" });
}

const outline = $$("aside ol a");
if (outline.length) {
  const heads = outline.map((a) => document.getElementById(decodeURIComponent(a.hash.slice(1))));
  let last = -1;
  const mark = () => {
    const at = Math.max(0, heads.findLastIndex((h) => h.getBoundingClientRect().top < 140));
    outline.forEach((a, i) => {
      if ((i === at) === a.classList.contains("here")) return;
      a.classList.toggle("here", i === at);
    });
    if (at === last) return;
    last = at;
    const owner = outline.findLastIndex((a, i) => i <= at && !a.parentElement.matches(".l3"));
    let parent = -1;
    outline.forEach((a, i) => {
      if (a.parentElement.matches(".l3")) a.parentElement.hidden = parent !== owner;
      else parent = i;
    });
    outline[at].scrollIntoView({ block: "nearest" });
  };
  addEventListener("scroll", () => requestAnimationFrame(mark), { passive: true });
  mark();
}

const head = $("header");
const lift = () => head.classList.toggle("lifted", scrollY > 8);
addEventListener("scroll", lift, { passive: true });
lift();

const edges = new ResizeObserver((seen) => {
  for (const { target } of seen) edge(target);
});
function edge(box) {
  box.parentElement.classList.toggle("more", box.scrollLeft + box.clientWidth < box.scrollWidth - 2);
}
for (const pre of $$(".code pre")) {
  edges.observe(pre);
  pre.addEventListener("scroll", () => edge(pre), { passive: true });
}

const dialog = $("#ui-search");
const query = $("#ui-query");
const hits = $("#ui-hits");
let sections;
let chosen = 0;

async function openSearch() {
  if (!dialog.open) dialog.showModal();
  query.select();
  sections ??= fetch(`${root}search.json`).then((r) => r.json());
  await sections;
  search();
}
const escaped = (word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const starts = (word) => new RegExp(`(?<![\\p{L}\\p{N}])${escaped(word)}`, "giu");
const SMALL = new Set("a an and as at by for how i in is it of on or the to what with".split(" "));
/** The words worth matching on their own; a query of only small words is matched as one phrase. */
function terms(phrase) {
  const words = phrase.split(/\s+/).filter(Boolean);
  const strong = words.filter((w) => !SMALL.has(w));
  return strong.length ? strong : [phrase];
}
const loose = (word) => word.replace(/[\s_-]+/g, " ");
function score(section, words, phrase) {
  const [heading, body] = [loose(section.text.toLowerCase()), loose(section.body.toLowerCase())];
  const count = (text, word) => (text.match(starts(loose(word))) ?? []).length;
  let total = section.text === section.title ? 4 : 0;
  for (const word of words) {
    const found =
      (count(heading, word) ? 18 : 0) + (count(section.title, word) ? 6 : 0) + Math.min(6, count(body, word));
    if (!found) return 0;
    total += found;
  }
  if (heading === phrase) total += 60;
  else if (heading.startsWith(phrase)) total += 30;
  else if (words.length > 1 && heading.includes(phrase)) total += 20;
  return total + (words.length > 1 && body.includes(phrase) ? 8 : 0);
}
const pattern = (words) => words.map((w) => escaped(w).replace(/[\s_-]+/g, "[\\s_-]+")).join("|");
function marked(text, words) {
  return text.split(new RegExp(`((?<![\\p{L}\\p{N}])(?:${pattern(words)}))`, "giu")).map((part, i) => {
    if (i % 2 === 0) return part;
    const el = document.createElement("mark");
    el.textContent = part;
    return el;
  });
}
function snippet(body, words) {
  const text = body.replace(/\s+/g, " ").trim();
  const at = text.search(new RegExp(`(?<![\\p{L}\\p{N}])(?:${pattern(words)})`, "iu"));
  const start = at > 50 ? text.lastIndexOf(" ", at - 40) + 1 : 0;
  const end = start + 150 < text.length ? text.lastIndexOf(" ", start + 150) : text.length;
  return (start ? "… " : "") + text.slice(start, end) + (end < text.length ? " …" : "");
}
function suggest() {
  const links = [
    ["agents.html", "Agent guide", "When to recall, what to save"],
    ["quickstart.html", "Quickstart", "Build a graph and read it back"],
    ["retrieval.html#as-of-a-point-in-time", "As of a point in time", "Read what was true on a date"],
    ["mcp.html", "MCP", "Give an agent the graph as tools"],
    ["errors.html", "Errors", "Look up an error code"],
  ];
  hits.replaceChildren(
    ...links.map(([href, name, text], i) => {
      const a = document.createElement("a");
      a.href = root + href;
      a.classList.toggle("on", i === 0);
      const [b, p] = [document.createElement("b"), document.createElement("p")];
      b.textContent = name;
      p.textContent = text;
      a.append(b, p);
      a.onclick = () => dialog.close();
      return a;
    }),
  );
}
async function search() {
  const phrase = loose(query.value.toLowerCase().trim());
  const words = terms(phrase);
  const all = await sections;
  chosen = 0;
  if (!phrase) return suggest();
  const found = all
    .map((s) => [score(s, words, phrase), s])
    .filter(([n]) => n)
    .sort((a, b) => b[0] - a[0])
    .slice(0, 12);
  hits.replaceChildren(
    ...found.map(([, s], i) => {
      const a = document.createElement("a");
      a.href = `${root}${s.page}${s.text === s.title ? "" : `#${s.id}`}`;
      a.classList.toggle("on", i === 0);
      const line = document.createElement("b");
      line.append(...marked(s.text, words));
      const where = document.createElement("span");
      where.textContent = s.text === s.title ? "" : s.title;
      const text = document.createElement("p");
      text.append(...marked(snippet(s.body, words), words));
      a.append(line, where, text);
      a.onclick = () => dialog.close();
      return a;
    }),
  );
  if (!found.length) hits.textContent = "Nothing matches all of those words. Try fewer, or an exact name such as max_count.";
}
query.oninput = search;
query.onkeydown = (e) => {
  const links = $$("a", hits);
  if (!links.length || !["ArrowDown", "ArrowUp", "Enter"].includes(e.key)) return;
  e.preventDefault();
  if (e.key === "Enter") return links[chosen].click();
  links[chosen].classList.remove("on");
  chosen = (chosen + (e.key === "ArrowDown" ? 1 : -1) + links.length) % links.length;
  links[chosen].classList.add("on");
  links[chosen].scrollIntoView({ block: "nearest" });
};
dialog.onclick = (e) => e.target === dialog && dialog.close();
for (const button of $$("[data-search]")) button.onclick = openSearch;
document.addEventListener("keydown", (e) => {
  const typing = /^(INPUT|TEXTAREA)$/.test(e.target.tagName) && e.target.type !== "range";
  if ((e.key === "/" && !typing) || ((e.metaKey || e.ctrlKey) && e.key === "k")) {
    e.preventDefault();
    openSearch();
  }
});
