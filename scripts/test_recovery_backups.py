import gzip
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from recovery_backups import reduce_snapshot


class Retention(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.folder = self.root / "release-a/recovery/data/instances/default/data/backups"
        self.folder.mkdir(parents=True)
        self.files = [self.folder / f"paperclip-{stamp}.sql.gz" for stamp in
                      ["20260101-010000", "20260101-220000", "20260102-010000"]]
        for path in self.files:
            path.write_bytes(gzip.compress(b"fixture"))

    def test_only_older_same_day_and_idempotent(self):
        reduce_snapshot(self.root, "release-a")
        self.assertTrue(all(p.exists() for p in self.files))
        reduce_snapshot(self.root, "release-a", True)
        reduce_snapshot(self.root, "release-a", True)
        self.assertEqual(sorted(self.folder.iterdir()), self.files[1:])

    def test_corrupt_or_linked_backup_preserves_older(self):
        latest = self.files[1]
        latest.write_bytes(b"broken")
        with self.assertRaises(gzip.BadGzipFile):
            reduce_snapshot(self.root, "release-a", True)
        latest.unlink()
        latest.symlink_to(self.files[2])
        with self.assertRaises(ValueError):
            reduce_snapshot(self.root, "release-a", True)
        self.assertTrue(self.files[0].exists())

    def test_path_escape_refused(self):
        (self.root / "other").symlink_to(self.root / "release-a")
        for name in ("other", "../release-a"):
            with self.assertRaises((OSError, ValueError)):
                reduce_snapshot(self.root, name, True)
