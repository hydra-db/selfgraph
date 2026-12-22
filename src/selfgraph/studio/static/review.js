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
    peek: (r) => ent(r.from_entity).name,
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
    peek: (d) => d.title,
    line: (d) => `${d.title}, id ${d.id}`,
  },
  {
    key: "unknown",
    name: "Names never described",
    count: (n) => plural(n, "entity", "entities") + " a fact names but nothing saved",
    ask: "Save each with insert_facts: its id, type, and name.",
    find: () => Object.values(S.ents).filter((e) => e.placeholder && !isCode(e.id)),
    show: (e) => A([div("", h("b", {}, e.name), sub(e.type)), icon("right", 15)], url("entity", e.id), "task"),
    peek: (e) => e.name,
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
    peek: (v) => v.source_id,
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
    title(c.name, handTo(brief)),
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
  // The relation and its blank move as one phrase, so the question never breaks inside "token max age ?".
  // A phrase too long for one line keeps only its last word with the blank.
  const rel = words(c.type), w = rel.split(" ");
  const tie = (...x) => h("span", { class: "tie" }, ...x);
  if (rel.length <= 24) return c.side === "from" ? [subject, " ", tie(rel, " ", gap)] : [tie(gap, " ", rel), " ", subject];
  return c.side === "from"
    ? [subject, " ", w.slice(0, -1).join(" "), " ", tie(w.at(-1), " ", gap)]
    : [tie(gap, " ", w[0]), " " + w.slice(1).join(" "), " ", subject];
}

function paintReview() {
  const rivals = S.cases.flatMap((c) => c.rels);
  if (rivals.length) paintSubset(rivals, "In conflict");
  else paintAll();
}

/** The first few real items behind a cleanup row, so it can be judged without opening it. */
function peek(names) {
  const unique = [...new Set(names.filter(Boolean))];
  if (!unique.length) return "";
  const shown = [];
  let room = 52;
  for (const n of unique) {
    if (shown.length && room - n.length < 0) break;
    shown.push(clip(n, 28));
    room -= n.length + 3;
  }
  const more = unique.length - shown.length;
  return div("peek", ...shown.flatMap((n, i) => [i ? h("i", {}, " · ") : "", h("span", {}, n)]), more > 0 ? h("i", {}, ` and ${more} more`) : "");
}

