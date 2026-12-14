import fcntl
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest


SCRIPT = Path(__file__).resolve().parents[1] / "generation/book-onboarding/backup.py"
RESTIC = os.environ.get("BOOK_ONBOARD_BACKUP_RESTIC") or shutil.which("restic")


@unittest.skipUnless(RESTIC, "restic is required for the snapshot integration test")
class OnboardingBackupTest(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        self.runs = self.root / "runs"
        password = self.root / "password"
        password.write_text("local integration fixture\n")
        self.env = os.environ | {
            "BOOK_ONBOARD_BACKUP_RESTIC": RESTIC,
            "BOOK_ONBOARD_BACKUP_GCLOUD_ACCOUNT": "",
            "RESTIC_REPOSITORY": str(self.root / "repo"),
            "RESTIC_PASSWORD_FILE": str(password),
        }
        self.command("init")

    def command(self, *args, runs=None, check=True):
        return subprocess.run(
            ["python3", str(SCRIPT), "--runs-dir", str(runs or self.runs), *args],
            env=self.env, text=True, capture_output=True, timeout=30, check=check,
        )

    def snapshots(self):
        result = subprocess.check_output([RESTIC, "snapshots", "--json"], env=self.env, text=True, timeout=30)
        return json.loads(result)

    def make_run(self, name):
        path = self.runs / name
        path.mkdir(parents=True)
        manifest = {"version": 1, "runId": name, "stages": {}, "bookRules": [{"rule": "Preserve dialogue."}]}
        (path / "manifest.json").write_text(json.dumps(manifest))
        for relative in ["input/manuscript.txt", "checkpoints/section/output.json", "provider/take/download.json", "bundle/narration.wav"]:
            file = path / relative
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_bytes(relative.encode())
        return path

    def test_keeps_versions_and_verifies_complete_restore(self):
        original = self.make_run("fixture-12345")
        self.command("backup")
        first = self.snapshots()[0]["id"]
        self.command("backup")
        self.assertEqual(len(self.snapshots()), 1)

        (original / "checkpoints/section/output.json").write_text("second version")
        self.command("backup", original.name)
        self.assertEqual(len(self.snapshots()), 2)

        previous_runs = self.root / "previous"
        self.command("restore", original.name, first, runs=previous_runs)
        previous = previous_runs / original.name
        self.assertEqual((previous / "checkpoints/section/output.json").read_text(), "checkpoints/section/output.json")

        restored_runs = self.root / "recovered"
        self.command("restore", original.name, runs=restored_runs)
        restored = restored_runs / original.name
        original_files = {
            file.relative_to(original): file.read_bytes()
            for file in original.rglob("*") if file.is_file() and file.name not in {"run.lock", "studio.lock"}
        }
        restored_files = {file.relative_to(restored): file.read_bytes() for file in restored.rglob("*") if file.is_file()}
        self.assertEqual(restored_files, original_files)
        self.assertNotEqual(self.command("restore", original.name, runs=restored_runs, check=False).returncode, 0)
        self.assertEqual((restored / "checkpoints/section/output.json").read_text(), "second version")

    def test_skips_both_studio_and_worker_locks(self):
        studio = self.make_run("studio-123")
        worker = self.make_run("worker-123")
        idle = self.make_run("idle-123")
        manifest = idle / "manifest.json"
        legacy = json.loads(manifest.read_text())
        del legacy["runId"]
        manifest.write_text(json.dumps(legacy))
        with (studio / "studio.lock").open("w") as studio_lock, (worker / "run.lock").open("w") as worker_lock:
            for handle in (studio_lock, worker_lock):
                fcntl.flock(handle, fcntl.LOCK_EX)
            result = self.command("backup")
            self.assertIn("Skipping active run studio-123", result.stdout)
            self.assertIn("Skipping active run worker-123", result.stdout)
            self.assertEqual([s["tags"] for s in self.snapshots()], [["narrivoy-onboarding", idle.name]])
        self.command("backup")
        self.assertEqual(len(self.snapshots()), 3)
        restored = self.root / "legacy"
        result = self.command("restore", idle.name, runs=restored)
        self.assertIn("needs its run ID added", result.stdout)
        self.assertEqual((restored / idle.name / "manifest.json").read_bytes(), manifest.read_bytes())


if __name__ == "__main__":
    unittest.main()
