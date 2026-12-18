"""Exercise the added shell blocks on Linux with fixed command doubles."""
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest


@unittest.skipUnless(shutil.which('flock'), 'Linux buildfarm lock required')
class RunnerPatch(unittest.TestCase):
    def test_cache_before_claim(self):
        added = '\n'.join(line[1:] for line in Path(__file__).with_name('admission.patch').read_text().splitlines()
                          if line.startswith('+') and not line.startswith('+++'))
        added = added.replace('/usr/bin/python3 -IB /opt/paperclip-preview-jobs/admission.py', 'grant')
        added = added.replace('/var/lib/paperclip-checks/', './')
        # Restore the unchanged cache lookup around the added cache-miss branch.
        added = added.replace('        if [ "$admitted_by" = reviewed ]; then',
                              '      if ! "$DEPS" path "$project" "$kind" "$key" >/dev/null; then\n'
                              '        if [ "$admitted_by" = reviewed ]; then')
        added = added.replace('  local execution_filter=', '      fi\n  local execution_filter=')
        show = added.index('  "$runner" --describe')
        code = r"""
set -eu
mkdir grants
die() { echo "$1" >&2; exit 65; }
docker() { echo pinned; }
grant() { echo "$1" >>journal; echo "$expected"; }
deps() { if [ "$1" = key ]; then echo "$1" >>journal; echo "$actual"; else echo /vendor; fi; }
runner_stub() { printf '%s' "$PHPUNIT_FILTER"; }
run() {
local project=sample identity=qa suite=Feature filter=DraftTest suite_ok=0 mode=serial
local commit=abc full_sha=abc BF_ROOT=/srv/buildfarm db_mode=run exclusive=0
local DEPS=deps kind=vendor appsrc=src vendor_lower=/vendor node_lower=/node BF_TEST_IMAGE=image
local expected actual
expected=$(printf '%064d' 1)
actual=$1
""" + added[:show] + '\n' + added[added.index('    PHPUNIT_FILTER='):] + '\nrunner_stub\n}\nrun "$1"'
        for value in (0, 1):
            with tempfile.TemporaryDirectory() as work:
                result = subprocess.run(['bash', '-c', code, 'test', f'{value:064d}'], cwd=work,
                                        text=True, capture_output=True, timeout=10)
                journal = (Path(work) / 'journal').read_text().splitlines()
                if value:
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual(journal, ['check', 'check', 'key', 'claim'])
                    self.assertEqual(result.stdout, r'/(?:^|\\)DraftTest::/')
                else:
                    self.assertEqual(result.returncode, 65, result.stderr)
                    self.assertIn('receipt mismatch', result.stderr)
                    self.assertNotIn('claim', journal)
