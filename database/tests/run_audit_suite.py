"""Run every package database test in a separately named audit Compose service.

Start the service and set COMPOSE_FILE, COMPOSE_PROJECT_NAME,
AERALYTH_TEST_CONTAINER and AERALYTH_TEST_DATABASE_PORT first. The script verifies
that Compose resolves to the audit container before any test can write data.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import time

root = Path(__file__).resolve().parents[2]
os.chdir(root)
# Historical tests must finish before upgrading the shared database past 027.
baseline = [
    "performance-ledger", "performance-ledger-concurrency", "performance-ledger-fresh", "migration-replay",
    "folder-manifest", "folder-manifest-fresh", "upload-completion-fresh", "session-counter-performance-fresh",
    "vault-query-performance-fresh", "migration-identity-performance-fresh", "navigation-hot-paths-fresh",
    "collection-hierarchy-performance-fresh", "admin-search-identifier-performance-fresh", "bounded-tree-operations-fresh",
    "production-preflight-fresh", "realtime", "flexible-settings",
]

# Only move tests that own their database. Keep shared-database tests in order
# on core, including future package entries. Only tree needs the Rust toolchain.
shards = {
    "indexes": {
        "session-counter-performance-fresh", "vault-query-performance-fresh",
        "migration-identity-performance-fresh",
    },
    "tree": {
        "navigation-hot-paths-fresh", "collection-hierarchy-performance-fresh",
        "bounded-tree-operations-fresh",
    },
    "progress": {"migration-progress-fresh", "migration-progress-bulk-fresh"},
}
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--shard", choices=["core", *shards])
parser.add_argument("--retry-failed", action="store_true")
args = parser.parse_args()

scripts = json.loads(Path("package.json").read_text())["scripts"]
entries = [name.removeprefix("db:test:") for name in scripts if name.startswith("db:test:")]
assigned = [suffix for group in shards.values() for suffix in group]
if len(set(assigned)) != len(assigned) or not set(baseline + assigned) <= set(entries):
    raise SystemExit("Stale or duplicate database test assignment")
shards["core"] = set(entries) - set(assigned)
selected = shards[args.shard] if args.shard else set(entries)
# These names currently launch the same script on a fresh database. If the
# commands diverge or acquire lifecycle hooks, run both independently.
realtime = ["db:test:realtime", "db:test:realtime-background-audiences"]
if (all(scripts.get(name) == "bash database/tests/realtime_changes.sh" for name in realtime)
        and not any(hook + name in scripts for name in realtime for hook in ("pre", "post"))
        and {"realtime", "realtime-background-audiences"} <= selected):
    print("db:test:realtime also covers db:test:realtime-background-audiences", flush=True)
    selected.remove("realtime-background-audiences")

container = os.environ.get("AERALYTH_TEST_CONTAINER", "")
project = os.environ.get("COMPOSE_PROJECT_NAME", "")
if not (container.startswith("aeralyth-audit-") and project.startswith("aeralyth-audit-") and os.environ.get("COMPOSE_FILE")):
    raise SystemExit("Explicit isolated audit Compose environment is required")
container_id = subprocess.check_output(["docker", "compose", "ps", "-q", "postgres"], text=True).strip()
actual = subprocess.check_output(["docker", "inspect", "--format", "{{.Name}}", container_id], text=True).strip().lstrip("/")
if actual != container:
    raise SystemExit(f"Compose resolves to unexpected container {actual}")
ports = json.loads(subprocess.check_output(["docker", "inspect", "--format", "{{json .NetworkSettings.Ports}}", container_id], text=True))
bindings = ports.get("5432/tcp") or []
if len(bindings) != 1 or bindings[0]["HostIp"] != "127.0.0.1":
    raise SystemExit("The audit PostgreSQL port must have one loopback-only binding")
os.environ["PG_CONTAINER"] = container
os.environ["AERALYTH_TEST_DATABASE_PORT"] = bindings[0]["HostPort"]

output = root / "performance/results/database-audit-2026-09-12"
if args.shard:
    output = output / args.shard
output.mkdir(parents=True, exist_ok=True)
results_path = output / "suite-results.json"
results = []
started = time.time()


def record(name, command, log_name=None):
    before = time.monotonic()
    log_path = output / (log_name or name.replace(":", "-") + ".log")
    print(f"RUN {name}", flush=True)
    with log_path.open("w") as log:
        log.write("Command: " + " ".join(command) + "\n")
        log.flush()
        result = subprocess.run(command, stdout=log, stderr=subprocess.STDOUT, timeout=1200)
    row = {"name": name, "exitCode": result.returncode, "durationSeconds": round(time.monotonic()-before, 3), "log": str(log_path.relative_to(root))}
    results.append(row)
    results_path.write_text(json.dumps({"startedAtUnix": started, "container": container, "project": project, "results": results}, indent=2)+"\n")
    print(f"{'PASS' if result.returncode == 0 else 'FAIL'} {name} {row['durationSeconds']}s", flush=True)
    if result.returncode:
        print("\n".join(log_path.read_text().splitlines()[-15:]), flush=True)
    return result.returncode


def migrate(log_name, paths, database="aeralyth"):
    with (output / log_name).open("a" if args.retry_failed else "w") as log:
        subprocess.run(["bash", "database/migrate-local.sh", database, *paths],
                       stdout=log, stderr=subprocess.STDOUT, check=True)


if args.retry_failed:
    previous = json.loads(results_path.read_text())
    if previous["container"] != container or previous["project"] != project:
        raise SystemExit("Retry history belongs to a different test environment")

# Use the same snapshot for fresh databases, the shared baseline and retries.
subprocess.run(["docker", "cp", "database/init/.", container+":/docker-entrypoint-initdb.d/"], check=True)
migrations = sorted(Path("database/init").glob("[0-9][0-9][0-9]_*.sql"))
manifest = {str(path): hashlib.sha256(path.read_bytes()).hexdigest() for path in migrations}

if args.retry_failed:
    started = previous["startedAtUnix"]
    results.extend(previous["results"])
    (output / f"migration-source-retry-{len(results)}.json").write_text(json.dumps(manifest, indent=2)+"\n")
    # Direct SQL entries also need fresh current functions when an unpublished
    # migration changed. Replaying its ledger entry would preserve stale code.
    with (output / f"retry-init-{len(results)}.log").open("w") as log:
        subprocess.run(["docker", "exec", container, "dropdb", "-U", "aeralyth", "--if-exists", "--force", "aeralyth"], stdout=log, stderr=subprocess.STDOUT, check=True)
        subprocess.run(["docker", "exec", container, "createdb", "-U", "aeralyth", "aeralyth"], stdout=log, stderr=subprocess.STDOUT, check=True)
    migrate(f"retry-init-{len(results)}.log", migrations)
    latest = {row["name"]: row for row in results}
    for suffix in entries:
        if suffix not in selected:
            continue
        name = "db:test:" + suffix
        if name not in latest or latest[name]["exitCode"]:
            attempt = sum(item["name"] == name for item in results)
            record(name, ["npm", "run", name], name.replace(":", "-")+f".retry-{attempt}.log")
    latest = {row["name"]: row for row in results}
    failures = [name for name, row in latest.items() if row["exitCode"]]
    report = json.loads(results_path.read_text())
    report["currentPassed"] = len(latest)-len(failures)
    report["testEntries"] = len(latest)
    results_path.write_text(json.dumps(report, indent=2)+"\n")
    print(f"{len(latest)-len(failures)}/{len(latest)} package database entries passed after targeted retries", flush=True)
    sys.exit(bool(failures))


def run_entries(suffixes):
    for suffix in suffixes:
        if suffix in selected:
            name = "db:test:" + suffix
            record(name, ["npm", "run", name])


(output / "migration-source-sha256.json").write_text(json.dumps(manifest, indent=2)+"\n")
baseline_paths = [path for path in migrations if path.name < "028_"]
if args.shard == "progress":
    # Clone a fresh 001-027 snapshot, never the shared database (which may
    # already have been upgraded by another local run). Each test performs
    # its own backfill, replay or full-chain upgrade in its private clone.
    template = f"aeralyth_audit_progress_template_{os.getpid()}"
    subprocess.run(["docker", "exec", container, "createdb", "-U", "aeralyth", template], check=True)
    try:
        migrate("baseline-init.log", baseline_paths, template)
        os.environ["MIGRATION_TEST_TEMPLATE"] = template
        run_entries(entries)
    finally:
        subprocess.run(["docker", "exec", container, "dropdb", "-U", "aeralyth", template], check=True)
else:
    if args.shard in (None, "core"):
        migrate("baseline-init.log", baseline_paths)
    run_entries(baseline)
    if args.shard in (None, "core"):
        migrate("current-init.log", migrations)
    run_entries(s for s in entries if s not in baseline)

failed = [row["name"] for row in results if row["exitCode"]]
print(f"{len(results)-len(failed)}/{len(results)} database tests passed", flush=True)
if failed:
    print("Failures: "+", ".join(failed), flush=True)
sys.exit(bool(failed))
