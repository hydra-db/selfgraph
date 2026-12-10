#!/bin/sh
## Print the executable named $1 from the first absolute PATH entry that has it, skipping relative entries.
on_path() {
  set -f
  IFS=:
  for dir in $PATH; do
    case $dir in
      /*) [ -f "$dir/$1" ] && [ -x "$dir/$1" ] && printf '%s\n' "$dir/$1" && return 0 ;;
    esac
  done
  return 1
}
if cmd=$(on_path selfgraph); then
  exec "$cmd" readiness "$@"
fi
for py in python3 python; do
  py=$(on_path "$py") || continue
  for flag in -P -I; do
    if "$py" "$flag" -c "import selfgraph.__main__" >/dev/null 2>&1; then
      exec "$py" "$flag" -m selfgraph readiness "$@"
    fi
  done
done
echo "readiness.sh: no selfgraph command found on PATH or in python3 or python." >&2
echo "It never runs a copy inside the project, such as .venv/bin/selfgraph or node_modules; run that one yourself if you trust it." >&2
echo "Or install the command: pipx install selfgraph, or npm install -g @hydradb/selfgraph." >&2
exit 127
