from __future__ import annotations

import random
import re
from datetime import date, timedelta
from difflib import SequenceMatcher
from typing import Any

SEED = 20250106
DOCS_PER_UNIT = 10
FIRST_DAY = date(2025, 1, 6)
LAST_DAY = date(2025, 8, 29)
SIMILAR = 0.8
FIRST_NAMES = (  # noqa: SIM905
    "Asha Bettina Caius Dagny Elio Farrah Gideon Halla Ilse Joaquin Kaia Leopold Marit Nils Odalys Pavel Quilla "
    "Rosalind Soren Talia Ulrich Vesna Wendell Xiomara Yusuf Zelda Anselm Brielle Cosmo Delphine Eamon Fiora Gunnar "
    "Hester Ivo Juniper Kasimir Liesel Mattias Nerys"
).split()
LAST_NAMES = (  # noqa: SIM905
    "Achterberg Brannigan Calloway Dunleavy Eckhart Fairweather Gallagher Holmqvist Iversen Jarlsberg Kowalczyk "
    "Lindqvist Marchetti Northcott Oyelaran Penhaligon Quarrie Rasmussen Sandoval Thistlewood Underhill Valdivia "
    "Whitlock Yamashiro Zabriskie Ashcombe Bellweather Corrigan Dewhurst Ellingham Fitzwilliam Grimsby Hargreave "
    "Ingersoll Jessup Kittredge Lockhart Merriweather Nightingale Oakhurst"
).split()
HEADS = (  # noqa: SIM905
    "Cal Dor Gal Hes Ith Jor Kel Lum Mer Nor Pel Quin Ros Sel Tav Ul Ves Wyn Zor Bel Cor Ost Tre Yar Alv Bri Cen Dun "
    "Elm Fal"
).split()
MIDDLES = ("", "a", "e", "i", "o")
TAILS = "vane mere holt wick dale brook crest field stone more ton ridge fall worth ley mont".split()  # noqa: SIM905
INDUSTRIES = "Freight Foods Outfitters Print Energy Optics Housing Travel Textiles Brewing Seeds Furniture".split()  # noqa: SIM905
FUNCTIONS = (  # noqa: SIM905
    "Dispatch Pricing Catalog Storefront Fulfillment Reporting Onboarding Integrations Search Scheduling"
).split()
CUSTOMER_KINDS = (  # noqa: SIM905
    "Bakeries Hauliers Opticians Breweries Nurseries Mills Pharmacies Farms Bookshops Dairies"
).split()


def _tokens(name: str) -> list[str]:
    """Split a name into lower case word tokens.

    @param name (str): the name.
    @return (list[str]): the tokens.
    """
    return re.findall(r"[a-z0-9]+", name.lower())


def _slug(name: str) -> str:
    """Turn a name into an id slug.

    @param name (str): the name.
    @return (str): the tokens joined by hyphens.
    """
    return "-".join(_tokens(name))


class _Names:
    def __init__(self, rng: random.Random, reserved: set[str]) -> None:
        self._rng = rng
        self._reserved = {t for name in reserved for t in _tokens(name)}
        self._safe: dict[str, bool] = {}
        self._words = self._pool(h + m + t for h in HEADS for m in MIDDLES for t in TAILS)
        self._people = self._pool(f"{f} {last}" for f in FIRST_NAMES for last in LAST_NAMES)
        self._codes: set[str] = {"INC"}

    def _clear(self, name: str) -> bool:
        """Check that no token of a name equals or nearly equals a reserved token.

        @param name (str): the candidate name.
        @return (bool): True when the name is safe to use.
        """
        for token in _tokens(name):
            if token not in self._safe:
                self._safe[token] = all(SequenceMatcher(None, token, held).ratio() < SIMILAR for held in self._reserved)
        return all(self._safe[token] for token in _tokens(name))

    def _pool(self, names: Any) -> list[str]:
        """Shuffle the safe names of a candidate set.

        @param names (Iterable[str]): the candidates.
        @return (list[str]): the safe names in seeded random order.
        """
        pool = sorted({name for name in names if self._clear(name)})
        self._rng.shuffle(pool)
        return pool

    def word(self) -> str:
        """Draw an unused made-up word.

        @return (str): the word; raises ValueError when every word is used.
        """
        if not self._words:
            raise ValueError("too many distractor documents: the made-up word pool is used up")
        return self._words.pop()

    def person(self) -> str:
        """Draw an unused full name.

        @return (str): the name; raises ValueError when every name is used.
        """
        if not self._people:
            raise ValueError("too many distractor documents: the person name pool is used up")
        return self._people.pop()

    def code(self, word: str) -> str:
        """Derive an unused incident prefix from a word.

        @param word (str): the company word.
        @return (str): three upper case letters, never INC.
        """
        letters = [c for c in word.upper() if c.isalpha()]
        for i in range(1, len(letters)):
            for j in range(i + 1, len(letters)):
                code = letters[0] + letters[i] + letters[j]
                if code not in self._codes:
                    self._codes.add(code)
                    return code
        raise ValueError(f"no free incident prefix for {word!r}")


