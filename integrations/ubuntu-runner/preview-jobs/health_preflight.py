"""Executed by the trusted board on the fixed runner under a bounded service."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import sys


def check_tree(base, target):
    raw = (base / 'state/deployed.manifest').read_bytes()
    if hashlib.sha256(raw).hexdigest() != target['manifest']:
        raise ValueError('manifest drift')
    paths = set()
    for row in raw.decode().splitlines():
        name, blob, *_ = row.split('\t')
        path = base / name
        if name in paths or path.resolve() != path or base not in path.parents:
            raise ValueError('invalid manifest')
        paths.add(name)
        data = path.read_bytes()
        if hashlib.sha1(b'blob %d\0' % len(data) + data).hexdigest() != blob:
            raise ValueError('file drift')
    project = 'projects/' + target['project'] + '/project.env'
    if not {project, 'tools/bf', 'tools/bf-selftest', 'tools/bf-access'} <= paths:
        raise ValueError('incomplete manifest')
    suites = [s.split('=', 1)[1].strip('"').split() for s in (base/project).read_text().splitlines()
              if s.startswith('BF_TEST_SUITES=')]
    if len(suites) != 1 or suites[0].count(target['selector']) != 1:
        raise ValueError('unverified filter')


def idle_locks(base):
    slots = base/'state/slots'
    locks = []
    try:
        for path in [base/'state/deploy.gate', base/'state/deploy.lock', slots/'exclusive.lock',
                     slots/'queue.lock', *slots.glob('[0-9]*.lock'), *slots.glob('light[0-9]*.lock')]:
            if path.is_symlink() or not path.is_file():
                raise ValueError('invalid lock')
            stream = path.open('rb')
            locks.append(stream)
            fcntl.flock(stream, fcntl.LOCK_SH | fcntl.LOCK_NB)
        if (len(locks) < 5 or any(slots.glob('*.reserved')) or
                any(any(d.iterdir()) for d in (slots/'queue', slots/'exclusive', base/'previews'))):
            raise ValueError('busy or unknown')
    except Exception:
        for stream in locks:
            stream.close()
        raise
    return locks


def check_previous(receipts, target, correction, current_reader):
    """Permit one operator-attested correction of a failed indivisible gate."""
    from admission import protected, require
    from doctor_recovery import bind, read_private
    import re

    matches = []
    for folder in receipts.iterdir():
        protected(folder, True)
        claim = json.loads(read_private(folder/'claim.json'))
        if claim['manifest'] == target['manifest']:
            matches.append((folder, claim))
    if correction is None:
        if matches:
            raise ValueError('existing receipt or attempt')
        return
    require(len(matches) == 1, 'need exactly one prior attempt')
    folder, claim = matches[0]
    prior = correction['previousApproval']
    require(re.fullmatch('[a-f0-9]{64}', prior) and prior != target['approval']
            and folder.name == prior and claim['approval'] == prior and
            claim['binding'] == bind(dict(target, approval=prior)), 'different scope')
    old = correction['previousReader']
    require(re.fullmatch('[a-f0-9]{64}', old) and old != current_reader
            and correction['reviewedReader'] == current_reader
            and correction['approvedFullCheck'] is True, 'no approved change')
    raw = read_private(folder/'terminal.json')
    require(raw == read_private(folder/'process.json'), 'conflicting receipts')
    result = json.loads(raw)
    log = read_private(folder/'doctor.log', 4 << 20)
    require(result['approval'] == prior and result['verdict'] == 'hold'
            and type(result['exitCode']) is int and result['exitCode'] == 1
            and result['before'] == result['after'] == target['manifest']
            and result['logSha256'] == correction['failedLog'] == hashlib.sha256(log).hexdigest()
            and log.rstrip().splitlines()[-1] == b'doctor: FAILED', 'unverified failure')


def preflight():
    base = Path('/srv/buildfarm')
    modules = Path('/opt/paperclip/doctor')
    target, expected, *extra = json.load(sys.stdin)
    correction, = extra or [None]
    for folder in (modules, *modules.parents):
        if folder.is_symlink() or folder.stat().st_uid or folder.stat().st_mode & 0o022:
            raise ValueError('unsafe directory')
    if set(expected) != {f.name for f in modules.iterdir()}:
        raise ValueError('unexpected module')
    for name, digest in expected.items():
        f = modules/name
        if (f.is_symlink() or f.stat().st_uid or f.stat().st_mode & 0o022 or
                hashlib.sha256(f.read_bytes()).hexdigest() != digest):
            raise ValueError('unsafe module')
    sys.path.insert(0, str(modules))
    from doctor_receipt import operator_capture
    from doctor_recovery import bind
    bind(target)
    locks = idle_locks(base)
    check_tree(base, target)
    receipts = Path('/var/lib/paperclip-doctor-receipts')
    from admission import protected
    protected(receipts, True)
    fcntl.flock(os.open(receipts, os.O_RDONLY | os.O_DIRECTORY),
                fcntl.LOCK_EX | fcntl.LOCK_NB)
    check_previous(receipts, target, correction, expected['doctor_receipt.py'])
    for lock in locks[2:]:
        lock.close()
    locks[0].close()
    return target, locks, operator_capture


def main():
    try:
        target, locks, operator_capture = preflight()
    except Exception as exc:
        print(json.dumps(dict(admitted=False, reason=type(exc).__name__)))
        return
    print(json.dumps(operator_capture(target['approval'], target['manifest'], target=target)))


if __name__ == '__main__':
    main()
