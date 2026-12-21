const BROWSE_PAGE = 150;
const TYPE_ROWS = 4;
const SORTS = { links: "Most linked", recent: "Latest facts", name: "Name" };
let browseFilter = "";
let browseSort = "links";

function factsByEntity() {
  const found = new Map();
  for (const r of S.current)
    for (const id of new Set([r.from_entity, r.to_entity])) {
      if (!found.has(id)) found.set(id, []);
      found.get(id).push(r);
    }
  return found;
}

/** What an entity is, told by its first two facts, with its own outgoing ones before those that point at it. */
function gist(id, rs) {
  const rank = (r) => (r.type === "RELATED_TO" ? 2 : r.from_entity === id ? 0 : 1);
  return [...rs]
    .sort((a, b) => rank(a) - rank(b) || newestFirst(a, b))
    .slice(0, 2)
    .map((r) => (r.from_entity === id ? nameCase(words(r.type)) + " " + ent(r.to_entity).name : plain(r)))
    .join(" · ");
}

function browse(type) {
  const facts = factsByEntity();
  const of = (id) => facts.get(id) || [];
  const latest = (id) => of(id).reduce((t, r) => (begins(r) > t ? begins(r) : t), "");
  const disputed = new Set(S.asOf ? [] : S.cases.map((c) => c.subject));
  const orders = {
    links: (a, b) => of(b.id).length - of(a.id).length,
    recent: (a, b) => latest(b.id).localeCompare(latest(a.id)),
    name: () => 0,
  };
  const held = Object.values(S.ents)
    .filter((e) => !isCode(e.id) && (!S.asOf || facts.has(e.id)))
    .sort((a, b) => orders[browseSort](a, b) || a.name.localeCompare(b.name));
  const types = new Map();
  for (const e of held) {
    if (!types.has(e.type)) types.set(e.type, []);
    types.get(e.type).push(e);
  }
  const byCount = [...types].sort((a, b) => b[1].length - a[1].length);
  const shownFacts = S.current.filter((r) => !type || [r.from_entity, r.to_entity].some((id) => ent(id).type === type));
  const everOfType = S.rels.filter((r) => [r.from_entity, r.to_entity].some((id) => ent(id).type === type));
  if (type && everOfType.length) paintSubset(everOfType, type);
  else paintAll();

  const most = Math.max(...held.map((e) => of(e.id).length), 1);
  const row = (e, typed) => {
    const n = of(e.id).length;
    const el = A(
      [
        div(
          "",
          h("b", {}, e.name),
          typed && h("span", { class: "kind" }, e.type),
          disputed.has(e.id) && h("span", { class: "tag hot" }, "Conflict"),
          sub(gist(e.id, of(e.id)) || decisionsOn(e.id)[0]?.title || "No current facts"),
        ),
        meter(n, most, plural(n, "fact"), familyInk(e.type)),
      ],
      url("entity", e.id),
      "entity",
    );
    const near = [e.id, ...of(e.id).flatMap((r) => [r.from_entity, r.to_entity])];
    lightOnRest(el, near);
    return el;
  };
  const list = div("entities");
  const matches = () => {
    const low = browseFilter.trim().toLowerCase();
    return (type ? types.get(type) || [] : held).filter(
      (e) => !low || [e.name, e.id, ...(e.aliases || [])].join(" ").toLowerCase().includes(low),
    );
  };
  let resting;
  const lightFound = () => {
    clearTimeout(resting);
    resting = setTimeout(
      () => list.isConnected && updateGraph({ marked: browseFilter.trim() ? matches().map((e) => e.id) : [] }),
      350,
    );
  };
  function show(limit) {
    if (!browseFilter.trim() && !type) {
      list.replaceChildren(
        latestDecisions() || "",
        ...byCount.map(([name, es]) =>
          div(
            "kindred",
            A([h("h2", {}, name), h("span", {}, es.length), icon("right", 14)], url("browse", name), "kindhead"),
            ...es.slice(0, TYPE_ROWS).map((e) => row(e, false)),
          ),
        ),
      );
      return;
    }
    const found = matches();
    list.replaceChildren(...found.slice(0, limit).map((e) => row(e, !type)));
    if (found.length > limit) list.append(moreRow(found.length - limit, () => show(limit * 4)));
    if (!found.length) list.append(p("No name or alias matches."));
  }
  const chip = (label, n, to, on) => {
    const a = A([label !== "All" && pixel(familyInk(label) || "#b9b9b4"), label, h("span", {}, n)], to, "chip" + (on ? " active" : ""));
    if (on) a.setAttribute("aria-current", "true");
    return a;
  };
  const parts = [
    title(type || plural(held.length, "entity", "entities")),
    p(
      type ? plural((types.get(type) || []).length, "entity", "entities") + ", in " : "Joined by ",
      plural(shownFacts.length, "fact"),
      S.asOf ? " that were true on " + day(S.asOf) : "",
      ".",
    ),
    div(
      "finder",
      h("input", {
        class: "filter",
        placeholder: type ? "Find in " + type : "Find by name or alias",
        "aria-label": "Filter entities",
        value: browseFilter,
        oninput: (e) => {
          browseFilter = e.target.value;
          show(BROWSE_PAGE);
          lightFound();
        },
        onkeydown: (e) => {
          if (e.key === "Enter" && browseFilter.trim() && matches()[0]) jump(url("entity", matches()[0].id));
          if (e.key !== "Escape") return;
          e.target.value = browseFilter = "";
          show(BROWSE_PAGE);
          lightFound();
        },
      }),
      h(
        "select",
        {
          "aria-label": "Sort entities",
          onchange: (e) => {
            browseSort = e.target.value;
            render();
          },
        },
        ...Object.entries(SORTS).map(([key, label]) =>
          h("option", { value: key, selected: key === browseSort ? "" : null }, label),
        ),
      ),
    ),
    type &&
      div(
        "chips",
        chip("All", held.length, "#/browse", false),
        ...byCount.map(([t, es]) => chip(t, es.length, url("browse", t), t === type)),
      ),
    list,
  ];
  V.append(...parts.filter(Boolean));
  show(BROWSE_PAGE);
}

