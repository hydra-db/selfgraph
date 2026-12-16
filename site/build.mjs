import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, posix, relative } from "node:path";
import { fileURLToPath } from "node:url";
import MarkdownIt from "markdown-it";
import { createHighlighter } from "shiki";
import { NAV, UNLISTED } from "./nav.mjs";
import { brief, directory, docPage, homePage, lostPage } from "./pages.mjs";
import { calledClasses, INK, LANGUAGES } from "./theme.mjs";

const SITE = dirname(fileURLToPath(import.meta.url));
const REPO = join(SITE, "..");
const DOCS = join(REPO, "docs");
const STUDIO = join(REPO, "src/selfgraph/studio/static");
const OUT = join(SITE, "dist");
const GITHUB = "https://github.com/hydra-db/selfgraph/blob/main/";
const PAIRED = { python: "Python", ts: "TypeScript", typescript: "TypeScript", javascript: "TypeScript" };

const highlighter = await createHighlighter({
  themes: [INK],
  langs: LANGUAGES,
});
const problems = [];
const images = new Set();

/** The anchor GitHub gives a heading, so links written for GitHub keep working here. */
function slugger() {
  const seen = new Map();
  return (text) => {
    const slug = text
      .toLowerCase()
      .replace(/[^\p{L}\p{N}_\- ]/gu, "")
      .replaceAll(" ", "-");
    const n = seen.get(slug) ?? 0;
    seen.set(slug, n + 1);
    return n ? `${slug}-${n}` : slug;
  };
}

const escape = (text) => text.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const plain = (inline) => (inline.children ?? []).map((t) => (t.type === "softbreak" ? " " : t.content)).join("");
const output = (file) => (file === "index.md" ? "overview.html" : file.replace(/(\/index)?\.md$/, ".html"));

function codeBlock(code, lang) {
  const name = !lang || lang === "text" ? "selfgraph" : lang;
  const known = highlighter.getLoadedLanguages().includes(name);
  if (!known) problems.push(`no highlighting for a ${name} block`);
  const html = highlighter.codeToHtml(code.trimEnd(), {
    lang: known ? name : "text",
    theme: "ink",
    transformers: [calledClasses],
  });
  return `<div class="code">${html}<button class="copy" type="button">Copy</button></div>`;
}

/** Join a Python block and the TypeScript block right after it into one switchable pair. */
function pairCode(tokens) {
  const name = (t) => (t?.type === "fence" ? PAIRED[t.info.trim()] : undefined);
  for (let i = 0; i < tokens.length - 1; i++) {
    if (name(tokens[i]) !== "Python" || name(tokens[i + 1]) !== "TypeScript") continue;
    tokens[i].meta = { pair: tokens[i + 1] };
    tokens.splice(i + 1, 1);
  }
}

function link(href, file) {
  if (/^[a-z]+:/i.test(href) || href.startsWith("#")) return href;
  const [target, hash] = href.split("#");
  const path = posix.normalize(posix.join("docs", posix.dirname(file), target));
  const anchor = hash ? `#${hash}` : "";
  if (!path.startsWith("docs/") || !path.endsWith(".md")) return GITHUB + path + anchor;
  return posix.relative(posix.dirname(output(file)), output(path.slice(5))) + anchor;
}

