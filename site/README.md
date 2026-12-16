# Docs site

Renders `docs/*.md` into a static site in the Studio theme. The Markdown stays the only source.

```bash
cd site && npm install && npm start   # http://127.0.0.1:4750
```

`npm run build` writes `site/dist`, which any static host can serve from any path. It fails on a link to a missing page or heading, and on a docs page that `nav.mjs` does not list. The home page graph is `sample_graph.json`; `python site/sample_graph.py` rebuilds it from the agent benchmark's facts. The graph drawing, font, and logo come from `src/selfgraph/studio/static`.
