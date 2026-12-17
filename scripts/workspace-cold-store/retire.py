"""One fenced native retirement request per verified workspace revision."""
import json
import os
import re
import stat

from budget import pinned
from store import UID, verify


def confirm(location, source, snapshot):
    if not stat.S_ISDIR(snapshot.lstat().st_mode):
        raise ValueError('invalid archive')
    with pinned(location) as current:
        if not os.path.samestat(os.fstat(source), os.fstat(current)):
            raise ValueError('workspace changed')
        verify(current, snapshot)


def request(guard, row, check):
    confirmed = False
    result = None
    with guard(row) as proc:
        for line in proc.stdout:
            if line.startswith('CHECK '):
                token = line.strip()[6:]
                if confirmed or not re.fullmatch('[0-9a-f]{64}', token):
                    raise RuntimeError('invalid challenge')
                check()
                proc.stdin.write(token+'\n')
                proc.stdin.close()
                confirmed = True
            elif line.startswith('RESULT '):
                result = json.loads(line[7:])
        if proc.wait() or result is None or (result['expired'] and not confirmed):
            raise RuntimeError('missing native confirmation')
    return result


def retire(guard, store, location, key, row, check_history, *, authorized=None):
    if authorized is not None and authorized.get(row[0]) != key:
        return
    receipt = store/('verified-'+key)
    snapshot = store/'copies'/('snap-'+key)
    if receipt.read_text() != row[0]:
        raise ValueError('unbound receipt')
    previous = store/('retirement-'+key)
    if previous.exists():
        lines = previous.read_text().splitlines()
        if len(lines)!=2 or json.loads(lines[1]).get('skipReason')!='dirty_or_untracked_files':
            return
    attempt = store/('history-retirement-'+key)
    if attempt.exists():
        if authorized is None:
            return
        lines = attempt.read_text().splitlines()
        if len(lines)!=2 or lines[0]!='pending':
            return
        outcome = json.loads(lines[1])
        if (type(outcome) is not dict or set(outcome)!={'expired','skipReason','reclaimedBytes'}
                or outcome['expired'] is not False or outcome['skipReason']!='restore_point_too_large'
                or type(outcome['reclaimedBytes']) is not int or outcome['reclaimedBytes']!=0):
            return
        attempt = store/('boundary-retirement-'+key)
    try:
        journal = attempt.open('x')
    except FileExistsError:
        return
    with journal:
        journal.write('pending\n')
        journal.flush()
        os.fsync(journal.fileno())
        with pinned(store) as parent:
            os.fsync(parent)
        with pinned(location) as source:
            if os.fstat(source).st_uid != UID:
                raise ValueError('unexpected owner')
            def check():
                confirm(location, source, snapshot)
                check_history()
            check()
            result = request(guard, row, check)
        journal.write(json.dumps(result)+'\n')
        journal.flush()
        os.fsync(journal.fileno())
        print(row[0], key, result, flush=True)
