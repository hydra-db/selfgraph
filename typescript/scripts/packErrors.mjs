/** Copy docs/errors.md into the package with its links to other pages pointing at the docs of this release. */
import { readFileSync, writeFileSync } from "node:fs";

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const ref = version.includes("-dev") ? "main" : `ts-v${version}`;
const text = readFileSync(new URL("../../docs/errors.md", import.meta.url), "utf8");
writeFileSync(
  new URL("../errors.md", import.meta.url),
  text.replace(/\]\(([\w-]+\.md)/g, `](https://github.com/hydra-db/selfgraph/blob/${ref}/docs/$1`),
);
