import { expect, it } from "vitest";
import { canonicalEntityId } from "../src/ids.js";
import { entityId, type LLMClient } from "../src/index.js";
import { freshGraphs, KUZU_SPEC } from "./helpers.js";

const graph = freshGraphs(KUZU_SPEC, "symbol_ids");
const languages = ["C++", "C#", "C", "F#"];

it("484 keeps C++, C#, C, F# and Disney+ apart", () => {
  expect([...languages, "F", "Disney+", "Disney", "Notepad++", "Notepad"].map((n) => entityId("Language", n))).toEqual([
    "language:c-plus-plus",
    "language:c-sharp",
    "language:c",
    "language:f-sharp",
    "language:f",
    "language:disney-plus",
    "language:disney",
    "language:notepad-plus-plus",
    "language:notepad",
  ]);
});

it("484 ignores spacing, case and format characters around + and #", () => {
  expect(new Set(["C++", "c ++", "C + +", "C plus plus", "c  PLUS  Plus"].map((n) => entityId("Language", n)))).toEqual(
    new Set(["language:c-plus-plus"]),
  );
  expect(new Set(["C#", "c #", "C Sharp", "C\u200b#"].map((n) => entityId("Language", n)))).toEqual(
    new Set(["language:c-sharp"]),
  );
  expect(entityId("Service", "Disney+")).toBe(entityId("Service", "Disney Plus"));
});

it("484 spells + and # inside and around names", () => {
  expect(["A+B", "a#b", "#1", "+1", "+", "#", "++"].map((n) => entityId("Thing", n))).toEqual([
    "thing:a-plus-b",
    "thing:a-sharp-b",
    "thing:sharp-1",
    "thing:plus-1",
    "thing:plus",
    "thing:sharp",
    "thing:plus-plus",
  ]);
  expect(entityId("Company", "Google+ Inc.")).toBe("company:google-plus");
  expect(entityId("Company", "The Disney+ Co")).toBe("company:disney-plus");
  expect(entityId("Company", "AT&T")).toBe("company:at-t");
  expect(entityId("Person", "Bob \u{1f600}")).toBe("person:bob-\u{1f600}");
  expect(entityId("Thing", "\u{1f600}")).toBe("thing:\u{1f600}");
  expect(entityId("Thing", "\uff0b")).toBe("thing:plus");
});

it("1434 spells a sign minus, % and ! in derived ids", () => {
  const names = ["-5", "5", "\u22125", "-5\u00b0C", "5\u00b0C", "Churn 50%", "Churn 50", "!=", "=", "Yahoo!", "a -1.5"];
  expect(names.map((n) => entityId("Value", n))).toEqual([
    "value:minus-5",
    "value:5",
    "value:minus-5",
    "value:minus-5-\u00b0-c",
    "value:5-\u00b0-c",
    "value:churn-50-percent",
    "value:churn-50",
    "value:bang-=",
    "value:=",
    "value:yahoo-bang",
    "value:a-minus-1-5",
  ]);
  expect(["e-mail", "COVID-19", "5-10", "Wi-Fi 6", "x-5", "- 5"].map((n) => entityId("Value", n))).toEqual([
    "value:e-mail",
    "value:covid-19",
    "value:5-10",
    "value:wi-fi-6",
    "value:x-5",
    "value:5",
  ]);
});

it("1434 keeps inserted names apart that differ by a sign, % or !", async () => {
  const g = graph();
  const pairs = [
    ["-5\u00b0C", "5\u00b0C"],
    ["Churn 50%", "Churn 50"],
    ["!=", "="],
  ];
  const result = await g.insert.facts({ entities: pairs.flat().map((name) => ({ type: "Value", name })) });
  expect(result.warnings).toEqual([]);
  await g.insert.facts({ entities: [{ type: "Value", name: "-7" }] });
  const later = await g.insert.facts({ entities: [{ type: "Value", name: "7" }] });
  expect(later.entities.map((e) => e.id)).toEqual(["value:7"]);
  const stored = (await g.entities.list()).items.map((e) => [e.id, e.name, e.aliases]);
  expect(stored.sort()).toEqual([
    ["value:5-\u00b0-c", "5\u00b0C", []],
    ["value:7", "7", []],
    ["value:=", "=", []],
    ["value:bang-=", "!=", []],
    ["value:churn-50", "Churn 50", []],
    ["value:churn-50-percent", "Churn 50%", []],
    ["value:minus-5-\u00b0-c", "-5\u00b0C", []],
    ["value:minus-7", "-7", []],
  ]);
});

it("861 gives compatibility and case variants of a name one id", () => {
  for (const [a, b] of [
    ["\uff21\uff43\uff4d\uff45 Inc.", "Acme Inc."],
    ["Stra\u00dfe", "STRASSE"],
    ["\u0130stanbul", "istanbul"],
  ]) {
    expect(entityId("Company", a!)).toBe(entityId("Company", b!));
  }
});

it("861 keeps symbol runs as words of a derived id", () => {
  expect(entityId("Person", "\u{1f469}\u200d\u{1f4bb} dev")).toBe("person:\u{1f469}\u{1f4bb}-dev");
  expect(entityId("Person", "\u{1f469}\u200d\u{1f4bb}dev")).toBe("person:\u{1f469}\u{1f4bb}-dev");
  expect(entityId("Person", "dev")).toBe("person:dev");
  expect(entityId("Thing", "$100")).toBe("thing:$-100");
  expect([entityId("Company", "Acme\u2122"), entityId("Company", "ACME\u00ae")]).toEqual([
    "company:acme",
    "company:acme",
  ]);
  expect(canonicalEntityId("Person:Stra\u00dfe")).toBe("person:strasse");
});

