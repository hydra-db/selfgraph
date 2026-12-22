import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, relative, resolve, sep } from "node:path";

const SOURCE = /\.(?:[cm]?tsx?|[cm]?jsx?)$/;
const SKIPPED = new Set(["node_modules", "dist", "build", "coverage", "vendor", "target"]);

/**
 * Load the TypeScript compiler from the current directory's node_modules or SelfGraph's typescript/ folder.
 *
 * @return (typeof import("typescript")): the compiler module.
 */
function loadTypeScript() {
  for (const base of [process.cwd(), join(process.cwd(), "typescript")]) {
    try {
      return createRequire(join(base, "package.json"))("typescript");
    } catch {}
  }
  throw new Error("typescript is not installed; run npm ci in typescript/ first");
}

/**
 * List the source files under a directory that the code indexer would read.
 *
 * @param dir (string): the directory being walked.
 * @param out (string[]): receives the absolute file paths.
 * @return (string[]): the file paths.
 */
function sources(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || SKIPPED.has(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) sources(path, out);
    else if (entry.isFile() && SOURCE.test(entry.name) && !/\.d\.[cm]?ts$/.test(entry.name)) out.push(path);
  }
  return out.sort();
}

/**
 * Resolve every call and new expression under a root with the TypeScript type checker.
 *
 * @param ts (typeof import("typescript")): the compiler module.
 * @param root (string): the root directory.
 * @return (object[]): one row per call: its span and the declaration it reaches, or a null target_file.
 */
function resolveCalls(ts, root) {
  const files = sources(root);
  const options = {
    allowJs: true,
    noEmit: true,
    noLib: true,
    skipLibCheck: true,
    allowImportingTsExtensions: true,
    target: ts.ScriptTarget.Latest,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.Preserve,
  };
  const program = ts.createProgram(files, options);
  const checker = program.getTypeChecker();
  const inside = (fileName) => {
    const path = resolve(fileName);
    return path.startsWith(root + sep) && !path.includes(`${sep}node_modules${sep}`);
  };
  const named = (decl) => {
    if (ts.isConstructorDeclaration(decl)) return decl.parent;
    if (ts.isFunctionExpression(decl) || ts.isArrowFunction(decl) || ts.isClassExpression(decl)) {
      const parent = decl.parent;
      if (ts.isVariableDeclaration(parent) || ts.isPropertyDeclaration(parent) || ts.isPropertyAssignment(parent)) {
        return parent;
      }
    }
    return decl;
  };
  const target = (node) => {
    let decl;
    if (!ts.isNewExpression(node)) {
      try {
        decl = checker.getResolvedSignature(node)?.declaration;
      } catch {}
    }
    if (!decl || ts.isJSDocSignature?.(decl)) {
      const callee = ts.isPropertyAccessExpression(node.expression) ? node.expression.name : node.expression;
      let symbol = checker.getSymbolAtLocation(callee);
      if (symbol && symbol.flags & ts.SymbolFlags.Alias) {
        try {
          symbol = checker.getAliasedSymbol(symbol);
        } catch {}
      }
      decl = symbol?.declarations?.[0];
    }
    if (!decl) return null;
    decl = named(decl);
    const name = decl.name;
    if (!name || !(ts.isIdentifier(name) || ts.isPrivateIdentifier(name))) return null;
    const source = decl.getSourceFile();
    if (!inside(source.fileName)) return null;
    const at = source.getLineAndCharacterOfPosition(name.getStart(source));
    return {
      target_file: relative(root, resolve(source.fileName)).split(sep).join("/"),
      target_line: at.line + 1,
      target_column: at.character + 1,
      target_name: name.text,
    };
  };
  const rows = [];
  for (const source of program.getSourceFiles()) {
    if (!inside(source.fileName)) continue;
    const file = relative(root, resolve(source.fileName)).split(sep).join("/");
    const visit = (node) => {
      if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
        const start = source.getLineAndCharacterOfPosition(node.getStart(source));
        const end = source.getLineAndCharacterOfPosition(node.getEnd());
        const found = target(node);
        rows.push({
          file,
          line: start.line + 1,
          column: start.character + 1,
          end_line: end.line + 1,
          end_column: end.character + 1,
          target_file: null,
          ...found,
        });
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return rows;
}

const [rootArg, outArg] = process.argv.slice(2);
if (!rootArg || !outArg) {
  console.error("usage: node benchmarks/code/ts_reference.mjs <root> <out.json>");
  process.exit(2);
}
const ts = loadTypeScript();
const rows = resolveCalls(ts, resolve(rootArg));
writeFileSync(outArg, `${JSON.stringify(rows)}\n`);
console.error(`${rows.length} calls, ${rows.filter((row) => row.target_file).length} resolved inside the root`);
