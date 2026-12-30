import { expect, it } from "vitest";
import { available } from "../src/code/parse.js";

it("reports which grammars are installed", () => {
  expect(available("python")).toBe(true);
  expect(available("swift")).toBe(false);
});
