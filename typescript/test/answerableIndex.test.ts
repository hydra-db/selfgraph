import { expect, it } from "vitest";
import { forEachStore, freshGraphs } from "./helpers.js";

type Method = (...args: unknown[]) => unknown;

await forEachStore("checkAnswerable answer index", (spec) => {
  const open = freshGraphs(spec, "ansindex");

  it.skipIf(spec.name === "sqlite")("reads the namespace once per write", async () => {
    const g = open({ resolver: "exact" });
    const people = Array.from({ length: 400 }, (_, i) => ({ name: `Person ${i}`, type: "Person" }));
    const knows = Array.from({ length: 45 }, (_, i) => ({
      from_entity: `person:person-${i * 9}`,
      type: "KNOWS",
      to_entity: "company:acme",
    }));
    await g.insert.facts({ entities: [...people, { name: "Acme", type: "Company" }], relations: knows });
    const store = g.store as unknown as Record<string, Method | undefined>;
    const scans: string[] = [];
    const scanning: Record<string, (args: unknown[]) => boolean> = {
      iterNodes: (args) => args[1] === "Entity",
      matchNodes: (args) => args[1] === "Entity" && "id_gt" in ((args[2] as object | undefined) ?? {}),
      iterEdges: () => true,
      matchEdges: (args) => {
        const options = args[1] as Record<string, unknown>;
        const narrowed = ["from_id", "to_id", "from_in", "to_in"].some((key) => options[key] != null);
        return options.from_label === "Entity" && options.to_label === "Entity" && !narrowed;
      },
    };
    for (const [method, scanned] of Object.entries(scanning)) {
      const original = store[method]?.bind(g.store);
      if (original === undefined) continue;
      store[method] = (...args: unknown[]) => {
        if (scanned(args)) scans.push(method);
        return original(...args);
      };
    }
    expect((await g.checkAnswerable("Where does Zorblax work?")).verdict).toBe("not_answerable");
    const first = scans.length;
    expect(first).toBeGreaterThan(0);
    expect((await g.checkAnswerable("Does Person 9 know Acme?")).verdict).toBe("answerable");
    expect((await g.checkAnswerable("Does Person 10 know Acme?")).verdict).toBe("uncertain");
    expect(scans).toHaveLength(first);
    await g.insert.facts({ entities: [{ name: "Zorblax", type: "Person" }] });
    expect((await g.checkAnswerable("Where does Zorblax work?")).verdict).toBe("partial");
    expect(scans).toHaveLength(2 * first);
  });
});