def _unit(index: int, names: _Names, rng: random.Random) -> tuple[list[dict[str, Any]], dict[str, dict[str, Any]]]:
    """Write the documents and facts of one fictional company.

    @param index (int): the company number, for document ids.
    @param names (_Names): the name source.
    @param rng (random.Random): the seeded generator.
    @return (tuple[list[dict[str, Any]], dict[str, dict[str, Any]]]): the documents, each with id, date, text, and
        relations, and the entities by id.
    """
    word = names.word()
    company, code = f"{word} {rng.choice(INDUSTRIES)}", names.code(word)
    entities: dict[str, dict[str, Any]] = {}

    def entity(kind: str, name: str, **properties: Any) -> str:
        """Record an entity of this company.

        @param kind (str): the entity type.
        @param name (str): the name.
        @param properties (Any): extra properties beside the company.
        @return (str): the name.
        """
        key = f"{kind.lower()}:{_slug(name)}"
        entities[key] = {"id": key, "type": kind, "name": name, "properties": {"company": company, **properties}}
        return name

    head = entity("Person", names.person(), role=f"Head of {company}")
    teams = [entity("Team", f"{word} {f}") for f in rng.sample(FUNCTIONS, 3)]
    leads = [entity("Person", names.person()) for _ in teams]
    m = [entity("Person", names.person()) for _ in range(5)]
    new = entity("Person", names.person())
    s = [entity("System", names.word()) for _ in range(4)]
    project = entity("Project", names.word())
    c = [entity("Customer", f"{names.word()} {kind}") for kind in rng.sample(CUSTOMER_KINDS, 3)]
    days = sorted(rng.sample(range((LAST_DAY - FIRST_DAY).days + 1), DOCS_PER_UNIT))
    dates = [(FIRST_DAY + timedelta(days=d)).isoformat() for d in days]
    first = entity("Incident", f"{code}-{rng.randint(200, 549)}", date=dates[4])
    second = entity("Incident", f"{code}-{rng.randint(550, 899)}", date=dates[9])
    members = [(m[0], 0), (m[1], 0), (m[2], 1), (m[3], 1), (m[4], 2)]
    team_lines = "\n".join(
        f"- {team}: led by {lead}. Members: {', '.join(p for p, t in members if t == i)}."
        for i, (team, lead) in enumerate(zip(teams, leads, strict=True))
    )
    minutes = rng.randint(12, 95)
    plans = [
        (
            "org-chart",
            "org chart",
            "wiki page",
            f"{head} runs {company}. The company has three teams.\n\n{team_lines}\n\n"
            f"Team leads report to {head}. Everyone else reports to their team lead.",
            [r for i in range(3) for r in ((leads[i], "LEADS", teams[i]), (leads[i], "MEMBER_OF", teams[i]))]
            + [(lead, "REPORTS_TO", head) for lead in leads]
            + [r for p, t in members for r in ((p, "MEMBER_OF", teams[t]), (p, "REPORTS_TO", leads[t]))],
        ),
        (
            "service-catalog",
            "service catalog",
            "wiki page",
            f"Who to page for each {company} system.\n\n| System | Owning team | Depends on |\n|---|---|---|\n"
            f"| {s[0]} | {teams[0]} | |\n| {s[1]} | {teams[0]} | {s[0]} |\n| {s[2]} | {teams[1]} | {s[0]} |\n"
            f"| {s[3]} | {teams[2]} | {s[2]} |",
            [(teams[0], "OWNS", s[0]), (teams[0], "OWNS", s[1]), (teams[1], "OWNS", s[2]), (teams[2], "OWNS", s[3])]
            + [(s[1], "DEPENDS_ON", s[0]), (s[2], "DEPENDS_ON", s[0]), (s[3], "DEPENDS_ON", s[2])],
        ),
        (
            "kickoff",
            f"{project} kickoff",
            f"meeting notes\nAttendees: {leads[1]}, {m[2]}, {m[3]}",
            f"{project} starts today. {leads[1]} leads it and {teams[1]} owns it. {m[2]} and {m[3]} work on "
            f"{project}. The first milestone changes how {s[2]} batches its jobs.",
            [(leads[1], "LEADS", project), (teams[1], "OWNS", project), (m[2], "WORKS_ON", project)]
            + [(m[3], "WORKS_ON", project), (project, "CHANGES", s[2])],
        ),
        (
            "account-notes",
            "account notes",
            f"email\nFrom: {m[4]}\nTo: {head}",
            f"A quick status on my accounts. I manage {c[0]} and {c[1]}; {leads[2]} manages {c[2]}. {c[0]} uses "
            f"{s[1]}. {c[1]} uses {s[1]} and {s[2]}. {c[2]} uses {s[3]}.\n\n{m[4].split()[0]}",
            [(m[4], "MANAGES_ACCOUNT", c[0]), (m[4], "MANAGES_ACCOUNT", c[1]), (leads[2], "MANAGES_ACCOUNT", c[2])]
            + [(c[0], "USES", s[1]), (c[1], "USES", s[1]), (c[1], "USES", s[2]), (c[2], "USES", s[3])],
        ),
        (
            f"postmortem-{_slug(first)}",
            f"postmortem {first}",
            "incident report",
            f"Summary: {s[1]} returned errors for about {minutes} minutes.\n\nCause: a bad config push to {s[0]}, "
            f"which {s[1]} could not reach.\n\nCustomers affected: {c[0]}.\n\nResponse: {leads[0]} led the response, "
            f"with {m[0]}.",
            [(first, "CAUSED_BY", s[0]), (first, "AFFECTED", s[1]), (first, "AFFECTED", c[0])]
            + [(leads[0], "RESPONDED_TO", first), (m[0], "RESPONDED_TO", first)],
        ),
        (
            "team-chat",
            f"{teams[1]} chat",
            "chat log",
            f"{m[1]}: moved over from {teams[0]} to {teams[1]} today\n{leads[1]}: welcome, you report to me now\n"
            f"{m[1]}: glad to be here",
            [(m[1], "MEMBER_OF", teams[1]), (m[1], "REPORTS_TO", leads[1])],
        ),
        (
            "account-handover",
            "account handover",
            f"email\nFrom: {m[4]}\nTo: {head}",
            f"From today {m[3]} is the account manager for {c[1]}. I keep {c[0]}.\n\n{m[4].split()[0]}",
            [(m[3], "MANAGES_ACCOUNT", c[1])],
        ),
        (
            "leadership-update",
            "leadership update",
            f"meeting notes\nAttendees: {head}, {leads[2]}, {new}",
            f"{new} joins {company} today and takes over as lead of {teams[2]}, reporting to {head}. {leads[2]} "
            f"stays on {teams[2]} and now reports to {new}.",
            [(new, "LEADS", teams[2]), (new, "MEMBER_OF", teams[2]), (new, "REPORTS_TO", head)]
            + [(leads[2], "REPORTS_TO", new)],
        ),
        (
            "pilot",
            f"{project} pilot",
            f"email\nFrom: {leads[1]}\nTo: {head}",
            f"{c[2]} agreed to pilot {project}. The pilot also needs changes to {s[3]}, so {teams[2]} is in the loop."
            f"\n\n{leads[1].split()[0]}",
            [(c[2], "PILOTS", project), (project, "CHANGES", s[3])],
        ),
        (
            f"postmortem-{_slug(second)}",
            f"postmortem {second}",
            "incident report",
            f"Summary: {c[2]} saw failed requests to {s[3]} for {minutes + 7} minutes.\n\nCause: {s[3]} ran out of "
            f"disk.\n\nCustomers affected: {c[2]}.\n\nResponse: {new} led the response.",
            [(second, "CAUSED_BY", s[3]), (second, "AFFECTED", c[2]), (new, "RESPONDED_TO", second)],
        ),
    ]
    by_name = {e["name"]: key for key, e in entities.items()}
    documents = [
        {
            "id": f"x{index:03d}-{k:02d}-{slug}",
            "date": dates[k],
            "text": f"# {company}: {title}\nDate: {dates[k]}\nType: {kind}\n\n{body}\n",
            "relations": [(by_name[a], t, by_name[b]) for a, t, b in relations],
        }
        for k, (slug, title, kind, body, relations) in enumerate(plans)
    ]
    return documents, entities


