from datetime import datetime, timezone
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock
from cleanup import expired, execute, filters, sweep

ROW = dict(Expired=True, ID='a'*25, Type='regular', Shared=False, Mutable=False, Reclaimable=True)


class CleanupTest(unittest.TestCase):
    def test_last_use_ignored_by_buildx_du(self):
        now = datetime(2026, 12, 17, tzinfo=timezone.utc).timestamp()
        old = '2026-12-01T00:41:10.6486275Z'
        row = dict(ROW, CreatedAt=old, LastUsedAt=old, InUse=False)
        self.assertTrue(expired(row, now))
        for change in [dict(LastUsedAt=None), dict(InUse=True), dict(Shared=True),
                       dict(LastUsedAt='2026-12-16T23:59:01Z'),
                       dict(CreatedAt='2026-12-17T00:00:01Z')]:
            self.assertFalse(expired({**row, **change}, now))

    def test_private_only(self):
        protected = [dict(ROW, **change) for change in [
            dict(Expired=False), dict(Shared=True), dict(Mutable=True), dict(Reclaimable=False),
            dict(Type='frontend'), dict(Type='exec.cachemount'), dict(ID='.*')]]
        private = json.dumps(ROW)
        run = Mock(side_effect=['\n'.join(map(json.dumps, protected+[ROW])),
                                private, ROW['ID']+' 16MB', ''])
        self.assertEqual(sweep(run, True)['removed'], [ROW['ID']])
        self.assertEqual(run.call_args_list[2].args,
                         ('prune', '--force', '--filter', 'type=regular', '--filter',
                          'until=168h', '--filter', 'id='+ROW['ID']))
        with self.assertRaises(ValueError):
            filters('.*')

    def test_concurrent_refresh_during_prune(self):
        row = json.dumps(ROW)
        for found, bucket in [(row, 'retained'), ('', 'unconfirmed')]:
            run = Mock(side_effect=[row, row, 'Total: 0B', found])
            report = sweep(run, True)
            self.assertFalse(report['removed'])
            self.assertEqual(report[bucket], [ROW['ID']])
            self.assertEqual(run.call_args.args, ('du', '--filter', 'id='+ROW['ID'],
                                                  '--format', '{{json .}}'))

    def test_alert_even_when_timer_fires_early(self):
        with tempfile.TemporaryDirectory() as d:
            state = Path(d)
            (state / 'last-sweep').write_text('10')
            run = Mock()
            with unittest.mock.patch('builtins.print') as alert:
                execute(state, True, run, lambda: 40, lambda: 3599)
            alert.assert_called_once()
            run.assert_not_called()

    def test_stale_selection(self):
        for response in ['', json.dumps(dict(ROW, Shared=True)),
                         json.dumps(dict(ROW, ID='z'*25)),
                         '\n'.join([json.dumps(ROW)]*2)]:
            run = Mock(side_effect=[json.dumps(ROW), response])
            self.assertFalse(sweep(run, True)['removed'])
            self.assertEqual(run.call_count, 2)

    def test_dry_run_and_cadence(self):
        with tempfile.TemporaryDirectory() as d:
            state = Path(d)
            run = Mock(return_value=json.dumps(ROW))
            execute(state, False, run, lambda: 48)
            self.assertFalse(list(state.iterdir()))
            self.assertEqual(run.call_count, 1)
            run.return_value = ''
            for now, usage in [(1, 39), (3601, 39), (3602, 40), (3603, 41), (90003, 38)]:
                execute(state, True, run, lambda: usage, lambda: now)
            self.assertEqual(run.call_count, 4)

    def test_failed_inventory_keeps_checkpoint(self):
        with tempfile.TemporaryDirectory() as d:
            with self.assertRaises(ValueError):
                execute(Path(d), True, Mock(return_value='invalid'))
            self.assertFalse(list(Path(d).iterdir()))
