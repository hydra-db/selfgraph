import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { beforeAll, expect, it } from "vitest";
import { buildCli, runCli, tempDir } from "./helpers.js";

beforeAll(buildCli);

it("names npm install kuzu first in the migrate steps when the kuzu package is missing", () => {
  const home = tempDir("sg-no-kuzu-home-");
  const kuzu = join(home, ".selfgraph", "default.kuzu");
  mkdirSync(join(home, "app", ".git"), { recursive: true });
  mkdirSync(dirname(kuzu));
  writeFileSync(kuzu, "");
  const hooks = pathToFileURL(join(import.meta.dirname, "fixtures/missingPackage.mjs")).href;
  const res = runCli(["entity", "get", "person:ann"], {
    cwd: join(home, "app"),
    env: {
      HOME: home,
      USERPROFILE: home,
      SELFGRAPH_STORE: undefined,
      SELFGRAPH_URI: undefined,
      NODE_OPTIONS: `--import ${hooks}`,
      SG_MISSING_PACKAGE: "kuzu",
    },
  });
  expect([res.code, res.err.split("\n")[0]]).toEqual([
    2,
    "error[store_migration_required]: no store is set, so SelfGraph now uses HydraDB, but this project's graph is " +
      `in the Kuzu file '${kuzu}'; to copy it into HydraDB run npm install kuzu, then selfgraph migrate, then ` +
      "selfgraph install again for the agents you set up, such as selfgraph install claude; or pass --store kuzu " +
      "(or SELFGRAPH_STORE=kuzu); it is the file every project shared in earlier releases, so migrate copies all of " +
      "it into this project, or pass --store hydradb (or SELFGRAPH_STORE=hydradb) to start this project empty",
  ]);
});
