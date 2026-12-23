#!/usr/bin/env python3
import argparse
import json
import os
import re
import subprocess
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ANSI = re.compile(r"\x1b\[[0-9;]*m")
STAMP = re.compile(r"^\S+Z ")
PYTEST_TIME = re.compile(r"^([0-9.]+)s (?:setup|call|teardown) +(tests/\S.*?)\s*$")
VITEST_FILE = re.compile(r"^ *[✓❯×↓] (test/\S+\.test\.ts) \([^)]*\) ([0-9.]+)(m?s)")
PYTHON_DEFAULT_JOB = re.compile(r"^pytest-tests \(3\.12, \d+\)$")
TYPESCRIPT_DEFAULT_JOB = re.compile(r"^(typescript-tests \(22, \d+\)|conformance-tests)$")
STORE_JOB = re.compile(r"^backends-(python|typescript) \((\w+), ")
PYTHON_MIN_SECONDS = 1.0
SHARD = re.compile(r", \d+(, \d+)*(, [^)]*)?\)$|, \d+\)$")


def gh(*args):
    """Run gh and return its output.

    @param args (str): the gh arguments.
    @return (str): standard output.
    """
    return subprocess.run(["gh", *args], check=True, capture_output=True, text=True).stdout


def job_log(repo, job_id):
    """Fetch one job's log without timestamps or colours.

    @param repo (str): owner/name.
    @param job_id (int): the job id.
    @return (list[str]): the log lines.
    """
    text = gh("api", "--allow-escape-sequences", f"repos/{repo}/actions/jobs/{job_id}/logs")
    return [STAMP.sub("", ANSI.sub("", line)) for line in text.splitlines()]


def pytest_times(lines):
    """Sum setup, call and teardown seconds per test from a pytest --durations report.

    @param lines (list[str]): the job log.
    @return (dict): nodeid to seconds.
    """
    out = defaultdict(float)
    for line in lines:
        if match := PYTEST_TIME.match(line.lstrip()):
            out[match.group(2)] += float(match.group(1))
    return out


def vitest_times(lines):
    """Read each test file's seconds from vitest's per-file result lines.

    @param lines (list[str]): the job log.
    @return (dict): test file to seconds.
    """
    out = {}
    for line in lines:
        if match := VITEST_FILE.match(line):
            out[match.group(1)] = float(match.group(2)) / (1000 if match.group(3) == "ms" else 1)
    return out


def target(name):
    """Name the durations file a job's times belong in.

    @param name (str): the job name.
    @return (tuple[str, str] | None): the SDK and the durations file name, or None for a job without test times.
    """
    if PYTHON_DEFAULT_JOB.match(name):
        return "python", "durations.json"
    if TYPESCRIPT_DEFAULT_JOB.match(name):
        return "typescript", "durations.json"
    if match := STORE_JOB.match(name):
        return match.group(1), f"durations.{match.group(2)}.json"
    return None


def write(root, path, times, keep_existing, minimum=0.0):
    """Write rounded durations of at least minimum seconds for files that still exist, keeping old ones when asked.

    @param root (str): the folder test names are relative to.
    @param path (str): the durations file.
    @param times (dict): name to seconds.
    @param keep_existing (bool): whether to keep old entries the run did not time.
    @param minimum (float): the fewest seconds an entry needs to be kept.
    """
    merged = {}
    if keep_existing and os.path.exists(path):
        with open(path, encoding="utf-8") as file:
            merged = json.load(file)
    merged.update(times)
    kept = {
        name: round(seconds, 1)
        for name, seconds in merged.items()
        if seconds >= minimum and os.path.exists(os.path.join(root, name.split("::")[0]))
    }
    with open(path, "w", encoding="utf-8") as file:
        file.write(json.dumps(dict(sorted(kept.items())), indent=2) + "\n")


def main(argv=None):
    """Rewrite the test durations files from one CI run's job logs.

    @param argv (list[str] | None): command line arguments.
    @return (int): 0 on success.
    """
    parser = argparse.ArgumentParser(description="Refresh the durations files CI shards by from a CI run.")
    parser.add_argument("run", help="the CI workflow run id")
    parser.add_argument("--repo", default="hydra-db/selfgraph", help="owner/name (default hydra-db/selfgraph)")
    args = parser.parse_args(argv)
    url = f"repos/{args.repo}/actions/runs/{args.run}/jobs?per_page=50"
    listing = gh("api", "--paginate", url, "-q", '.jobs[] | "\\(.id)\\t\\(.name)"')
    named = []
    for line in listing.splitlines():
        job_id, name = line.split("\t", 1)
        if where := target(name):
            named.append((job_id, name, where))
    with ThreadPoolExecutor(8) as pool:
        logs = list(pool.map(lambda job: job_log(args.repo, job[0]), named))
    groups = defaultdict(lambda: defaultdict(float))
    for (_, name, where), lines in zip(named, logs, strict=True):
        times = pytest_times(lines) if where[0] == "python" else vitest_times(lines)
        for test, seconds in times.items():
            groups[(where, SHARD.sub("", name))][test] += seconds
    files = defaultdict(dict)
    for (where, _), times in groups.items():
        for test, seconds in times.items():
            files[where][test] = max(files[where].get(test, 0.0), seconds)
    for (sdk, name), times in sorted(files.items()):
        folder = "tests" if sdk == "python" else "typescript/test"
        root = REPO if sdk == "python" else os.path.join(REPO, "typescript")
        minimum = PYTHON_MIN_SECONDS if sdk == "python" else 0.0
        write(root, os.path.join(REPO, folder, name), times, keep_existing=sdk == "typescript", minimum=minimum)
        print(f"{folder}/{name}: {len(times)} entries, {round(sum(times.values()))}s")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