/** An entity's facts under headings that read as the start of each sentence, or its end when others point at it. */
function factGroups(id, rs) {
  const groups = new Map();
  for (const r of rs) {
    const out = r.from_entity === id || r.type === "RELATED_TO";
    const key = (out ? "0" : "1") + r.type;
    if (!groups.has(key))
      groups.set(key, { label: nameCase(words(r.type)) + (out ? "" : " " + ent(id).name), out, rs: [] });
    groups.get(key).rs.push(r);
  }
  return [...groups.values()].sort((a, b) => b.out - a.out);
}

function entity(id) {
  const e = S.ents[id];
  if (!e) return V.append(title("Entity not found"), A("Browse entities", "#/browse"));
  const rs = affected(id).sort(priority);
  if (S.asOf && !rs.length && !heldAt(e, S.asOf))
    return V.append(title("Not known yet"), p("This entity was saved after the day you are reading."), A("Browse entities", "#/browse"));
  const past = S.rels
    .filter((r) => !r.is_current && !S.asOf && [r.to_entity, r.from_entity].includes(id))
    .sort(newestFirst);
  const aliases = (e.aliases || []).filter((a) => a !== e.name);
  V.append(
    title(
      e.name,
      handTo(() => recalled(id)),
    ),
    div(
      "intro",
      sub(
        e.type,
        " · ",
        S.asOf ? plural(rs.length, "fact") + " on " + day(S.asOf) : plural(rs.length, "current fact"),
        past.length > 0 && " · " + past.length + " retired",
      ),
      aliases.length > 0 && sub("Also called ", aliases.join(", ")),
      div("files", evidence(id)),
    ),
    ...(S.asOf ? [] : S.cases)
      .filter((c) => c.rels.some((x) => rs.includes(x)))
      .map((c) =>
        div(
          "callout",
          div("", div("claim", claim(c, "…")), p(c.rels.map((r) => val(c, r)).join(" or "))),
          A("Settle", caseURL(c), "go"),
        ),
      ),
    ...[decisionsOn(id)]
      .filter((ds) => ds.length)
      .map((ds) => div("tasks", bar("Decisions", sub(ds.length)), ...ds.map(decisionRow))),
    tastes(id) || "",
    ...factGroups(id, rs).map((g) =>
      div("facts", bar(g.label, g.rs.length > 1 && sub(g.rs.length)), ...g.rs.map((r) => fact(r, id))),
    ),
  );
  if (!rs.length) V.append(p("No current facts."));
  if (past.length)
    V.append(
      bar("No longer true", sub(past.length)),
      ...past.map((r) =>
        div(
          "row past",
          div("triple", ...triple(r)),
          sub(day(begins(r)) + (r.invalidated_at ? " until " + day(r.invalidated_at) : "")),
          replacedBy(r),
          div("files", evidence(r.id)),
        ),
      ),
    );
}

