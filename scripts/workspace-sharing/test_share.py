import os
from pathlib import Path
import tempfile
import unittest
import time
from concurrent.futures import ThreadPoolExecutor

from share import scan, Report


class IsolatedWorkspaceTest(unittest.TestCase):
    def test_project(self):
        with tempfile.TemporaryDirectory(dir=os.environ['COW_TEST_ROOT']) as tmp:
            root = Path(tmp)
            a,b = root/'task-a',root/'task-b'
            for workspace in (a,b):
                vendor = workspace/'source/vendor/pkg'
                vendor.mkdir(parents=True)
                (vendor/'library').write_bytes(b'library'*1500)
                (workspace/'source/config').write_text(workspace.name)
                (workspace/'.git').write_text('gitdir: '+workspace.name)
                (workspace/'large').write_bytes(b'Z'*(17*1024*1024))
                (workspace/'ro').write_bytes(b'R'*4096)
                (workspace/'ro').chmod(0o444)
                (workspace/'session').write_text('private')
                os.link(workspace/'session',workspace/'alias')
                (workspace/'external').symlink_to(root)
            def sweep(start=0):
                fd = os.open(root,os.O_DIRECTORY)
                try:
                    report = Report()
                    scan(fd,start,report)
                    return report
                finally:
                    os.close(fd)
            result = sweep()
            self.assertEqual(result.matched_bytes,17*1024*1024+10500+4096)
            self.assertEqual(result.different,2)
            self.assertEqual(sweep(time.time_ns()+1).compared,0)
            self.assertEqual((b/'source/config').read_text(),'task-b')
            rel = 'source/vendor/pkg/library'
            self.assertNotEqual((a/rel).stat().st_ino,(b/rel).stat().st_ino)
            with ThreadPoolExecutor(2) as jobs:
                left = jobs.submit((a/rel).write_bytes,b'worker-a')
                right = jobs.submit((b/rel).write_bytes,b'worker-b')
                left.result()
                right.result()
            self.assertEqual((a/rel).read_bytes(),b'worker-a')
            self.assertEqual((b/rel).read_bytes(),b'worker-b')
            self.assertEqual((a/'session').stat().st_nlink,2)
            self.assertTrue((b/'external').is_symlink())
            self.assertEqual((a/'.git').read_text(),'gitdir: task-a')
            self.assertEqual((b/'.git').read_text(),'gitdir: task-b')

    def test_racing_write(self):
        from threading import Barrier
        from share import share
        with tempfile.TemporaryDirectory(dir=os.environ['COW_TEST_ROOT']) as tmp:
            a, b = Path(tmp)/'a', Path(tmp)/'b'
            payload = b'x'*(8*1024*1024)
            for path in (a, b):
                path.write_bytes(payload)
            start = Barrier(2)
            def write():
                with b.open('r+b', buffering=0) as writer:
                    start.wait()
                    for offset in range(0, len(payload), 4096):
                        os.pwrite(writer.fileno(), b'y'*4096, offset)
            with ThreadPoolExecutor(1) as jobs, a.open('rb') as src, b.open('rb') as dst:
                future = jobs.submit(write)
                start.wait()
                share(src.fileno(), dst.fileno(), a.stat().st_dev, Report())
                future.result()
            self.assertEqual(a.read_bytes(), payload)
            self.assertEqual(b.read_bytes(), b'y'*len(payload))
