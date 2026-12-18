import hashlib
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import Mock, patch
from uuid import uuid4

import deliver
import receive


class Delivery(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.repo = self.root / "author"
        self.repo.mkdir()
        self.git("init", "-q", "--template=")
        (self.repo / "file").write_text("original")
        self.git("add", "file")
        self.git("commit", "-qm", "base")
        self.base = self.git("rev-parse", "HEAD").strip().decode()
        (self.repo / "file").write_text("reviewed")
        self.git("commit", "-qam", "change")
        self.head = self.git("rev-parse", "HEAD").strip().decode()
        self.digest = hashlib.sha256(self.git("diff", "--abbrev=10", self.base, self.head)).hexdigest()
        self.key = "a" * 64

    def git(self, *args):
        return receive.git(self.repo, "-c", "user.name=Fixture", "-c", "user.email=a@example.invalid", *args)

    def canonical(self):
        return hashlib.sha256(self.git("diff", "--no-ext-diff", "--no-textconv",
                                      "--no-renames", "--full-index", "--binary",
                                      self.base, self.head, "--")).hexdigest()

    def transfer(self, digest):
        with tempfile.TemporaryFile() as stream:
            subprocess.run(["sh", Path(__file__).with_name("export.sh"), self.repo,
                            self.base, self.head, self.canonical()], check=True, stdout=stream)
            stream.seek(0)
            return receive.receive(self.root, self.key, self.base, self.head, digest, 10, stream, self.canonical())

    def test_exact_checkout(self):
        (self.repo / "file").write_text("unreviewed")
        (self.repo / "secret").write_text("untracked")
        self.assertEqual(self.transfer(self.digest)["files"], 1)
        repo = self.root / self.key
        self.assertEqual((repo / "file").read_text(), "reviewed")
        self.assertFalse((repo / "secret").exists())
        self.assertEqual(receive.git(repo, "status", "--porcelain"), b"")
        with self.assertRaisesRegex(ValueError, "already staged"):
            receive.receive(self.root, self.key, self.base, self.head, self.digest, 10, None, self.canonical())

    def test_wrong_digest(self):
        with self.assertRaisesRegex(ValueError, "diff mismatch"):
            self.transfer("0" * 64)
        self.assertFalse((self.root / self.key).exists())

    def test_history_exclusion(self):
        (self.repo / "file").write_text("private draft")
        self.git("commit", "-qam", "draft")
        draft = self.git("rev-parse", "HEAD").decode().strip()
        (self.repo / "file").write_text("reviewed")
        self.git("commit", "-qam", "finish")
        self.head = self.git("rev-parse", "HEAD").decode().strip()
        self.transfer(self.digest)
        target = self.root / self.key
        with self.assertRaises(subprocess.CalledProcessError):
            receive.git(target, "cat-file", "-e", draft)
        self.assertEqual(receive.git(target, "rev-parse", "HEAD").decode().strip(), self.head)

    def test_invalid_export(self):
        self.base, self.head = self.head, self.base
        with self.assertRaises(subprocess.CalledProcessError):
            self.transfer(self.digest)
        self.base, self.head = self.head, self.base
        (self.repo / ".git/objects/info/alternates").touch()
        with self.assertRaises(subprocess.CalledProcessError):
            self.transfer(self.digest)

    def test_invalid_inbox(self):
        (self.root / "events").mkdir()
        for item in ("directory", "link", "oversize"):
            event = self.root / item
            if item == "directory":
                event.mkdir()
            elif item == "link":
                event.symlink_to("missing")
            else:
                event.write_bytes(b"a" * 16385)
            deliver.consume(self.root, event, self.fail)
        self.assertEqual(len(list(self.root.glob("events/invalid-*"))), 3)

    def test_attribute_drift(self):
        (self.repo / ".gitattributes").write_text("file ident\n")
        (self.repo / "file").write_text("$Id$\n")
        self.git("add", ".")
        self.git("commit", "-qm", "ident")
        self.head = self.git("rev-parse", "HEAD").decode().strip()
        digest = hashlib.sha256(self.git("diff", "--abbrev=10", self.base, self.head)).hexdigest()
        with self.assertRaisesRegex(ValueError, "checkout drift"):
            self.transfer(digest)

    def test_canonical(self):
        with patch.object(self, "canonical", side_effect=[self.canonical(), "0"*64]):
            with self.assertRaisesRegex(ValueError, "canonical mismatch"):
                self.transfer(self.digest)

    def test_gitlink(self):
        self.git("update-index", "--add", "--cacheinfo", "160000", self.head, "nested")
        self.git("commit", "-qm", "gitlink")
        self.head = self.git("rev-parse", "HEAD").decode().strip()
        with self.assertRaisesRegex(ValueError, "unsafe tree"):
            self.transfer(self.digest)

    def test_link(self):
        (self.repo / "link").symlink_to("file")
        self.git("add", "link")
        self.git("commit", "-qm", "link")
        self.head = self.git("rev-parse", "HEAD").strip().decode()
        with self.assertRaisesRegex(ValueError, "unsafe tree"):
            self.transfer(self.digest)

    def test_stale_and_duplicate(self):
        g = {k: str(uuid4()) for k in ("company", "project", "issue", "parent", "review",
                                      "authorRun", "leadComment")}
        g.update(base=self.base, head=self.head, diff=self.digest, canonical=self.canonical(), abbrev=10, issueVersion=1,
                 parentVersion=1, repository="task-repo-" + "0"*24, action="stage-only",
                 issueUpdated="2026-01-01 00:00:00+00", parentUpdated="2026-01-01 00:00:00+00",
                 timeline=self.key, verdictHash=self.key, decisionHash=self.key, runner="fixture")
        for name in ("events", "jobs"):
            (self.root / name).mkdir()
        send = Mock(side_effect=ValueError("uncertain"))
        for version in (1, 1, 2):
            g["issueVersion"] = version
            event = self.root / "grant"
            event.write_text(json.dumps(g))
            event.chmod(0o600)
            deliver.consume(self.root, event, send)
        self.assertEqual(send.call_count, 1)
        self.assertEqual(len(list(self.root.glob("events/*/hold"))), 1)
        with patch("subprocess.check_output", return_value=b""):
            with self.assertRaisesRegex(ValueError, "authority changed"):
                deliver.verify(g, "db")
        with self.assertRaisesRegex(ValueError, "unexpected grant"):
            deliver.identity(dict(g, extra=True))
        policy = dict(company=g["company"], runner="fixture", database="db", app="app",
                      projects={g["project"]: "test"})
        with patch.object(deliver, "verify"), patch("subprocess.run") as run, patch(
                "subprocess.check_output", return_value=b'{"key":"other"}'):
            run.side_effect = lambda *a, **kw: kw["stdout"].write(b"pack")
            with self.assertRaisesRegex(ValueError, "receipt mismatch"):
                deliver.deliver(g, self.key, policy)
        receipt = dict(key=self.key, base=self.base, head=self.head, diff=self.digest,
                       canonical=g["canonical"])
        with patch.object(deliver, "verify", side_effect=[None, None, ValueError("revoked")]), patch(
                "subprocess.run") as run, patch("subprocess.check_output", return_value=json.dumps(receipt)):
            run.side_effect = lambda *a, **kw: kw["stdout"].write(b"pack")
            with self.assertRaisesRegex(ValueError, "revoked"):
                deliver.deliver(g, self.key, policy)
        g["issue"] = str(uuid4())
        event.write_text(json.dumps(g))
        event.chmod(0o600)
        deliver.consume(self.root, event, lambda _, key: {"key": key})
        job = self.root / "jobs" / deliver.identity(g)
        self.assertEqual(json.loads((job / "staged").read_text())["key"], job.name)
        with self.assertRaisesRegex(ValueError, "policy"):
            deliver.deliver(g, self.key, dict(company="another"))
        with self.assertRaises(ValueError):
            deliver.identity(dict(g, head="--help"))


if __name__ == "__main__":
    unittest.main()