/** The current uncertified facts only this source backs, which saving a note under its id retires unless the note states them again. */
function replaced(sourceId) {
  const versions = new Set(S.versions.filter((v) => v.source_id === sourceId).map((v) => v.id));
  return S.current.filter(
    (r) => !r.certified_at && ev(r.id).length && ev(r.id).every((e) => versions.has(e.source_version)),
  );
}

function addNote() {
  if (!writable()) return;
  const text = h("textarea", {
    rows: 7,
    placeholder: "Dev Raman moved to the Platform team on 7 April.",
    "aria-label": "Note",
  });
  const source = h("input", {
    value: "note:" + new Date().toISOString().slice(0, 16).replace("T", "-"),
    "aria-label": "Source id",
  });
  const save = async () => {
    if (!writable()) return void (problem.textContent = "Go back to today to save a note.");
    if (button.disabled) return;
    if (!text.value.trim() || !source.value.trim()) return text.focus();
    button.disabled = true;
    if (await changedSince(S.loadedAt)) await load().catch(() => {});
    button.disabled = false;
    const backed = replaced(source.value.trim());
    if (backed.length && armed !== source.value.trim()) {
      armed = source.value.trim();
      idLine.hidden = true;
      idField.hidden = false;
      warning.replaceChildren(
        p("Saving under ", code(armed), " replaces that source. These facts are retired unless the note states them again:"),
        ...backed.map((r) => div("row", div("triple", ...triple(r)))),
      );
      button.replaceChildren("Replace and save");
      return;
    }
    button.disabled = true;
    button.textContent = "Saving…";
    try {
      const made = await call("upsert_text", { text: text.value, source_id: source.value.trim(), replace_source: true });
      await load();
      D.close();
      const facts = made.counts?.relations || 0;
      const version = src(source.value.trim());
      notify(
        `Saved. Extraction found ${plural(facts, "fact")}${made.tiers?.extraction ? ` with ${made.tiers.extraction}` : ""}.`,
      );
      keepNotice = true;
      jump(version ? url("source", version.id) : "#/writes");
    } catch (e) {
      button.disabled = false;
      button.replaceChildren("Save note", h("kbd", {}, "⌘↵"));
      problem.textContent = e.message;
    }
  };
  let armed = "";
  const button = B("Save note", save, "primary");
  const warning = div("replaces");
  const problem = sub("");
  problem.setAttribute("role", "alert");
  // The source id is a detail most notes never need: shown as one line, opened only to reuse an id.
  const idField = h("label", { class: "field", hidden: true }, sub("Source id"), source, sub("The same source id replaces the old note."));
  const idLine = div(
    "note-id",
    sub("Saved as ", code(source.value)),
    B("Change", () => {
      idLine.hidden = true;
      idField.hidden = false;
      source.focus();
      source.select();
    }, "text"),
  );
  source.addEventListener("input", () => {
    armed = "";
    warning.replaceChildren();
    button.replaceChildren("Save note", h("kbd", {}, "⌘↵"));
  });
  text.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) save();
  });
  button.append(h("kbd", {}, "⌘↵"));
  modal(
    "Save a note",
    text,
    idLine,
    idField,
    warning,
    problem,
    div("actions", button),
  );
  text.focus();
}
