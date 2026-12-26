import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, test } from "vitest";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const ENTRIES = ["src/index.ts", "src/mcp.ts", "src/testing.ts"];
const FLAGS = ts.TypeFormatFlags.NoTruncation;
const HIDDEN = ts.ModifierFlags.Private | ts.ModifierFlags.Protected;

/**
 * Write the public members of a class instance, interface, or object type, one line each.
 *
 * @param checker (ts.TypeChecker): the checker.
 * @param type (ts.Type): the type.
 * @param at (ts.Node): where to read member types.
 * @return (string[]): one indented line per member, such as "  .name?: string".
 */
function members(checker: ts.TypeChecker, type: ts.Type, at: ts.Node): string[] {
  return checker.getPropertiesOfType(type).flatMap((p) => {
    const decl = p.valueDeclaration;
    if (p.name.startsWith("#") || p.name.startsWith("_") || (decl && ts.getCombinedModifierFlags(decl) & HIDDEN)) {
      return [];
    }
    const optional = p.flags & ts.SymbolFlags.Optional ? "?" : "";
    return [
      `  .${p.name}${optional}: ${checker.typeToString(checker.getTypeOfSymbolAtLocation(p, at), undefined, FLAGS)}`,
    ];
  });
}

/**
 * Sort symbols by name, by code unit, the same on every machine.
 *
 * @param symbols (ts.Symbol[]): the symbols.
 * @return (ts.Symbol[]): a sorted copy.
 */
function sorted(symbols: ts.Symbol[]): ts.Symbol[] {
  return [...symbols].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * Write one exported name: a class with its constructor and members, a function's signatures, a type's members or body, or a constant's type.
 *
 * @param checker (ts.TypeChecker): the checker.
 * @param entry (string): the entry point that exports it.
 * @param exported (ts.Symbol): the exported symbol.
 * @return (string[]): the lines.
 */
function describe(checker: ts.TypeChecker, entry: string, exported: ts.Symbol): string[] {
  const sym = exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported;
  const at = sym.declarations?.[0] as ts.Node;
  const head = `${entry} ${exported.name}`;
  if (sym.flags & ts.SymbolFlags.Class) {
    const ctors = checker.getTypeOfSymbolAtLocation(sym, at).getConstructSignatures();
    return [
      `${head}: class`,
      ...ctors.map((s) => `  new${checker.signatureToString(s, undefined, FLAGS)}`),
      ...members(checker, checker.getDeclaredTypeOfSymbol(sym), at),
    ];
  }
  if (sym.flags & ts.SymbolFlags.Function) {
    const sigs = checker.getTypeOfSymbolAtLocation(sym, at).getCallSignatures();
    return sigs.map((s) => `${head}${checker.signatureToString(s, undefined, FLAGS)}`);
  }
  if (sym.flags & (ts.SymbolFlags.Interface | ts.SymbolFlags.TypeAlias)) {
    const type = checker.getDeclaredTypeOfSymbol(sym);
    if (ts.isInterfaceDeclaration(at) || (ts.isTypeAliasDeclaration(at) && ts.isTypeLiteralNode(at.type))) {
      return [`type ${head}`, ...members(checker, type, at)];
    }
    return [`type ${head} = ${checker.typeToString(type, undefined, FLAGS | ts.TypeFormatFlags.InTypeAlias)}`];
  }
  if (sym.flags & ts.SymbolFlags.ValueModule) {
    return [`${head}: namespace`, ...sorted(checker.getExportsOfModule(sym)).map((e) => `  .${e.name}`)];
  }
  return [`${head}: ${checker.typeToString(checker.getTypeOfSymbolAtLocation(sym, at))}`];
}

/**
 * Write the public API of every package entry point, one line per exported name or member.
 *
 * @return (string): the record.
 */
function surface(): string {
  const config = ts.getParsedCommandLineOfConfigFile(`${ROOT}tsconfig.json`, undefined, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: () => undefined,
  });
  const program = ts.createProgram(
    ENTRIES.map((e) => `${ROOT}${e}`),
    { ...config?.options, noEmit: true },
  );
  const checker = program.getTypeChecker();
  return `${ENTRIES.flatMap((entry) => {
    const file = program.getSourceFile(`${ROOT}${entry}`) as ts.SourceFile;
    const exports = checker.getExportsOfModule(checker.getSymbolAtLocation(file) as ts.Symbol);
    return sorted(exports).flatMap((e) => describe(checker, entry, e));
  }).join("\n")}\n`;
}

test("the recorded public API matches every entry point; rerun with UPDATE_API_RECORD=1 after a deliberate change", () => {
  const record = `${ROOT}test/fixtures/api.txt`;
  const text = surface();
  if (process.env.UPDATE_API_RECORD) writeFileSync(record, text);
  expect(text).toBe(readFileSync(record, "utf8"));
});
