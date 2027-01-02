import { createRequire } from "node:module";
import { expect, it } from "vitest";
import { LANGUAGES, tables } from "../src/code/languages.js";
import { available, parseFile } from "../src/code/parse.js";
import { QUERIES } from "../src/code/queries.js";

const requireFrom = createRequire(import.meta.url);

it("loads and compiles the resolution queries of every language that names them", async () => {
  for (const language of LANGUAGES.keys()) {
    const names = tables(language).resolve?.queries ?? [];
    if (!names.length || !available(language)) continue;
    for (const name of names) {
      const slash = name.indexOf("/");
      if (slash < 0) expect(QUERIES[name], `${language} ${name}`).toBeTypeOf("string");
      else {
        const npm = LANGUAGES.get(name.slice(0, slash))!.grammar!.npm;
        expect(() => requireFrom.resolve(`${npm}/queries/${name.slice(slash + 1)}`)).not.toThrow();
      }
    }
    const model = await parseFile({ root: 0, path: "m", source_id: "m", language, text: "" });
    expect(model.bindings, language).toEqual([]);
  }
});
