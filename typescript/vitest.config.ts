import { availableParallelism } from "node:os";

import { defineConfig, type Plugin } from "vitest/config";

export const scmText: Plugin = {
  name: "scm-text",
  transform(code: string, id: string) {
    return id.endsWith(".scm") ? { code: `export default ${JSON.stringify(code)};`, map: null } : null;
  },
};

export default defineConfig({
  plugins: [scmText],
  test: {
    include: ["test/**/*.test.ts"],
    testTimeout: 120_000,
    hookTimeout: 120_000,
    retry: 2,
    fileParallelism: true,
    pool: "forks",
    maxWorkers: Math.min(4, availableParallelism()),
    isolate: true,
    globalSetup: ["./test/globalSetup.ts"],
    setupFiles: ["./test/ownDatabase.ts", "./test/testParts.ts"],
    env: { DO_NOT_TRACK: "1" },
  },
});
