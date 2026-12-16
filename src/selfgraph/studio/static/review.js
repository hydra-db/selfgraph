const asideKey = () => ["selfgraph-studio-aside", S.meta.project, S.meta.namespace].join(":");
const caseMark = (c) => [c.key, ...c.rels.map((r) => r.id).sort()].join("#");

function setAside() {
  return new Set(JSON.parse(localStorage.getItem(asideKey()) || "[]"));
}

/** A dismissal covers exactly the facts it was made for, so a new rival raises the case again. */
function dismissCase(c, dismissed) {
  const marks = setAside();
  if (dismissed) marks.add(caseMark(c));
  else marks.delete(caseMark(c));
  localStorage.setItem(asideKey(), JSON.stringify([...marks]));
  listTasks();
}

/** What can make an answer unsafe without two facts disagreeing. */
const HEALTH = [
  {
    key: "unsourced",
    name: "Facts with no source",
    count: (n) => plural(n, "fact") + " an agent cannot cite",
    ask: "Find where each was stated and save it again with insert_text, a source_id, and the fact. If you cannot find a source, tell me.",
    find: () => S.live.filter((r) => !ev(r.id).length),
    show: (r) => fact(r),
    line: (r) => `${r.from_entity} ${r.type} ${r.to_entity}, id ${r.id}`,
  },
  {
    key: "stale",
    name: "Decisions on old facts",
    count: (n) => plural(n, "decision") + " based on a fact that is no longer true",
    ask: "Tell me whether each decision still holds now that the fact under it changed.",
    find: () => {
      const held = new Set([...S.live, ...S.code].map((r) => r.id));
      return S.decisions.filter((d) => d.status !== "reversed" && d.steps.some((s) => !held.has(s.relation_id)));
    },
    show: (d) => decisionRow(d),
    line: (d) => `${d.title}, id ${d.id}`,
  },
  {
    key: "unknown",
    name: "Names never described",
    count: (n) => plural(n, "entity", "entities") + " a fact names but nothing saved",
    ask: "Save each with insert_facts: its id, type, and name.",
    find: () => Object.values(S.ents).filter((e) => e.placeholder && !isCode(e.id)),
    show: (e) => A([div("", h("b", {}, e.name), sub(e.type)), icon("right", 15)], url("entity", e.id), "task"),
    line: (e) => e.id,
  },
  {
    key: "unread",
    name: "Sources with no facts",
    count: (n) => plural(n, "source") + " stored, and nothing in them became a fact",
    get ask() {
      return KEEP;
    },
    find: () => {
      const cited = new Set(S.versions.filter((v) => S.ents["file:" + v.source_id]).map((v) => v.id));
      for (const x of [...S.rels, ...S.decisions, ...S.preferences])
        for (const e of ev(x.id)) cited.add(e.source_version);
      const newest = new Map([...S.versions].reverse().map((v) => [v.source_id, v]));
      return [...newest.values()].filter((v) => !cited.has(v.id) && !/^(git-)?commit:/.test(v.source_id));
    },
    show: (v) =>
      A([div("", h("b", {}, v.source_id), sub(headline(v))), icon("right", 15)], url("source", v.id), "task"),
    line: (v) => withText(v),
  },
];

function healthView(key) {
  const c = HEALTH.find((x) => x.key === key);
  const found = c?.find() || [];
  if (!found.length) return V.append(title("Nothing to fix"), A("Return to review", "#/review"));
  const brief = () =>
    [`${c.name} in ${graphName()}:`, found.map((x) => "- " + c.line(x)).join("\n"), c.ask].join("\n\n");
  V.append(
    title(c.name, copier("Copy for agent", brief)),
    p(c.count(found.length) + "."),
    div("tasks", ...found.map(c.show)),
  );
}

function listTasks() {
  const marks = setAside();
  const found = conflicts().map((c) => ({ ...c, limited: Boolean(limitedSides(c.type)) }));
  S.aside = found.filter((c) => !c.limited && marks.has(caseMark(c)));
  S.cases = found.filter((c) => !S.aside.includes(c)).sort((a, b) => b.limited - a.limited);
  S.tasks = [
    ...S.cases.map((c) => caseURL(c)),
    ...HEALTH.filter((c) => c.find().length).map((c) => url("health", c.key)),
    ...(S.flags.length ? [url("noise")] : []),
    ...(S.merges.length ? [url("merges")] : []),
  ];
}

