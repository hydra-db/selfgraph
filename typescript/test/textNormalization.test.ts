import { expect, it } from "vitest";
import { freshGraphs, KUZU_SPEC } from "./helpers.js";

const open = freshGraphs(KUZU_SPEC, "normalization");

it.each(
  ["μαΐου", "αΰπνία"].flatMap((name) =>
    ["NFC", "NFD"].flatMap((form) => [false, true].map((uppercaseStored) => ({ name, form, uppercaseStored }))),
  ),
)("retrieves Greek casefold $name $form $uppercaseStored", async ({ name, form, uppercaseStored }) => {
  const graph = open();
  const stored = (uppercaseStored ? name.toUpperCase() : name).normalize(form);
  const query = (uppercaseStored ? name : name.toUpperCase()).normalize(form);
  const entity = await graph.entities.create(stored, "Word");
  expect((await graph.retrieve(query)).seeds.map((seed) => seed.id)).toEqual([entity.id]);
});