it("keeps a dot that starts a word in derived ids, so .NET and NET stay apart, and other dots as before", () => {
  expect(
    [".NET", "NET", ".NET Core", "Microsoft .NET", "(.NET)", ".io", "io", "/.config", ".5", "\u200b.NET"].map((n) =>
      entityId("Language", n),
    ),
  ).toEqual([
    "language:dot-net",
    "language:net",
    "language:dot-net-core",
    "language:microsoft-dot-net",
    "language:dot-net",
    "language:dot-io",
    "language:io",
    "language:dot-config",
    "language:dot-5",
    "language:dot-net",
  ]);
  expect(entityId("Language", ".NET")).toBe(entityId("Language", "Dot NET"));
  expect(
    ["ASP.NET", "Node.js", "v1.2", "1.5", "foo_.net", ". NET", ".-NET", ".", "...", "..NET", "...Then"].map((n) =>
      entityId("Thing", n),
    ),
  ).toEqual([
    "thing:asp-net",
    "thing:node-js",
    "thing:v1-2",
    "thing:1-5",
    "thing:foo_-net",
    "thing:net",
    "thing:net",
    "thing:.",
    "thing:...",
    "thing:net",
    "thing:then",
  ]);
  expect(entityId("Company", "Acme, Inc.")).toBe("company:acme");
});

it("spells a word-leading dot after NFKC, so full-width dots count and ellipses do not", () => {
  expect(
    ["\uff0eNET", "\u2024NET", "\ufe52NET", ".\uff2e\uff25\uff34", "\uff2e\uff25\uff34", "\u2026NET", "\u2025NET"].map(
      (n) => entityId("Language", n),
    ),
  ).toEqual([
    "language:dot-net",
    "language:dot-net",
    "language:dot-net",
    "language:dot-net",
    "language:net",
    "language:net",
    "language:net",
  ]);
  expect(entityId("Thing", "\u33c7.NET")).toBe("thing:co-net");
  expect(entityId("Thing", "\u{1f600}.NET")).toBe("thing:\u{1f600}-dot-net");
  expect(entityId("Thing", "STRASSE .NET")).toBe("thing:strasse-dot-net");
  expect(entityId("Thing", "Stra\u00dfe .NET")).toBe("thing:strasse-dot-net");
});

it("does not read a word after a leading dot as a legal suffix", () => {
  expect(
    [".Co", ".Ltd", ".NET Inc.", "The .Co", "Acme .Co", "Acme Co", "Dot Co"].map((n) => entityId("Company", n)),
  ).toEqual([
    "company:dot-co",
    "company:dot-ltd",
    "company:dot-net",
    "company:dot-co",
    "company:acme-dot-co",
    "company:acme",
    "company:dot",
  ]);
});

it("484 keeps each relation on its own language through insert.facts", async () => {
  const g = graph();
  await g.insert.facts({
    entities: [
      { type: "Person", name: "Ann" },
      { type: "Person", name: "Bob" },
      ...languages.map((name) => ({ type: "Language", name })),
    ],
    relations: [
      { from_entity: "person:ann", type: "USES", to_entity: entityId("Language", "C++") },
      { from_entity: "person:bob", type: "USES", to_entity: entityId("Language", "C#") },
    ],
  });
  const found = Object.fromEntries(
    (await g.entities.list({ type: "Language" })).items.map((e) => [e.id, [e.name, e.aliases]]),
  );
  expect(found).toEqual({
    "language:c-plus-plus": ["C++", []],
    "language:c-sharp": ["C#", []],
    "language:c": ["C", []],
    "language:f-sharp": ["F#", []],
  });
  const used = Object.fromEntries(
    (await g.relations.list({ type: "USES" })).items.map((r) => [r.from_entity, r.to_entity]),
  );
  expect(used).toEqual({ "person:ann": "language:c-plus-plus", "person:bob": "language:c-sharp" });
});

it("484 keeps extracted + and # names as separate entities", async () => {
  const llm: LLMClient = {
    async generate({ output }) {
      const fields = (output as unknown as { shape: Record<string, unknown> }).shape;
      const result =
        "retired" in fields
          ? { retired: [] }
          : "entities" in fields
            ? {
                entities: [
                  ...["C++", "C#", "C"].map((name) => ({ type: "Language", name, aliases: [] })),
                  ...["Ann", "Bob"].map((name) => ({ type: "Person", name, aliases: [] })),
                ],
              }
            : "relations" in fields
              ? {
                  relations: [
                    { from_name: "Ann", type: "USES", to_name: "C++", properties: {}, event_time: null },
                    { from_name: "Bob", type: "USES", to_name: "C#", properties: {}, event_time: null },
                  ],
                }
              : "preferences" in fields
                ? { preferences: [] }
                : { decisions: [] };
      return result as never;
    },
  };
  const g = graph({ llm, extraction: "llm" });
  const result = await g.insert.text("Ann uses C++ and Bob uses C#.");
  const found = Object.fromEntries(
    (await g.entities.list({ type: "Language" })).items.map((e) => [e.id, [e.name, e.aliases]]),
  );
  expect(found).toEqual({
    "language:c-plus-plus": ["C++", []],
    "language:c-sharp": ["C#", []],
    "language:c": ["C", []],
  });
  expect(Object.fromEntries(result.relations.map((r) => [r.from_entity, r.to_entity]))).toEqual({
    "person:ann": "language:c-plus-plus",
    "person:bob": "language:c-sharp",
  });
});
