import { describe, expect, it } from "vitest";

import { DefaultResolver, EntityInput, entityId } from "../src/index.js";
import { storedEntity } from "./helpers.js";

type Row = [string, string, string[], string, string[]];

const SEPARATE: Row[] = [
  ["Person", "John Smith", ["John"], "John Carter", ["John"]],
  ["Person", "Barack Obama", ["Obama"], "Michelle Obama", ["Obama"]],
  ["Organization", "Global Ventures", ["Global"], "Global Foods", ["Global"]],
  ["Organization", "Apple", ["AI"], "Anthropic", ["AI"]],
  ["Organization", "Acme Holdings", ["Inc"], "Zenith Labs", ["Inc"]],
  ["Organization", "Acme Ltd", ["2024"], "Zenith Labs", ["2024"]],
  ["Organization", "Acme", ["Corp"], "Zenith", ["corp"]],
  ["Person", "Adam Smith", ["Mr. Smith"], "Will Smith", ["Mr. Smith"]],
  ["Person", "Adam Smith", ["Dr. Smith"], "Will Smith", ["Dr. Smith"]],
  ["Organization", "United States", ["US"], "U.S. Steel", ["US"]],
  ["Organization", "American Airlines", ["AA"], "Alcoholics Anonymous", ["AA"]],
  ["Organization", "Associated Press", ["AP"], "Advanced Placement", ["AP"]],
  ["Person", "John Smith", ["John"], "John Carter", ["John."]],
  ["Person", "John Smith", ["John"], "Jon Carter", ["Jon"]],
  ["Person", "Barack Obama", ["Obama"], "Michelle Obama", ["Obama."]],
  ["Organization", "Global Ventures", ["Global"], "Global Foods", ["Global."]],
];

const MERGE: Row[] = [
  ["Person", "Barack Obama", ["President Obama"], "Barack H. Obama", ["President Obama"]],
  ["Person", "Barack Obama", ["Obama"], "Barack H. Obama", ["Obama"]],
  ["Organization", "International Business Machines", ["IBM"], "IBM Corp", ["IBM"]],
  ["Organization", "Acme", ["Big Acme"], "Zenith", ["Big Acme"]],
  ["Person", "Obama", [], "Barack Obama", ["Obama"]],
  ["Person", "Robert", ["Bob"], "Bob", []],
  ["Location", "United States", ["US"], "United States of America", ["US"]],
  ["Organization", "United Nations", ["UN"], "U.N.", ["UN"]],
];

const scored = ([type, name, aliases, other, otherAliases]: Row, fuzzy = false) => {
  const resolver = new DefaultResolver({ fuzzy });
  const stored = (n: string, a: string[]) => storedEntity({ id: entityId(type, n), type, name: n, aliases: a });
  return [
    resolver.score(EntityInput.parse({ type, name, aliases }), stored(other, otherAliases)),
    resolver.score(EntityInput.parse({ type, name: other, aliases: otherAliases }), stored(name, aliases)),
  ];
};

describe("shared alias merging (#1501)", () => {
  it("still merges a shared alias that is specific to both names while keeping the generic rows apart", () => {
    for (const row of MERGE) {
      const [forward, reverse] = scored(row);
      expect(forward?.[1], row.join("|")).toBe("alias");
      expect(reverse, row.join("|")).not.toBeNull();
    }
    for (const row of SEPARATE) expect(scored(row), row.join("|")).toEqual([null, null]);
  });
});
