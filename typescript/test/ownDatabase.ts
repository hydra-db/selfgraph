const DEFAULTS = {
  SG_NEO4J_URI: "bolt://127.0.0.1:7687",
  SG_MEMGRAPH_URI: "bolt://127.0.0.1:7688",
  SG_FALKOR_PORT: "6380",
  SG_HYDRADB_URI: "bolt://127.0.0.1:17688",
};

if (process.env.SELFGRAPH_TEST_DATABASES) {
  const offset = Number(process.env.VITEST_POOL_ID) - 1;
  for (const [name, fallback] of Object.entries(DEFAULTS)) {
    process.env[name] = (process.env[name] || fallback).replace(/\d+$/, (port) => String(Number(port) + offset));
  }
}