function review() {
  const row = (to, head, detail, names = []) =>
    A([div("", div("claim", head), sub(detail), peek(names)), icon("right", 15)], to, "task");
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
        .map(([c, n]) => row(url("health", c.key), h("b", {}, c.name), c.count(n), c.find().map(c.peek))),
      ...(S.flags.length
        ? [
            row(
              url("noise"),
              h("b", {}, "Suspect words"),
              plural(S.flags.length, "word") + " stored as entities",
              S.flags.map((e) => e.name).sort((a, b) => a.localeCompare(b)),
            ),
          ]
        : []),
      ...(S.merges.length
        ? [
            row(
              url("merges"),
              h("b", {}, "Automatic merges"),
              plural(S.merges.length, "pair") + " joined as one entity",
              S.merges.map((m) => ent(m.survivor_id).name),
            ),
          ]
        : []),
    ]),
  ].filter(Boolean);
  V.append(
    title(
      S.tasks.length ? S.tasks.length + " to check" : "Nothing to check",
      S.cases.length > 0 && handTo(() => handoff(S.cases)),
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
  const also = div("also");
  function stage(r) {
    chosen = r.id;
    selectPath(r.id);
    gap.textContent = val(c, r);
    gap.classList.add("filled");
    const rest = c.rels.filter((x) => x !== r);
    const retired = rest.filter((x) => begins(x) < begins(r));
    const wrong = rest.filter((x) => begins(x) >= begins(r));
    const certified = retired.filter((x) => x.certified_by);
    const settledBy = new Map(
      S.meta.contradiction === "supersede" ? certified.flatMap((x) => displaced(x, [...wrong, r]).map((y) => [y, x])) : [],
    );
    const beyond = [...new Set([...(retired.length ? displaced(r, wrong) : []), ...settledBy.keys()])].filter(
      (x) => !c.rels.includes(x),
    );
    const limit = S.schema?.relations?.find((x) => x.type === c.type)?.[c.side]?.max_count || 1;
    const until = (x) => {
      const newer = [...retired, r].filter((y) => begins(y) > begins(x)).sort((a, b) => begins(a).localeCompare(begins(b)));
      return `Retired. True until ${day(begins(newer[Math.min(limit, newer.length) - 1]))}`;
    };
    const endsAt = (x) => (settledBy.has(x) ? "May be retired, as the newer facts there decide" : `Retired. True until ${day(begins(r))}`);
    const fate = (x) => {
      if (x === r) return ["keep", "check", "Stays, certified by " + S.meta.person];
      if (certified.includes(x))
        return ["retire", "clock", `${settledBy.size ? "Retired" : until(x)}. Certification by ${x.certified_by} is removed`];
      if (retired.includes(x)) return ["retire", "clock", until(x)];
      return ["drop", "close", "Deleted. Not older than the one you keep"];
    };
    for (const [x, card] of cards) {
      const [kind, glyph, text] = fate(x);
      card.dataset.fate = kind;
      card.querySelector(".fate").replaceChildren(icon(glyph, 15), text);
    }
    also.replaceChildren(
      ...(beyond.length ? [sub("The schema also limits the other end, so this can retire:")] : []),
      ...beyond.map((x) => div("fate", icon("clock", 15), plain(x))),
    );
    showFates(new Map([...c.rels.map((x) => [x.id, fate(x)[0]]), ...beyond.filter((x) => !settledBy.has(x)).map((x) => [x.id, "retire"])]));
    const held = S.live;
    const commit = () =>
      confirmChange(
        "Apply this change?",
        [
          ...c.rels.map((x) => {
            const [kind, glyph, text] = fate(x);
            return div("delta " + kind, icon(glyph), div("", h("strong", {}, val(c, x)), sub(text)));
          }),
          ...beyond.map((x) =>
            div(`delta ${settledBy.has(x) ? "maybe" : "retire"}`, icon("clock"), div("", h("strong", {}, plain(x)), sub(endsAt(x)))),
          ),
          wrong.length > 0 &&
            p("Deleting also removes its evidence and any decision that uses it as a step. This cannot be undone."),
        ],
        wrong.length ? `Keep one, delete ${wrong.length}` : "Keep one, retire the rest",
        async (write) => {
          await write("certify_relation", { id: r.id, by: S.meta.person });
          for (const x of wrong) await write("delete_relation", { id: x.id });
          for (const x of certified) await write("uncertify_relation", { id: x.id });
          if (retired.length) await write("insert_facts", restated(c, r));
        },
        async () => {
          if (
            !S.live.find((x) => x.id === r.id && x.certified_by) ||
            S.live.some((x) => rest.some((y) => x.id === y.id))
          )
            throw Error("Could not verify the resolution");
          const planned = new Set([...rest, ...beyond].map((x) => x.id));
          const lost = held.filter((x) => !planned.has(x.id) && !S.live.some((y) => y.id === x.id));
          if (lost.length) throw Error(`This also retired ${lost.map(plain).join(", ")}`);
          advance(place);
          return `Settled: ${plain(r)}.`;
        },
        wrong.length > 0,
      );
    preview.replaceChildren(
      sub(
        "Keep 1",
        retired.length > 0 && `, retire ${retired.length + beyond.length}`,
        wrong.length > 0 && h("span", { class: "drop" }, `, delete ${wrong.length}`),
      ),
      B("Apply", commit, "primary"),
    );
  }
  /** Both values hold: nothing in the graph changes, Studio stops asking about this pair in this browser. */
  function stageBoth() {
    chosen = "both";
    also.replaceChildren();
    gap.textContent = c.rels.length === 2 ? "both" : "all";
    gap.classList.add("filled");
    for (const [, card] of cards) {
      card.dataset.fate = "keep";
      card.querySelector(".fate").replaceChildren(icon("check", 15), "Stays as it is");
    }
    showFates(new Map(c.rels.map((x) => [x.id, "keep"])));
    preview.replaceChildren(
      sub("Nothing in the graph changes"),
      B(
        "Apply",
        () => {
          dismissCase(c, true);
          notify("Hidden in this browser. The graph is unchanged.");
          advance(place);
        },
        "primary",
      ),
    );
  }
  const options = div("choices");
  const question = h("h1", { class: "question" }, claim(c, gap));
  question.querySelector("b")?.replaceWith(A(ent(c.subject).name, url("entity", c.subject), "subject"));
  V.append(
    question,
    div(
      "handoff",
      p("Which is true now?"),
      handTo(() => handoff([c])),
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
      hidden: !writable(),
      onchange: () => {
        if (writable()) stage(r);
      },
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
      d ? div("reason", "Why: ", d.rationale || d.title) : null,
      e
        ? div("saved-in", "Saved in ", B(e.source_id.replace(/^note:/, ""), () => readSource(v, quote), "read-note"))
        : sub("No source available"),
      div("fate"),
    );
    card.onclick = (evt) => {
      if (writable() && !evt.target.closest("label,a,button") && !window.getSelection().toString()) inp.click();
    };
    cards.set(r, card);
    options.append(card);
  }
  // The third answer to "Which is true now?": they can both hold. Only offered where the schema allows more than one.
  if (!c.limited) {
    const inp = h("input", {
      type: "radio",
      name: "keep",
      value: "both",
      "aria-label": c.rels.length === 2 ? "Both are true" : "All are true",
      checked: chosen === "both",
      hidden: !writable(),
      onchange: () => {
        if (writable()) stageBoth();
      },
    });
    const card = div(
      "choice both",
      h("label", {}, inp, div("reading", c.rels.length === 2 ? "Both are true" : "All are true")),
      p("Not a conflict. Nothing in the graph changes; Studio stops asking about this pair in this browser."),
    );
    card.onclick = (evt) => {
      if (writable() && !evt.target.closest("label,a,button")) inp.click();
    };
    options.append(card);
  }
  V.append(also);
  const picked = c.rels.find((r) => r.id === chosen);
  if (picked) stage(picked);
  else if (chosen === "both" && !c.limited) stageBoth();
  else preview.replaceChildren(writable() ? "" : sub("Studio is read-only."));
}
