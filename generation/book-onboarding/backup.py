#!/usr/bin/env python3
"""Back up or restore full onboarding runs using a private restic repository."""

import argparse
from contextlib import contextmanager
import fcntl
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile


PROJECT = Path(__file__).resolve().parents[2]
DEFAULT_RUNS = PROJECT / ".runtime/book-onboarding/runs"
RUN_ID = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*-\d+")
TAG = "narrivoy-onboarding"


@contextmanager
def try_lock(path):
    fd = os.open(path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            yield None
        else:
            yield fd
    finally:
        os.close(fd)


def restic(*args, cwd=None, locks=()):
    env = os.environ.copy()
    account = env.get("BOOK_ONBOARD_BACKUP_GCLOUD_ACCOUNT")
    if account:
        if not env.get("RESTIC_REPOSITORY", "").startswith("gs:"):
            raise ValueError("A backup Google Cloud account requires a gs: restic repository.")
        env["GOOGLE_ACCESS_TOKEN"] = subprocess.check_output(
            ["gcloud", "--quiet", f"--account={account}", "auth", "print-access-token"],
            text=True, timeout=45,
        ).strip()
    subprocess.run(
        [env.get("BOOK_ONBOARD_BACKUP_RESTIC", "restic"), *args],
        env=env, cwd=cwd, pass_fds=locks, check=True, stdin=subprocess.DEVNULL,
    )


def run_id(value):
    if not RUN_ID.fullmatch(value):
        raise argparse.ArgumentTypeError("Expected an onboarding run ID.")
    return value


def check_manifest(path, expected):
    manifest = path / "manifest.json"
    if path.is_symlink() or manifest.is_symlink() or not manifest.is_file():
        raise ValueError(f"Missing a regular run manifest for {expected}.")
    data = json.loads(manifest.read_text(encoding="utf-8"))
    if not isinstance(data, dict) or data.get("version") != 1 or not isinstance(data.get("stages"), dict):
        raise ValueError(f"Invalid run manifest for {expected}.")
    if "runId" in data and data["runId"] != expected:
        raise ValueError(f"Run manifest ID does not match {expected}.")
    return "runId" in data


def backup_one(path):
    if path.is_symlink() or not path.is_dir():
        raise ValueError(f"Expected a run directory for {path.name}.")
    # The studio takes its lock before launching the worker and the worker takes
    # run.lock before writing checkpoints. A standalone worker takes only run.lock.
    with try_lock(path / "studio.lock") as studio:
        if studio is None:
            return False
        with try_lock(path / "run.lock") as worker:
            if worker is None:
                return False
            check_manifest(path, path.name)
            print(f"Backing up {path.name}.", flush=True)
            restic(
                "backup", "--skip-if-unchanged", "--tag", f"{TAG},{path.name}",
                "--exclude", "run.lock", "--exclude", "studio.lock", path.name,
                cwd=path.parent, locks=(studio, worker),
            )
    return True


def backup(runs, selected):
    if selected:
        if not backup_one(runs / selected):
            raise ValueError(f"Run {selected} is active. Retry when it is idle.")
        return 0
    if not runs.is_dir():
        print(f"No onboarding runs in {runs}.")
        return 0
    failed = False
    for path in sorted(runs.iterdir()):
        if not RUN_ID.fullmatch(path.name) or path.is_symlink() or not (path / "manifest.json").is_file():
            continue
        try:
            if not backup_one(path):
                print(f"Skipping active run {path.name}.")
        except (OSError, ValueError, subprocess.SubprocessError) as error:
            print(f"Backup failed for {path.name}. {error}", file=sys.stderr)
            failed = True
    return int(failed)


def restore(runs, selected, snapshot):
    destination = runs / selected
    if os.path.lexists(destination):
        raise ValueError(f"Run {selected} already exists in {runs}. Use a separate runs directory.")
    runs.mkdir(parents=True, exist_ok=True, mode=0o700)
    with tempfile.TemporaryDirectory(prefix=".restore-", dir=runs) as temporary:
        target = Path(temporary)
        restic("restore", "--verify", "--tag", f"{TAG},{selected}", "--target", str(target), snapshot)
        recovered = target / selected
        has_id = check_manifest(recovered, selected)
        if os.path.lexists(destination):
            raise ValueError(f"Run {selected} appeared during restore. Existing data was kept.")
        recovered.rename(destination)
    print(f"Restored {destination}.")
    if not has_id:
        print("This legacy manifest needs its run ID added before the current worker can resume it.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--runs-dir", type=Path, default=os.environ.get("BOOK_ONBOARD_RUNS_DIR", DEFAULT_RUNS))
    actions = parser.add_subparsers(dest="action", required=True)
    actions.add_parser("init", help="Initialize the configured restic repository.")
    actions.add_parser("check", help="Read and verify all backed-up data.")
    save = actions.add_parser("backup", help="Snapshot one idle run or all idle runs.")
    save.add_argument("run_id", nargs="?", type=run_id)
    listing = actions.add_parser("snapshots", help="List onboarding snapshots.")
    listing.add_argument("run_id", nargs="?", type=run_id)
    recover = actions.add_parser("restore", help="Verify and restore a run into a new directory.")
    recover.add_argument("run_id", type=run_id)
    recover.add_argument("snapshot", nargs="?", default="latest")
    args = parser.parse_args()
    try:
        if args.action == "backup":
            return backup(args.runs_dir.resolve(), args.run_id)
        if args.action == "restore":
            if args.snapshot != "latest" and not re.fullmatch(r"[0-9a-f]{8,64}", args.snapshot):
                raise ValueError("Use latest or a restic snapshot ID.")
            restore(args.runs_dir.resolve(), args.run_id, args.snapshot)
        elif args.action == "snapshots":
            restic("snapshots", "--tag", f"{TAG},{args.run_id}" if args.run_id else TAG)
        elif args.action == "check":
            restic("check", "--read-data")
        else:
            restic("init")
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        print(f"Onboarding backup failed. {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
