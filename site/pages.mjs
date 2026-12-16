const REPOSITORY = "https://github.com/hydra-db/selfgraph";
const icon = (d, size = 18) =>
  `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${d}"/></svg>`;
const ARROW = "M4 12h16m-6-6 6 6-6 6";
const BACK = "M20 12H4m6-6-6 6 6 6";
const SEARCH = "M16 16l5 5 M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 1 1 15 0";
const MENU = "M4 7h16M4 12h16M4 17h16";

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
<dialog id="ui-search" aria-label="Search the docs"><form method="dialog"><label>${icon(SEARCH)}<input id="ui-query" type="search" placeholder="Search the docs" autocomplete="off" aria-controls="ui-hits"></label><button>Close</button></form><div id="ui-hits" aria-live="polite"></div></dialog>
${scripts.map((s) => `<script src="${root}assets/${s}" defer></script>`).join("\n")}
</body>
</html>
`;

const brand = (root) =>
  `<a class="brand" href="${root}index.html"><img src="${root}assets/logo.png" alt="" width="27" height="26">SelfGraph</a>`;
const searchButton = `<button class="find" type="button" data-search>${icon(SEARCH, 17)}<span>Search the docs</span><kbd>/</kbd></button>`;

function nav(groups, page, root) {
  const item = (p) =>
    `<li><a href="${root}${p.out}"${p === page ? ' aria-current="page"' : ""}>${p.file === "index.md" ? "Overview" : p.title}</a></li>`;
  return groups.map((g) => `<section><h2>${g.title}</h2><ul>${g.pages.map(item).join("")}</ul></section>`).join("");
}

export function docPage({ page, groups, version, previous, next, escape, github }) {
  const root = "../".repeat(page.out.split("/").length - 1);
  const group = groups.find((g) => g.pages.includes(page));
  const outline = page.headings.filter((h) => h.level === 2 || h.level === 3);
  const top = outline.findIndex((h) => h.level === 2);
  const list = `<ol>${outline.map((h, i) => `<li class="l${i < top ? 2 : h.level}"><a href="#${h.id}">${escape(h.text)}</a></li>`).join("")}</ol>`;
  const contents = outline.length > 1 ? `<details class="contents"><summary>On this page</summary>${list}</details>` : "";
  const step = (p, label, d) =>
    p ? `<a class="${label.toLowerCase()}" href="${root}${p.out}"><span>${label}</span><b>${label === "Next" ? "" : icon(d, 16)}${escape(p.title)}${label === "Next" ? icon(d, 16) : ""}</b></a>` : "<span></span>";
  const markdown = page.out.split("/").at(-1).replace(/\.html$/, ".md");
  return shell({
    title: `${escape(page.title)} · SelfGraph`,
    description: escape(page.lead.slice(0, 180)),
    root,
    kind: "doc",
    markdown,
    scripts: ["site.js"],
    body: `<header><button class="menu" type="button" aria-expanded="false" aria-controls="ui-nav">${icon(MENU)}<span class="sr">Menu</span></button>${brand(root)}<span class="version">${version}</span>${searchButton}<nav class="links" aria-label="Project"><a href="${root}llms.txt">llms.txt</a><a href="${REPOSITORY}">GitHub</a></nav></header>
<nav id="ui-nav" aria-label="Docs">${nav(groups, page, root)}</nav>
<main id="ui-content"><article><p class="where">${group?.title ?? "More"}</p>${page.html.replace("</h1>", `</h1><p class="tools"><button type="button" data-markdown="${markdown}">Copy for agent</button><a href="${markdown}">Markdown</a><a href="${github}docs/${page.file}">Source</a></p>${contents}`)}</article>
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
    return `<section><h2>${g.title}</h2>${pages.map(line).join("")}</section>`;
  };
  return `<div class="directory">${groups.map(section).join("")}</div>`;
}

export function lostPage({ groups }) {
  return shell({
    title: "Page not found · SelfGraph",
    description: "This page does not exist.",
    root: "/",
    kind: "lost",
    scripts: ["site.js"],
    body: `<header>${brand("/")}${searchButton}</header>
<main id="ui-content"><h1>No page here</h1><p>It may have moved. Search for it, or start from one of these.</p><ul>${groups
      .map((g) => g.pages[0])
      .map((p) => `<li><a href="/${p.out}">${p.file === "index.md" ? "Overview" : p.title}</a></li>`)
      .join("")}</ul></main>`,
  });
}

