import hashlib
import json
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
from doctor_receipt import capture


class ReceiptTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.digest = 'b' * 64
        self.key = 'a' * 64

    def test_completed_claim_is_durable_and_single_use(self):
        body = b'private output\ndoctor: all checks passed\n'

        def run(stream):
            stream.write(body)
            return 0

        result = capture(self.root, self.key, self.digest, lambda: self.digest, run)
        folder = self.root / self.key
        self.assertEqual(result, json.loads((folder / 'terminal.json').read_bytes()))
        self.assertEqual(result['logSha256'], hashlib.sha256(body).hexdigest())
        self.assertEqual(result['verdict'], 'pass')
        with self.assertRaises(FileExistsError):
            capture(self.root, self.key, self.digest, lambda: self.digest, self.fail)

    def test_uncertain_exit_drift_or_incomplete_result_is_held(self):
        for index, (code, last, drift) in enumerate([
            (0, b'timestamp', False), (0, b'doctor: ok, with warnings', False),
            (1, b'doctor: all checks passed', False), (0, b'doctor: all checks passed', True),
        ]):
            def run(stream):
                stream.write(last)
                return code
            values = iter([self.digest, 'c' * 64 if drift else self.digest])
            result = capture(self.root, str(index) * 64, self.digest, lambda: next(values), run)
            self.assertEqual(result['verdict'], 'hold')

    def test_preflight_and_interrupted_capture_never_relaunch(self):
        with self.assertRaises(ValueError):
            capture(self.root, 'e' * 64, self.digest, lambda: 'd' * 64, self.fail)

        def fail(stream):
            raise InterruptedError()

        with self.assertRaises(InterruptedError):
            capture(self.root, self.key, self.digest, lambda: self.digest, fail)
        self.assertFalse((self.root / self.key / 'terminal.json').exists())
        with self.assertRaises(FileExistsError):
            capture(self.root, self.key, self.digest, lambda: self.digest, self.fail)


if __name__ == '__main__':
    unittest.main()
