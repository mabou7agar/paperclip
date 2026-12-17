import os
from pathlib import Path
import shutil
import tempfile
import unittest
from gate import check


class GateTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        d = Path(tmp.name)
        self.a, self.b = d/'source', d/'stage'
        self.src = self.a/'task-1'
        self.dst = self.b/'task-1'
        self.src.mkdir(parents=True)
        (self.src/'config').write_text('A')
        self.receipt = d/'receipt'
        self.receipt.write_text('task-1 ok\n')

    def verify(self):
        check(self.a, self.b, self.receipt)

    def test_drift(self):
        shutil.copytree(self.src, self.dst)
        self.verify()
        f = self.src/'config'
        before = f.stat()
        f.write_text('B')
        os.utime(f, ns=(before.st_atime_ns, before.st_mtime_ns))
        tick = f.stat().st_ctime_ns
        os.utime(self.receipt, ns=(tick, tick))
        with self.assertRaisesRegex(ValueError, 'offline comparison'):
            self.verify()
        (self.b/'task-2').mkdir()
        with self.assertRaisesRegex(ValueError, 'inventory changed'):
            self.verify()

    def test_seed_alias(self):
        shutil.copy2(self.src/'config', self.src/'copy')
        shutil.copytree(self.src, self.dst)
        other = self.dst/'copy'
        other.unlink()
        os.link(self.dst/'config', other)
        shutil.copystat(self.src, self.dst)
        with self.assertRaisesRegex(ValueError, 'hardlink topology'):
            self.verify()
        other.unlink()
        shutil.copy2(self.src/'copy', other)
        shutil.copystat(self.src, self.dst)
        self.verify()
        (self.dst/'config').write_text('B')
        self.assertEqual(other.read_text(), 'A')
        os.link(other, self.b.parent/'outside')
        with self.assertRaisesRegex(ValueError, 'external destination'):
            self.verify()