/** The fact as a sentence with the disputed end left open. */
function claim(c, gap) {
  const subject = h("b", {}, ent(c.subject).name);
  return c.side === "from" ? [subject, " ", words(c.type), " ", gap] : [gap, " ", words(c.type), " ", subject];
}

function paintReview() {
  const rivals = S.cases.flatMap((c) => c.rels);
  if (rivals.length) paintSubset(rivals, "In conflict");
  else paintAll();
}

function review() {
  const row = (to, head, detail) => A([div("", div("claim", head), sub(detail)), icon("right", 15)], to, "task");
  const caseRow = (c) => {
    const gap = () => h("span", { class: "blank" });
    const pick = (r) =>
      B(
        [h("b", {}, val(c, r)), sub("since " + day(begins(r)))],
        () => {
          if (writable()) chosen = r.id;
          jump(caseURL(c));
        },
        "rival",
      );
    const el = div(
      "case",
      A([div("claim", claim(c, gap())), icon("right", 15)], caseURL(c)),
      div("rivals", ...[...c.rels].reverse().map(pick)),
    );
    const ends = [c.subject, ...c.rels.map((r) => other(c, r))];
    lightOnRest(el, ends);
    return el;
  };
  const group = (name, why, rows) =>
    rows.length ? div("tasks", bar(name, sub(rows.length)), why && p(why), ...rows) : null;
  const groups = [
    group("Over a schema limit", "Only one of these can be true now.", S.cases.filter((c) => c.limited).map(caseRow)),
    group(
      "Possibly out of date",
      "A guess. The schema sets no limit here.",
      S.cases.filter((c) => !c.limited).map(caseRow),
    ),
    group("Cleanup", "", [
      ...HEALTH.map((c) => [c, c.find().length])
        .filter(([, n]) => n)
        .map(([c, n]) => row(url("health", c.key), h("b", {}, c.name), c.count(n))),
      ...(S.flags.length
        ? [row(url("noise"), h("b", {}, "Suspect words"), plural(S.flags.length, "word") + " stored as entities")]
        : []),
      ...(S.merges.length
        ? [
            row(
              url("merges"),
              h("b", {}, "Automatic merges"),
              plural(S.merges.length, "pair") + " joined as one entity",
            ),
          ]
        : []),
    ]),
  ].filter(Boolean);
  V.append(
    title(
      S.tasks.length ? S.tasks.length + " to check" : "Nothing to check",
      S.cases.length > 0 && copier("Copy for agent", () => handoff(S.cases)),
    ),
    ...(groups.length ? groups : [A("See what changed", "#/writes")]),
  );
  if (S.aside.length)
    V.append(
      fold(
        plural(S.aside.length, "case") + " marked as not a conflict",
        ...S.aside.map((c) =>
          div(
            "aside",
            div("", div("claim", claim(c, "…")), sub(c.rels.map((r) => val(c, r)).join(" and "))),
            B(
              "Check again",
              () => {
                dismissCase(c, false);
                render();
              },
              "btn",
            ),
          ),
        ),
      ),
    );
}

function advance(from) {
  const to = S.tasks[Math.min(from, S.tasks.length - 1)] || "#/review";
  if (location.hash === to) return;
  keepNotice = true;
  location.hash = to;
}

