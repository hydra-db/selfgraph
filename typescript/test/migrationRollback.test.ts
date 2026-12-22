import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { copyGraph } from "../src/cli.js";
import { SelfGraph, SQLiteStore } from "../src/index.js";
import { tempDir } from "./helpers.js";

const sqlite = process.getBuiltinModule?.("node:sqlite");

/** Seed one namespace in the migration source. */
async function create(path: string, namespace: string, name: string): Promise<void> {
  const graph = new SelfGraph(new SQLiteStore(path), { namespace });
  try {
    await graph.entities.create(name, "Person");
    if (namespace === "a") {
      await graph.entities.create("Owner", "Person");
      await graph.preferences.create("person:owner", "friend", "person:imported");
    }
  } finally {
    await graph.close();
  }
}

describe.skipIf(!sqlite)("migration rollback", () => {
  for (const names of [["b"], ["a", "b"]]) {
    const dir = tempDir("selfgraph-rollback-");
    it(`preserves concurrent writes across ${names.length} namespace(s)`, async () => {
      const source = join(dir, "source.sqlite");
      const target = join(dir, "target.sqlite");
      for (const ns of names) await create(source, ns, "Imported");
      const reader = new SQLiteStore(source);
      const original = reader.matchNodes.bind(reader);
      reader.matchNodes = async (ns, label, options) => {
        if (ns === "b") {
          reader.matchNodes = original;
          for (const namespace of names) {
            const other = new SelfGraph(new SQLiteStore(target), { namespace });
            try {
              const before = (await other.entities.list()).items.map((entity) => entity.name);
              expect(before.sort()).toEqual(namespace === "a" ? ["Imported", "Owner"] : []);
              await other.entities.create("Independent", "Person");
              if (namespace === "a") {
                await other.preferences.create("person:owner", "friend", "person:independent");
              }
            } finally {
              await other.close();
            }
          }
        }
        return original(ns, label, options);
      };
      await expect(copyGraph(reader, new SQLiteStore(target), target, "hint", undefined, true)).rejects.toThrow(
        "already holds data",
      );
      for (const namespace of names) {
        const graph = new SelfGraph(new SQLiteStore(target), { namespace });
        try {
          const remaining = (await graph.entities.list()).items.map((entity) => entity.name);
          expect(remaining.sort()).toEqual(namespace === "a" ? ["Independent", "Owner"] : ["Independent"]);
          if (namespace === "a") {
            const edges = (await graph.exportSnapshot()).filter((row) => row.kind === "edge");
            const owner = edges.find((row) => row.type === "HAS_PROFILE");
            expect(owner?.from_id).toBe("person:owner");
            const kept = edges.some((row) => row.from_id === owner?.to_id && row.to_id === "person:independent");
            expect(kept).toBe(true);
          }
        } finally {
          await graph.close();
        }
      }
    });
  }
});
