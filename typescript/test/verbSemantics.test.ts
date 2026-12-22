import { expect, it } from "vitest";
import { TOOLS } from "../src/mcp.js";

it("write tool descriptions name semantics", () => {
  for (const name of ["upsert_text", "upsert_facts"])
    expect(TOOLS.find((t) => t.name === name)?.description).toContain("upsert");
  for (const name of ["create_relation", "create_preference", "create_decision"]) {
    expect(TOOLS.find((t) => t.name === name)?.description).toContain("fail if");
    expect(TOOLS.find((t) => t.name === name)?.description).toContain("insert_facts");
  }
});
