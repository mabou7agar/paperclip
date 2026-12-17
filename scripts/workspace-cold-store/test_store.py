import os
from budget import pinned, budget, GIB
from unittest.mock import patch, Mock
import subprocess
import tempfile
import unittest
from pathlib import Path

from store import UID, archive, restore, verify


@unittest.skipUnless(os.getuid()==0, 'isolated Linux root fixture')
class Archive(unittest.TestCase):
    def test_roundtrip(self):
        with tempfile.TemporaryDirectory() as base:
            root = Path(base)
            root.chmod(0o711)
            copies = root/'copies'
            copies.mkdir()
            os.chown(copies, UID, UID)
            for label in ['a','b']:
                src = root/label
                pack = src/'.paperclip-repositories/repo-123456789abc/.git/objects/pack'/('pack-'+'1'*40+'.pack')
                pack.parent.mkdir(parents=True)
                pack.write_bytes(b'a'*1048576)
                pack.chmod(0o444)
                (src/'proof').write_text(label)
                (src/'link').symlink_to('proof')
                subprocess.run(['chown','-Rh','1000:1000',src],check=True)
                with pinned(src) as fd:
                    saved = archive(fd,copies,'snap-'+label)
                saved_pack = saved/pack.relative_to(src)
                self.assertFalse(saved_pack.samefile(pack))
                if label=='a':
                    first = saved_pack
                else:
                    self.assertTrue(first.samefile(saved_pack))
                self.assertEqual(pack.stat().st_uid,UID)
                restored = root/('restore-'+label)
                restore(saved,restored)
                self.assertEqual((restored/'link').read_text(),label)
                (restored/'proof').write_text('changed')
                with self.assertRaises(ValueError):
                    verify(saved,restored)
                self.assertEqual((src/'proof').read_text(),label)
    def test_boundary(self):
        with tempfile.TemporaryDirectory() as base:
            root = Path(base)
            src = root/'src'
            src.mkdir()
            with pinned(src) as fd:
                src.rename(root/'old')
                src.symlink_to('/etc')
                self.assertEqual(os.fstat(fd).st_ino, (root/'old').stat().st_ino)
                with self.assertRaises(OSError), pinned(src):
                    pass
            (root/'copies.raw').touch()
            with (root/'copies.raw').open('wb') as stream:
                stream.truncate(4*GIB)
            with patch.object(Path,'is_mount',return_value=True), patch('budget.shutil.disk_usage',return_value=Mock(total=3*GIB,free=17*GIB)):
                with self.assertRaises(RuntimeError),budget(root):
                    pass

    def test_seed_aliases_do_not_leak(self):
        with tempfile.TemporaryDirectory() as base:
            root = Path(base)
            root.chmod(0o711)
            copies = root/'copies'
            copies.mkdir()
            os.chown(copies, UID, UID)
            src = root/'src'
            src.mkdir()
            a, b = src/'A', src/'B'
            a.write_text('same')
            os.link(a,b)
            subprocess.run(['chown','-R','1000:1000',src],check=True)
            seed = archive(src,copies,'snap-first')
            self.assertTrue((seed/'A').samefile(seed/'B'))
            b.unlink()
            b.write_text('same')
            os.chown(b,UID,UID)
            with self.assertRaises(ValueError):
                verify(src,seed)
            saved = archive(src,copies,'snap-second')
            restored = root/'restored'
            restore(saved,restored)
            (restored/'A').write_text('changed')
            self.assertEqual((restored/'B').read_text(),'same')

    def test_owner_loss(self):
        with tempfile.TemporaryDirectory() as base:
            root = Path(base)
            root.chmod(0o711)
            src = root/'src'
            src.mkdir()
            os.chown(src,UID,UID)
            (src/'foreign').write_text('same')
            (src/'foreign').chmod(0o644)
            os.chown(src/'foreign',1001,UID)
            with self.assertRaisesRegex(ValueError,'ownership'):
                restore(src,root/'copy')
