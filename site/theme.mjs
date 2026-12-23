const token = (scope, foreground, fontStyle) => ({ scope, settings: { foreground, fontStyle } });

const PLAIN = "#2c2c2a";
const QUIET = "#6b6b67";
const KEYWORD = "#a8380c";
const STRING = "#12664f";
const CALL = "#24558f";
const TYPE = "#6b3d99";
const VALUE = "#855300";

export const INK = {
  name: "ink",
  type: "light",
  fg: PLAIN,
  bg: "#f7f7f5",
  settings: [
    { settings: { foreground: PLAIN, background: "#f7f7f5" } },
    token(["comment", "punctuation.definition.comment", "string.quoted.docstring"], QUIET),
    token(["keyword.operator", "punctuation", "meta.brace"], QUIET),
    token(["string", "punctuation.definition.string"], STRING),
    token(
      ["keyword", "storage", "keyword.operator.logical.python", "keyword.operator.new", "keyword.operator.expression"],
      KEYWORD,
    ),
    token(["constant.numeric", "constant.language", "constant.character", "constant.other"], VALUE),
    token(
      ["entity.name.function", "entity.name.command", "support.function", "meta.function-call.generic"],
      CALL,
    ),
    token(["support.type.property-name", "meta.object-literal.key", "variable.parameter.function-call"], CALL),
    token(["entity.name.type", "entity.name.class", "support.class", "support.type"], TYPE),
    token(["variable.other.normal.shell", "punctuation.definition.variable.shell"], TYPE),
    token(["string.unquoted.argument.shell", "meta.template.expression"], PLAIN),
    token(["punctuation.definition.string.template", "constant.other.placeholder"], STRING),
  ],
};

/** Colours a called class as a type, since the grammars scope `Store()` like any other call. */
export const calledClasses = {
  span(node) {
    const [text] = node.children;
    if (/^\s*[A-Z]\w*[a-z]\w*$/.test(text?.value) && node.properties.style?.toLowerCase().includes(CALL))
      node.properties.style = `color:${TYPE}`;
  },
};

/** Class names outside a call, which the Python and TypeScript grammars leave unmarked. */
const classes = (lang, root) => ({
  name: `${lang}-classes`,
  scopeName: `${lang}.classes`,
  injectTo: [root],
  injectionSelector: `L:${root} -string -comment`,
  patterns: [{ match: "\\b[A-Z][A-Z]*[a-z]\\w*\\b(?!\\s*(?:\\(|=(?!=)))", name: "entity.name.type.class" }],
});

const DOCKER_PARTS = {
  name: "dockerfile-parts",
  scopeName: "dockerfile.parts",
  injectTo: ["source.dockerfile"],
  injectionSelector: "L:source.dockerfile -string -comment",
  patterns: [
    { match: "(?<=\\s)--?[a-zA-Z][\\w-]*", name: "constant.other.option" },
    { match: "\\$\\{?\\w+\\}?", name: "variable.other.normal.shell" },
  ],
};

/** What SelfGraph prints: retrieve's context lines, errors, and ids. */
const OUTPUT = {
  name: "selfgraph",
  scopeName: "text.selfgraph",
  patterns: [
    { match: "^(SOURCE)\\b(.*)$", captures: { 1: { name: "keyword" }, 2: { name: "string" } } },
    { match: "^GRAPH\\b", name: "keyword" },
    { match: "^(error)(\\[)(\\w+)(\\])", captures: { 1: { name: "keyword" }, 3: { name: "constant.other" } } },
    { match: "^(command|hint|docs|agent guide|selfgraph mcp)(:)", captures: { 1: { name: "support.type.property-name" } } },
    {
      match: "(-\\[)([A-Z_]+)(\\]->)",
      captures: { 1: { name: "punctuation" }, 2: { name: "entity.name.function" }, 3: { name: "punctuation" } },
    },
    { match: "\\[(?:certified|conflict|unsourced)\\]|\\(via hub\\)|#\\d+", name: "constant.other" },
    { match: "(\\[)([A-Z]\\w*)(\\])", captures: { 2: { name: "entity.name.type" } } },
    { match: "https?://[^\\s;]+|'[^'\\n]*'", name: "string" },
    { match: "\\b[a-z]+:[a-z0-9]+(?:-[a-z0-9]+)*\\b", name: "entity.name.type" },
    { match: "(\\w+)(=)([^,}]+)", captures: { 1: { name: "support.type.property-name" }, 3: { name: "string" } } },
    { match: "\\|", name: "punctuation" },
  ],
};

export const LANGUAGES = [
  "python",
  "typescript",
  "javascript",
  "bash",
  "json",
  "sql",
  "dockerfile",
  OUTPUT,
  DOCKER_PARTS,
  classes("python", "source.python"),
  classes("typescript", "source.ts"),
];