def generate(count: int, reserved: set[str], seed: int = SEED) -> tuple[list[tuple[str, str]], dict[str, Any]]:
    """Write distractor documents about other fictional companies, and their gold facts, the same for a seed.

    @param count (int): how many documents to write.
    @param reserved (set[str]): names and aliases no distractor name may share or nearly share a word with.
    @param seed (int): the random seed.
    @return (tuple[list[tuple[str, str]], dict[str, Any]]): the (id, text) documents, and the facts as insert_facts
        input with entities and relations, each relation dated and tied to its document.
    """
    rng = random.Random(seed)
    names = _Names(rng, reserved)
    documents: list[dict[str, Any]] = []
    entities: dict[str, dict[str, Any]] = {}
    while len(documents) < count:
        unit, found = _unit(len(documents) // DOCS_PER_UNIT, names, rng)
        documents += unit
        entities.update(found)
    documents = documents[:count]
    relations = [
        {
            "from_entity": a,
            "type": t,
            "to_entity": b,
            "event_time": d["date"],
            "evidence": [{"source_id": d["id"]}],
        }
        for d in documents
        for a, t, b in d["relations"]
    ]
    cited = {key for r in relations for key in (r["from_entity"], r["to_entity"])}
    facts = {"entities": [e for key, e in entities.items() if key in cited], "relations": relations}
    return [(d["id"], d["text"]) for d in documents], facts
