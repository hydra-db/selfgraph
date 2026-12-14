import { readFileSync } from "node:fs";
import ts from "typescript";
import { expect, it } from "vitest";

const MODELS = new URL("../src/models.ts", import.meta.url);

/**
 * List the fields without JSDoc in an interface and every models.ts interface its fields reference.
 *
 * @param root (string): the interface to start from.
 * @return (string[]): one Interface.field entry per field without JSDoc.
 */
const undocumented = (root: string): string[] => {
  const file = ts.createSourceFile("models.ts", readFileSync(MODELS, "utf8"), ts.ScriptTarget.Latest, true);
  const interfaces = new Map(
    file.statements.filter(ts.isInterfaceDeclaration).map((node) => [node.name.text, node] as const),
  );
  const missing: string[] = [];
  const queue = [root];
  const seen = new Set(queue);
  for (const name of queue) {
    for (const member of interfaces.get(name)?.members ?? []) {
      if (!ts.isPropertySignature(member) || !member.type) continue;
      if (ts.getJSDocCommentsAndTags(member).length === 0) missing.push(`${name}.${member.name.getText(file)}`);
      const visit = (node: ts.Node): void => {
        const ref = ts.isTypeReferenceNode(node) ? node.typeName.getText(file) : "";
        if (interfaces.has(ref) && !seen.has(ref)) {
          seen.add(ref);
          queue.push(ref);
        }
        ts.forEachChild(node, visit);
      };
      visit(member.type);
    }
  }
  return missing;
};

it("documents every InsertResult field and nested result field with JSDoc from the Python descriptions", () => {
  expect(undocumented("InsertResult")).toEqual([]);
});
