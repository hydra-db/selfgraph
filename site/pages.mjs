const REPOSITORY = "https://github.com/hydra-db/selfgraph";
const icon = (d, size = 18) =>
  `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${d}"/></svg>`;
const ARROW = "M4 12h16m-6-6 6 6-6 6";
const BACK = "M20 12H4m6-6-6 6 6 6";
const SEARCH = "M16 16l5 5 M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 1 1 15 0";
const MENU = "M4 7h16M4 12h16M4 17h16";
const CLOSE = "M6 6l12 12M6 18 18 6";
const COPY_D = "M9 9h10v10H9z M5 15V5h10";
const COPY = icon(COPY_D, 15);

const shell = ({ title, description, root, body, kind, scripts, markdown = "llms.txt" }) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<meta name="description" content="${description}">
<link rel="alternate" type="text/markdown" href="${markdown}">
<link rel="icon" href="${root}assets/logo.png">
<link rel="preload" href="${root}assets/geist.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="${root}assets/site.css">
</head>
<body class="${kind}" data-root="${root}">
<a class="skip" href="#ui-content">Skip to content</a>
${body}
<dialog id="ui-search" aria-label="Search the docs"><form method="dialog"><label>${icon(SEARCH)}<input id="ui-query" type="search" placeholder="Search the docs" autocomplete="off" aria-controls="ui-hits"></label><button class="shut" aria-label="Close" title="Close">${icon(CLOSE, 16)}</button></form><div id="ui-hits" aria-live="polite"></div></dialog>
${scripts.map((s) => `<script src="${root}assets/${s}" defer></script>`).join("\n")}
</body>
</html>
`;

const brand = (root) =>
  `<a class="brand" href="${root}index.html"><img src="${root}assets/logo.png" alt="" width="27" height="26">SelfGraph</a>`;
const searchButton = `<button class="find" type="button" data-search>${icon(SEARCH, 17)}<span>Search the docs</span><kbd>/</kbd></button>`;

function nav(groups, page, root, escape) {
  const item = (p) =>
    `<li><a href="${root}${p.out}"${p === page ? ' aria-current="page"' : ""}>${p.file === "index.md" ? "Overview" : escape(p.title)}</a></li>`;
  return groups.map((g) => `<section><h2>${escape(g.title)}</h2><ul>${g.pages.map(item).join("")}</ul></section>`).join("");
}

export function docPage({ page, groups, version, previous, next, escape, github }) {
  const root = "../".repeat(page.out.split("/").length - 1);
  const group = groups.find((g) => g.pages.includes(page));
  const outline = page.headings.filter((h) => h.level === 2 || h.level === 3);
  const top = outline.findIndex((h) => h.level === 2);
  const list = `<ol>${outline.map((h, i) => `<li class="l${i < top ? 2 : h.level}"><a href="#${h.id}">${escape(h.text)}</a></li>`).join("")}</ol>`;
  const contents = outline.length > 1 ? `<details class="contents"><summary>On this page</summary>${list}</details>` : "";
  const step = (p, label, d) =>
    p ? `<a class="${label.toLowerCase()}" href="${root}${p.out}" aria-label="${label}: ${escape(p.title)}"><b>${label === "Next" ? "" : icon(d, 16)}${escape(p.title)}${label === "Next" ? icon(d, 16) : ""}</b></a>` : "<span></span>";
  const markdown = page.out.split("/").at(-1).replace(/\.html$/, ".md");
  return shell({
    title: page.file === "index.md" ? "SelfGraph docs" : `${escape(page.title)} · SelfGraph`,
    description: escape(page.lead.slice(0, 180)),
    root,
    kind: "doc",
    markdown,
    scripts: ["site.js"],
    body: `<header><button class="menu" type="button" aria-expanded="false" aria-controls="ui-nav">${icon(MENU)}<span class="sr">Menu</span></button>${brand(root)}<span class="version">${version}</span>${searchButton}<nav class="links" aria-label="Project"><a href="${root}llms.txt">llms.txt</a><a href="${REPOSITORY}">GitHub</a></nav></header>
<nav id="ui-nav" aria-label="Docs">${nav(groups, page, root, escape)}</nav>
<main id="ui-content"><article><p class="where">${escape(group?.title ?? "More")}</p>${page.html.replace("</h1>", `</h1><p class="tools"><button type="button" data-markdown="${markdown}">Copy for agent</button><a href="${markdown}">Markdown</a><a href="${github}docs/${page.file}">Source</a></p>${contents}`)}</article>
<nav class="steps" aria-label="Next and previous page">${step(previous, "Previous", BACK)}${step(next, "Next", ARROW)}</nav></main>
<aside aria-label="On this page">${outline.length > 1 ? `<h2>On this page</h2>${list}` : ""}</aside>`,
  });
}

/** The first sentence of a page's lead, or two when the first is short. */
export function brief({ lead }) {
  const sentences = lead.match(/.+?[.:](?=\s|$)/g) ?? [lead];
  return sentences.slice(0, sentences[0].length < 50 ? 2 : 1).join("").trim().replace(/:$/, ".");
}

/** Every page by section, each with the first sentence of its own lead. */
export function directory(groups, escape) {
  const line = (p) => {
    return `<a href="${p.out}"><b>${escape(p.title)}</b><span>${escape(brief(p))}</span></a>`;
  };
  const section = (g) => {
    const pages = g.pages.filter((p) => p.file !== "index.md");
    return `<section><h2>${escape(g.title)}</h2>${pages.map(line).join("")}</section>`;
  };
  return `<div class="directory">${groups.map(section).join("")}</div>`;
}

export function lostPage({ groups, escape }) {
  return shell({
    title: "Page not found · SelfGraph",
    description: "This page does not exist.",
    root: "/",
    kind: "lost",
    scripts: ["site.js"],
    body: `<header>${brand("/")}${searchButton}</header>
<main id="ui-content"><h1>No page here</h1><p>It may have moved. Search for it, or start from one of these.</p><ul>${groups
      .map((g) => g.pages[0])
      .map((p) => `<li><a href="/${p.out}">${p.file === "index.md" ? "Overview" : escape(p.title)}</a></li>`)
      .join("")}</ul></main>`,
  });
}

/** The first thing on the front page: the prompt that sets an agent up, then the same by hand. */
export function startBlock({ code }) {
  const prompt = `Set up SelfGraph as your memory in this project.
Read <span data-url="agents.md">agents.md</span> and follow it.`;
  const terminal = `uv tool install "selfgraph[mcp]"
selfgraph install claude
selfgraph studio`;
  return `<div class="start">
<p class="step">Give your agent this prompt.</p>
<div class="code prompt"><pre>${prompt}</pre><button class="copy" type="button" aria-label="Copy" title="Copy">${COPY}</button></div>
<p class="step">Or set it up yourself, then restart the agent.</p>
${code(terminal, "bash")}
<p class="swap">For another agent, swap <code>claude</code> for <code>cursor</code>, <code>codex</code>, <code>vscode</code>, <code>gemini</code> or <code>windsurf</code>. <a href="studio.html">Studio</a> shows what it saves.</p>
</div>`;
}
