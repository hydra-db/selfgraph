from __future__ import annotations

import json
import re
from functools import cache
from importlib import resources
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from ..models import Entity

__all__ = ["CONSTRUCTION", "DATA", "LANGUAGES", "constructs", "in_tests", "inherits", "language_for", "tables"]

DATA: dict[str, Any] = json.loads(resources.files(__package__).joinpath("languages.json").read_text("utf-8"))
LANGUAGES: dict[str, dict[str, Any]] = {lang["id"]: lang for lang in DATA["languages"]}
_BY_EXTENSION = {ext: lang for lang in DATA["languages"] for ext in lang["extensions"]}
_OWNERS = frozenset(DATA["types"][kind] for kind in DATA["method_owners"])
_CONSTRUCTED = frozenset((DATA["types"]["class"], DATA["types"]["struct"]))
_TEST_PATH = re.compile(DATA["tests"]["path"])
_TEST_NAMES = {language: re.compile(pattern) for language, pattern in DATA["tests"]["names"].items()}


def language_for(name: str) -> dict[str, Any] | None:
    """The language a file name belongs to, by its last extension, ignoring case.

    @param name (str): the file name.
    @return (dict[str, Any] | None): the language entry, or None when no language claims the extension.
    """
    dot = name.rfind(".")
    return _BY_EXTENSION.get(name[dot:].lower()) if dot > 0 else None


@cache
def tables(language: str) -> dict[str, Any]:
    """The declaration, call, and import tables of a language, following a shared "tables" entry.

    @param language (str): the language id.
    @return (dict[str, Any]): the language entry that holds its tables.
    """
    entry = LANGUAGES[language]
    return LANGUAGES[entry["tables"]] if "tables" in entry else entry


def constructs(owner: Entity, member: Entity) -> bool:
    """Tell whether a method is a constructor of the type that holds it, by its language's initializer names.

    @param owner (Entity): the type that contains the method.
    @param member (Entity): the method.
    @return (bool): True when constructing the type runs the method.
    """
    language = member.properties.get("language")
    if (
        owner.type not in _OWNERS
        or member.type != DATA["types"]["method"]
        or not isinstance(language, str)
        or language not in LANGUAGES
    ):
        return False
    rules = tables(language).get("resolve", {})
    name = member.name.rsplit(".", 1)[-1]
    return name in rules.get("initializers", ()) or (
        rules.get("named_initializers", False) and name == owner.name.rsplit(".", 1)[-1]
    )


def inherits(sub: Entity, base: Entity) -> bool:
    """Tell whether a type without a constructor of its own is constructed through its base's.

    @param sub (Entity): the type that extends the base.
    @param base (Entity): the type it extends.
    @return (bool): True when both are classes or structs of a language whose constructors the index knows.
    """
    language = sub.properties.get("language")
    if not {sub.type, base.type} <= _CONSTRUCTED or not isinstance(language, str) or language not in LANGUAGES:
        return False
    rules = tables(language).get("resolve", {})
    return "initializers" in rules or rules.get("named_initializers", False)


CONSTRUCTION = ("CONTAINS", constructs, "EXTENDS", inherits)


def in_tests(entity: Entity) -> bool:
    """Tell whether an indexed entity is test code, by its file's path or its language's test module names.

    @param entity (Entity): a file or declaration.
    @return (bool): True when it is in a test file or a test module.
    """
    path, names = entity.properties.get("path"), _TEST_NAMES.get(str(entity.properties.get("language")))
    if not isinstance(path, str):
        return False
    return _TEST_PATH.search(path) is not None or (names is not None and names.search(entity.name) is not None)
