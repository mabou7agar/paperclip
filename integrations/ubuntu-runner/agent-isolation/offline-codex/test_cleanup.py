"""Exercise launcher settlement with shell stubs only, without Docker or root."""
import subprocess
import tempfile
import unittest
from pathlib import Path


class CleanupTest(unittest.TestCase):
    def test_wait_receipt(self):
        launcher = Path(__file__).with_name('qualify.sh').read_text()
        wait = launcher[launcher.index('status=$(timeout 10 docker wait'):]
        for output, exit_code, ok in [('0', 124, False), ('1', 0, False), ('', 0, False), ('0', 0, True)]:
            with self.subTest(output=output, exit_code=exit_code):
                result = subprocess.run(['bash', '-c', """
cid=test
timeout() { echo "$value"; return "$code"; }
value=$1; code=$2
""" + wait, 'test', output, str(exit_code)])
                self.assertEqual(result.returncode == 0, ok)

    def test_ownership_and_settlement(self):
        launcher = Path(__file__).with_name('qualify.sh').read_text()
        functions = launcher[launcher.index('retain()'):launcher.index('trap cleanup')]
        cid = 'a' * 64
        for case, identity, expected in [
            ('collision', None, []), ('empty', '', []), ('short', cid[:12], []),
            ('daemon-down', cid, ['rm -f ' + cid]),
            ('mismatch', cid, ['rm -f ' + cid]),
            ('success', cid, ['rm -f ' + cid, 'unload', 'image rm pinned']),
        ]:
            with self.subTest(case=case), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                work = root / 'private'
                work.mkdir()
                for flag in ['creating', 'loaded']:
                    (work / flag).touch()
                if identity is not None:
                    (work / 'container.id').write_text(identity)
                result = subprocess.run(['bash', '-c', functions + """
set -eu
work=$PWD; log=$PWD/../events; name=incumbent; image=pinned
touch "$log"
timeout() { shift; "$@"; }
docker() {
    echo "$*" >>"$log"
    case "$mode" in daemon-down) return 1;; mismatch) echo other;; *) echo "$3";; esac
}
apparmor_parser() { echo unload >>"$log"; }
mode=$1
cleanup
""", 'test', case], cwd=work, capture_output=True, text=True)
                self.assertEqual(result.returncode, 0 if case == 'success' else 1, result.stderr)
                self.assertEqual((root / 'events').read_text().splitlines(), expected)
                self.assertEqual(work.exists(), case != 'success')


if __name__ == '__main__':
    unittest.main()