function resolve(c) {
  if (!c) return V.append(title("Already settled"), A("Return to review", "#/review"));
  const place = S.tasks.indexOf(caseURL(c));
  const preview = $("#base");
  const gap = h("span", { class: "gap" }, "?");
  const cards = new Map();
  function stage(r) {
    chosen = r.id;
    selectPath(r.id);
    gap.textContent = val(c, r);
    gap.classList.add("filled");
    const rest = c.rels.filter((x) => x !== r);
    const retired = rest.filter((x) => begins(x) < begins(r));
    const wrong = rest.filter((x) => begins(x) >= begins(r));
    const fate = (x) => {
      if (x === r) return ["keep", "check", "Stays, certified by " + S.meta.person];
      if (retired.includes(x)) return ["retire", "clock", `Retired. True until ${day(begins(r))}`];
      return ["drop", "close", "Deleted. Not older than the one you keep"];
    };
    for (const [x, card] of cards) {
      const [kind, glyph, text] = fate(x);
      card.dataset.fate = kind;
      card.querySelector(".fate").replaceChildren(icon(glyph, 15), text);
    }
    const commit = () =>
      confirmChange(
        "Apply this change?",
        [
          ...c.rels.map((x) => {
            const [kind, glyph, text] = fate(x);
            return div("delta " + kind, icon(glyph), div("", h("strong", {}, val(c, x)), sub(text)));
          }),
          wrong.length > 0 &&
            p("Deleting also removes its evidence and any decision that uses it as a step. This cannot be undone."),
        ],
        wrong.length ? `Keep one, delete ${wrong.length}` : "Keep one, retire the rest",
        async (write) => {
          await write("certify_relation", { id: r.id, by: S.meta.person });
          for (const x of wrong) await write("delete_relation", { id: x.id });
          if (retired.length) await write("insert_facts", restated(c, r));
        },
        async () => {
          if (
            !S.live.find((x) => x.id === r.id && x.certified_by) ||
            S.live.some((x) => rest.some((y) => x.id === y.id))
          )
            throw Error("Could not verify the resolution");
          advance(place);
          return `Settled: ${plain(r)}.`;
        },
        wrong.length > 0,
      );
    preview.replaceChildren(
      sub(
        "Keep 1",
        retired.length > 0 && `, retire ${retired.length}`,
        wrong.length > 0 && h("span", { class: "drop" }, `, delete ${wrong.length}`),
      ),
      B(["Apply", icon("arrow")], commit, "primary"),
    );
  }
  const options = div("choices");
  V.append(
    h("h1", { class: "question" }, claim(c, gap)),
    div(
      "handoff",
      p("Which is true now?"),
      copier("Copy for agent", () => handoff([c])),
    ),
    options,
  );
  for (const r of c.rels) {
    const e = ev(r.id)[0],
      v = src(e?.source_version),
      d = decision(r),
      quote = e?.quote || "",
      text = excerpt(S.texts[v?.id], quote) || passage(r) || "No passage was saved.";
    const inp = h("input", {
      type: "radio",
      name: "keep",
      value: r.id,
      "aria-label": val(c, r),
      checked: chosen === r.id,
      disabled: !writable(),
      onchange: () => stage(r),
    });
    const newest = r === c.rels[0] && begins(r).slice(0, 10) !== begins(c.rels[1]).slice(0, 10);
    const card = div(
      "choice",
      h(
        "label",
        {},
        inp,
        div("reading", val(c, r)),
        newest && h("span", { class: "tag" }, "Newest"),
        sub("since " + day(begins(r))),
      ),
      p(mark(text, quote)),
      d ? div("reason", icon("layers", 15), div("", d.rationale || d.title)) : null,
      e
        ? B(
            [icon("reader", 15), e.source_id.replace(/^note:/, ""), icon("expand", 13)],
            () => readSource(v, quote),
            "read-note",
          )
        : sub("No source available"),
      div("fate"),
    );
    card.onclick = (evt) => {
      if (!evt.target.closest("label,a,button") && !window.getSelection().toString()) inp.click();
    };
    cards.set(r, card);
    options.append(card);
  }
  V.append(
    div(
      "more",
      A("Open " + ent(c.subject).name, url("entity", c.subject)),
      !c.limited &&
        B(
          c.rels.length === 2 ? "Not a conflict, both are true" : "Not a conflict, all are true",
          () => {
            dismissCase(c, true);
            notify("Hidden in this browser. The graph is unchanged.");
            advance(place);
          },
          "text",
        ),
    ),
  );
  const picked = c.rels.find((r) => r.id === chosen);
  if (picked) stage(picked);
  else preview.replaceChildren(sub(writable() ? "Pick the true one." : "Studio is read-only."));
}