export function homePage({ version, code }) {
  const python = `from selfgraph import SQLiteStore, SyncSelfGraph

with SyncSelfGraph(store=SQLiteStore("graph.sqlite")) as graph:
    graph.insert.text("Jane Doe works at Acme.")
    result = graph.retrieve("who works at Acme")
    print(result.context)`;
  const terminal = `uv tool install "selfgraph[mcp]"
selfgraph install claude
selfgraph studio`;
  const call = `{
  "name": "retrieve",
  "arguments": { "query": "why does billing use Postgres" }
}`;
  const answer = `SOURCE | Billing uses Postgres. The team already runs it.
GRAPH | Billing -[USES]-> Postgres
GRAPH | Decision: Use Postgres for billing; outcome Postgres; rationale The team already runs it.`;
  const prompt = `Set up SelfGraph as your memory in this project.
Read <span data-url="agents.md">agents.md</span> and follow it.`;
  const way = (href, title, text) => `<a href="${href}"><b>${title}</b><span>${text}</span>${icon(ARROW, 16)}</a>`;
  return shell({
    title: "SelfGraph docs",
    description: "Graph memory for agents. Ask why, and get the decision and the lines that prove it.",
    root: "",
    kind: "home",
    scripts: ["site.js", "graph.js", "home.js"],
    body: `<header>${brand("")}<span class="version">${version}</span>${searchButton}</header>
<section id="stage" aria-label="A sample graph you can move through time">
<svg id="graph" role="group" aria-label="Sample graph"></svg>
<div id="deck"><p><b id="stamp"></b><span id="change"></span><button type="button" id="whole" hidden>Whole graph</button></p><div id="time"><svg id="chart" aria-hidden="true"></svg><input id="when" type="range" min="0" step="1" aria-label="Read the sample graph as of"></div></div>
</section>
<main id="ui-content">
<h1>Graph memory for&nbsp;agents.</h1>
<p class="lead">Ask why. Get the decision and the lines that prove it.</p>
<div class="prompt"><p id="prompt">${prompt}</p><button class="primary" type="button" data-copy="#prompt">Copy prompt</button></div>
<div class="tabs" role="tablist" aria-label="Other ways to start"><button type="button" role="tab" id="t-terminal" aria-controls="p-terminal" aria-selected="true">Terminal</button><button type="button" role="tab" id="t-call" aria-controls="p-call" aria-selected="false" tabindex="-1">Tool call</button><button type="button" role="tab" id="t-sdk" aria-controls="p-sdk" aria-selected="false" tabindex="-1">Python</button></div>
<div role="tabpanel" id="p-terminal" aria-labelledby="t-terminal">${code(terminal, "bash")}<p>Or <code>cursor</code>, <code>codex</code>, <code>vscode</code>, <code>gemini</code>, <code>windsurf</code>. Restart the agent, then watch what it saves in Studio.</p></div>
<div role="tabpanel" id="p-call" aria-labelledby="t-call" hidden>${code(call, "json")}${code(answer, "text")}</div>
<div role="tabpanel" id="p-sdk" aria-labelledby="t-sdk" hidden>${code(python, "python")}</div>
<h2>What it does</h2>
<div class="ways">
${way("agents.html#save", "Decisions", "The reason, who decided, and what was passed over.")}
${way("code.html", "Code", "What a change can break, in 18 languages. Endpoints and commits too.")}
${way("retrieval.html#as-of-a-point-in-time", "Time", "What was true on a date, or known by then.")}
${way("retrieval.html#citing-the-context", "Citations", "Every fact keeps its source. Check an answer against it.")}
${way("trust.html", "Answerable", "Tells the agent when the graph cannot answer.")}
${way("inserting.html#keeping-a-folder-in-sync", "Folders", "Sync docs. Only changed files are read again.")}
${way("resolution.html", "Duplicates", "Two names for one thing become one, with an undo.")}
${way("ontology.html", "Ontology", "Your terms, synonyms, and definitions.")}
${way("backends.html", "Any graph store", "HydraDB, Neo4j, Memgraph, FalkorDB, SQLite, Kuzu. No vector store.")}
</div>
<h2>Use it</h2>
<div class="ways">
${way("agents.html", "Agent guide", "When to recall, what to save.")}
${way("mcp.html#tools", "MCP tools", "Every tool and its arguments.")}
${way("cli.html", "CLI", "The same graph from a shell, as JSON.")}
${way("quickstart.html", "SDK", "Python and TypeScript.")}
${way("studio.html", "Studio", "See what your agent saves, and why. Settle conflicts.")}
</div>
<p class="foot">Apache-2.0 <a href="llms.txt">llms.txt</a> <a href="${REPOSITORY}">GitHub</a> <a href="https://discord.gg/HcBKJHXmnu">Discord</a></p>
</main>`,
  });
}
