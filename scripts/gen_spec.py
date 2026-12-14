#!/usr/bin/env python3
import argparse
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

from pydantic import BaseModel  # noqa: E402

from selfgraph import models  # noqa: E402

TS_MODELS = ROOT / "typescript" / "src" / "models.ts"
ROOTS = ("InsertResult",)
JSDOC = re.compile(r"^  /\*\*.*\*/$")
TS_FIELD = re.compile(r"^  (?:readonly )?(\w+)\??: ")


def spec_models() -> list[type[BaseModel]]:
    """The result models the spec covers: each root and every model nested in it.

    @return (list[type[BaseModel]]): the models, sorted by name.
    """
    names = set(ROOTS)
    for root in ROOTS:
        names |= set(getattr(models, root).model_json_schema().get("$defs", {}))
    found = [getattr(models, name, None) for name in names]
    return sorted((m for m in found if isinstance(m, type) and issubclass(m, BaseModel)), key=lambda m: m.__name__)


def undescribed() -> list[str]:
    """The fields of the covered models that have no description.

    @return (list[str]): one Model.field entry per missing description.
    """
    return [f"{m.__name__}.{k}" for m in spec_models() for k, f in m.model_fields.items() if not f.description]


def render_ts(text: str) -> tuple[str, list[str]]:
    """Write each covered model's field descriptions as the JSDoc of the matching TypeScript interface fields.

    @param text (str): the text of typescript/src/models.ts.
    @return (tuple[str, list[str]]): the new text, and the fields the two SDKs do not share.
    """
    lines, problems = text.split("\n"), []
    for model in spec_models():
        name, fields = model.__name__, model.model_fields
        start = next((i for i, line in enumerate(lines) if line.startswith(f"export interface {name} {{")), None)
        if start is None:
            problems.append(f"{name}: no TypeScript interface")
            continue
        out, seen, i = [], set(), start + 1
        while lines[i] != "}":
            field = TS_FIELD.match(lines[i])
            if field and field.group(1) in fields:
                seen.add(field.group(1))
                out.append(f"  /** {fields[field.group(1)].description} */")
            elif field:
                problems.append(f"{name}.{field.group(1)}: only in TypeScript")
            if not JSDOC.match(lines[i]):
                out.append(lines[i])
            i += 1
        problems += [f"{name}.{key}: only in Python" for key in fields if key not in seen]
        lines[start + 1 : i] = out
    return "\n".join(lines), problems


def main(argv: list[str] | None = None) -> int:
    """Regenerate the TypeScript JSDoc from the Python model descriptions, or with --check fail when it drifted.

    @param argv (list[str] | None): command-line arguments.
    @return (int): 0 when everything is described and in sync, else 1.
    """
    parser = argparse.ArgumentParser(description=main.__doc__)
    parser.add_argument("--check", action="store_true", help="fail on drift instead of writing")
    args = parser.parse_args(argv)
    text = TS_MODELS.read_text()
    rendered, problems = render_ts(text)
    problems += [f"{field}: no description" for field in undescribed()]
    if args.check and rendered != text:
        problems.append(f"{TS_MODELS.relative_to(ROOT)} is stale; run python scripts/gen_spec.py")
    elif rendered != text:
        TS_MODELS.write_text(rendered)
    for problem in problems:
        print(problem, file=sys.stderr)
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
