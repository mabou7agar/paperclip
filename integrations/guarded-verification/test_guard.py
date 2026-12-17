import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import Mock
from uuid import uuid4
from guard import evaluate, hashlib, Path
from buildfarm import inspect, json


class Admission(unittest.TestCase):
    def setUp(self):
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        self.root = Path(d.name).resolve()
        self.path = self.root / "ledger"
        self.p = {k: str(uuid4()) for k in ("company","project","review","lead","document","revision","issue")}
        digest = hashlib.sha256(b"delta").hexdigest()
        packet = "a"*40 + " " + digest + "\n```diff\ndelta\n```"
        actors = ["security", self.p["lead"], "cto"]
        self.p.update(candidate="a"*40, diff=digest, actors=actors, enabled=True, version=2,
                      scope="isolated-fake-only", payload_sha256="pin", app="app", runner="lab",
                      scenario="en-1280-fake-429", failed_receipt="failure")
        self.row = dict(card=str(uuid4()), document=packet, description=packet, sha="pin",
                        votes=[[a, s, packet, "approved", "succeeded"] for a, s in
                               zip(actors, ["review", "approval", "approval"])])
        self.db = Mock(return_value=[self.row])
        self.post = Mock()
        self.ready = Mock(return_value=True)

    def submit(self, apply=True):
        return evaluate(self.p, self.path, self.db, self.ready, self.post, apply=apply)

    def test_parallel_and_duplicate(self):
        self.assertEqual(self.submit(False), "eligible")
        self.post.assert_not_called()
        with ThreadPoolExecutor(4) as pool:
            results = list(pool.map(self.submit, [True]*4))
        self.assertEqual(results.count("submitted"), 1)
        self.post.assert_called_once_with("POST", "/api/issues/"+self.p["issue"]+"/interactions/"+self.row["card"]+"/accept", {})
        self.p.update(candidate="b"*40, failed_receipt="new")
        self.row["document"] = self.row["description"] = self.row["document"].replace("a"*40,"b"*40)
        for v in self.row["votes"]:
            v[2] = self.row["document"]
        self.assertEqual(self.submit(False),"already reserved")
        self.p.update(candidate="a"*40, failed_receipt="failure")
        self.row.update(card=str(uuid4()))
        self.assertEqual(self.submit(), "already reserved")

    def test_uncertain_outcome(self):
        self.post.side_effect = TimeoutError
        self.assertRaises(TimeoutError, self.submit)
        self.assertEqual(self.submit(), "already reserved")
        self.post.assert_called_once()

    def test_denials(self):
        for attr, value in [("enabled", False), ("scope","production"), ("candidate","b"*40),
                            ("payload_sha256","unknown"), ("actors",["a"]*3)]:
            old = self.p[attr]
            self.p[attr] = value
            self.assertRaises(ValueError, self.submit)
            self.p[attr] = old
        self.ready.return_value = False
        self.assertRaises(ValueError, self.submit)
        self.ready.return_value = True
        self.row["votes"][2][3] = "rejected"
        self.assertRaises(ValueError, self.submit)
        self.row["votes"].pop()
        self.assertRaises(ValueError, self.submit)
        self.post.assert_not_called()

    def test_changed_confirmation(self):
        self.db.side_effect = [[self.row],[dict(self.row, card=str(uuid4()))]]
        self.assertRaises(ValueError, self.submit)
        self.post.assert_not_called()

    def runner_fixture(self):
        for name in ("previews","state/slots/queue","state/slots/exclusive","evidence/previews/run/logs"):
            (self.root/name).mkdir(parents=True)
        (self.root/"runner").write_bytes(b"x")
        blob = hashlib.sha1(b"blob 1\0x").hexdigest()
        line = "runner\t"+blob
        (self.root/"state/deployed.manifest").write_text(line+"\ttime\tbase\n")
        path = self.root/"evidence/previews/run/logs/a.receipt.json"
        path.write_text(json.dumps(dict(schema="bf-preview.ai-error-receipt.v1",lang="en",width=1280,fake_status=429,ok=False)))
        self.p.update(base="base", disk_limit=84, manifest=hashlib.sha256((line+"\n").encode()).hexdigest(),
                      failed_receipt=hashlib.sha256(path.read_bytes()).hexdigest())
        return path

    def test_runner(self):
        path = self.runner_fixture()
        with unittest.mock.patch("buildfarm.shutil.disk_usage", return_value=Mock(used=83,free=17)) as disk:
            self.assertTrue(inspect(self.root,self.p))
            disk.return_value=Mock(used=84,free=16)
            self.assertFalse(inspect(self.root,self.p))
            disk.return_value=Mock(used=50,free=50)
            path.write_text(path.read_text().replace("false","true"))
            self.assertFalse(inspect(self.root,self.p))

    def test_incomplete_archive_and_order(self):
        import os
        self.runner_fixture()
        logs = self.root / "evidence/previews/run/logs"
        first = logs / "a.receipt.json"
        later = logs / "0.receipt.json"
        later.write_bytes(first.read_bytes()+b" ")
        os.utime(first, (10,10))
        os.utime(later, (20,20))
        self.ready.side_effect = lambda p: inspect(self.root, p)
        with unittest.mock.patch("buildfarm.shutil.disk_usage", return_value=Mock(used=50,free=50)):
            self.assertRaises(ValueError, self.submit)
            self.p["failed_receipt"] = hashlib.sha256(later.read_bytes()).hexdigest()
            self.assertEqual(self.submit(False), "eligible")
            hidden = self.root / "evidence/previews/other/logs"
            hidden.mkdir(parents=True)
            (hidden/"b.receipt.json").write_bytes(first.read_bytes().replace(b"false",b"true"))
            listing = os.listdir
            def denied(path):
                if path == hidden:
                    raise PermissionError
                return listing(path)
            with unittest.mock.patch("buildfarm.os.listdir", side_effect=denied):
                self.assertRaises(PermissionError, self.submit)
            self.assertRaises(ValueError, self.submit)
            self.post.assert_not_called()