function render(file, source) {
  const md = new MarkdownIt({ html: false, linkify: false });
  const slug = slugger();
  const page = { file, out: output(file), headings: [], sections: [], links: [] };
  md.renderer.rules.fence = (tokens, i) => {
    const { info, content, meta } = tokens[i];
    const own = codeBlock(content, info.trim());
    if (!meta?.pair) return own;
    const other = codeBlock(meta.pair.content, meta.pair.info.trim());
    return `<div class="pair"><div class="langs" role="group" aria-label="Language"><button type="button" data-lang="python">Python</button><button type="button" data-lang="typescript">TypeScript</button></div><div data-lang="python">${own}</div><div data-lang="typescript">${other}</div></div>`;
  };
  let table = false;
  md.renderer.rules.code_inline = (tokens, i) => {
    const code = escape(tokens[i].content);
    return `<code>${table ? code.replace(/([._/])(?=\w)/g, "$1<wbr>") : code}</code>`;
  };
  md.renderer.rules.image = (tokens, i) => {
    const src = posix.normalize(posix.join(posix.dirname(file), tokens[i].attrGet("src")));
    if (!existsSync(join(DOCS, src))) problems.push(`${file}: no image ${src}`);
    images.add(src);
    const to = posix.relative(posix.dirname(page.out), src);
    return `<img src="${to}" alt="${escape(tokens[i].content)}" loading="lazy">`;
  };
  md.renderer.rules.table_open = () => {
    table = true;
    return '<div class="table" tabindex="0" role="region" aria-label="Table"><table>';
  };
  md.renderer.rules.table_close = () => {
    table = false;
    return "</table></div>";
  };
  const tokens = md.parse(source, {});
  pairCode(tokens);
  let section = null;
  tokens.forEach((token, i) => {
    if (token.type === "heading_open") {
      const inline = tokens[i + 1];
      const text = plain(inline);
      const id = slug(inline.content.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1"));
      token.attrSet("id", id);
      page.headings.push({ level: Number(token.tag[1]), id, text });
      section = { page: page.out, id, text, body: "" };
      page.sections.push(section);
      if (token.tag !== "h1") {
        const anchor = new inline.constructor("html_inline", "", 0);
        anchor.content = `<a class="anchor" href="#${id}" aria-label="Link to this section">#</a>`;
        inline.children.push(anchor);
      }
    } else if (section && (token.type === "inline" || token.type === "fence") && tokens[i - 1]?.type !== "heading_open") {
      section.body += ` ${token.type === "inline" ? plain(token) : token.content}`;
    }
    for (const child of token.children ?? []) {
      if (child.type !== "link_open") continue;
      const href = link(child.attrGet("href"), file);
      child.attrSet("href", href);
      page.links.push(href);
    }
  });
  page.title = page.headings[0]?.text ?? file;
  page.lead = plain(tokens[tokens.findIndex((t) => t.type === "paragraph_open") + 1]);
  page.html = md.renderer.render(tokens, md.options, {});
  return page;
}

function checkLinks(pages) {
  const anchors = new Map(pages.map((p) => [p.out, new Set(p.headings.map((h) => h.id))]));
  for (const page of pages)
    for (const href of page.links) {
      if (/^[a-z]+:/i.test(href)) continue;
      const [path, hash] = href.split("#");
      const target = path ? posix.normalize(posix.join(posix.dirname(page.out), path)) : page.out;
      if (!anchors.has(target)) problems.push(`${page.file}: no page ${target}`);
      else if (hash && !anchors.get(target).has(hash)) problems.push(`${page.file}: no heading ${target}#${hash}`);
    }
}

const twin = (path) => path.replace(/\.html(?=#|$)/, ".md");
/** A page's own Markdown, with each link pointing at the Markdown copy of its target. */
function markdown(file, source) {
  const here = posix.dirname(output(file));
  const aim = (_, bang, text, href) => {
    const image = () => posix.relative(here, posix.normalize(posix.join(posix.dirname(file), href)));
    return `${bang}[${text}](${bang ? image() : /^https?:/.test(href) ? href : twin(link(href, file))})`;
  };
  return source
    .split(/(^```[\s\S]*?^```)/m)
    .map((part, i) => (i % 2 ? part : part.replace(/(!?)\[([^\]]*)\]\(([^)\s]+)\)/g, aim)))
    .join("");
}

/** The index an agent reads first: how to set itself up, then every page in Markdown. */
function llms() {
  const line = (p) => `- [${p.file === "index.md" ? "Overview" : p.title}](${twin(p.out)}): ${brief(p)}`;
  const listed = groups.map((g) => `## ${g.title}\n\n${g.pages.map(line).join("\n")}`);
  return `# SelfGraph

> Graph memory for agents. Ask why, and get the decision and the lines that prove it.

Set yourself up from the project folder, using your own name (claude, cursor, vscode, gemini, windsurf, codex):

\`\`\`bash
uv tool install "selfgraph[mcp]"
selfgraph install claude
\`\`\`

Then ask the user to restart you. Read [agents.md](agents.md) for when to recall and what to save. [skill/SKILL.md](skill/SKILL.md) covers the Python and TypeScript API.

${listed.join("\n\n")}
`;
}

function write(path, text) {
  mkdirSync(dirname(join(OUT, path)), { recursive: true });
  writeFileSync(join(OUT, path), text);
}

const order = [...NAV.flatMap((group) => group.pages), ...UNLISTED];
const files = readdirSync(DOCS, { recursive: true })
  .map((f) => relative(DOCS, join(DOCS, f)).replaceAll("\\", "/"))
  .filter((f) => f.endsWith(".md"));
for (const file of files) if (!order.includes(file)) problems.push(`docs/${file} is not in site/nav.mjs`);

const pages = order.map((file) => render(file, readFileSync(join(DOCS, file), "utf8")));
checkLinks(pages);
if (problems.length) {
  console.error(problems.join("\n"));
  process.exit(1);
}

rmSync(OUT, { recursive: true, force: true });
const version = readFileSync(join(REPO, "src/selfgraph/__init__.py"), "utf8").match(/__version__ = "(.+?)"/)[1];
const groups = NAV.map((g) => ({ title: g.title, pages: g.pages.map((f) => pages.find((p) => p.file === f)) }));
pages.find((p) => p.file === "index.md").html += directory(groups, escape);
pages.forEach((page, i) => {
  const listed = !UNLISTED.includes(page.file);
  const beside = (p) => (listed && p && !UNLISTED.includes(p.file) ? p : undefined);
  const [previous, next] = [beside(pages[i - 1]), beside(pages[i + 1])];
  const context = { page, groups, version, previous, next, escape, github: GITHUB };
  write(page.out, docPage(context));
  write(twin(page.out), markdown(page.file, readFileSync(join(DOCS, page.file), "utf8")));
});
write("index.html", homePage({ version, escape, code: codeBlock }));
write("404.html", lostPage({ groups }));
for (const image of images) cpSync(join(DOCS, image), join(OUT, image));
write("search.json", JSON.stringify(pages.flatMap((p) => p.sections.map((s) => ({ ...s, title: p.title })))));
write("llms.txt", llms());
cpSync(join(REPO, "skill"), join(OUT, "skill"), { recursive: true, filter: (f) => !f.includes("__pycache__") });
cpSync(join(SITE, "assets"), join(OUT, "assets"), { recursive: true });
cpSync(join(SITE, "sample_graph.json"), join(OUT, "assets/sample_graph.json"));
for (const file of ["logo.png", "geist.woff2", "geist-LICENSE.txt", "graph.js"])
  cpSync(join(STUDIO, file), join(OUT, "assets", file));
console.log(`${pages.length} pages in site/dist`);
