"""Read only. Report health evidence to the trusted receiver, never authorize work."""
import hashlib
import json
import os
from pathlib import Path
import re
from uuid import UUID

from admission import protected, require
from doctor_receipt import trusted_path


def scope_for(target):
    for name in ('company', 'issue', 'assignee'):
        require(str(UUID(target[name])) == target[name], 'invalid identity')
    require(type(target['version']) is int and target['version'] > 0, 'invalid version')
    for name, pattern in [('project', '[a-z][a-z0-9-]{0,63}'),
                          ('selector', 'Feature:[A-Z][A-Za-z0-9]{0,160}Test'),
                          ('candidate', '[0-9a-f]{40}'), ('host', '[a-z][a-z0-9-]{0,62}'),
                          ('approval', '[0-9a-f]{64}'), ('manifest', '[0-9a-f]{64}')]:
        require(re.fullmatch(pattern, target[name]), 'invalid scope')
    return {k: target[k] for k in ('company', 'issue', 'version', 'assignee', 'project',
                                    'selector', 'candidate', 'host', 'approval', 'manifest')}


def bind(target):
    scope = scope_for(target)
    return hashlib.sha256(json.dumps(scope, sort_keys=True).encode()).hexdigest()


def read_private(path, limit=8192):
    protected(path)
    with path.open('rb') as stream:
        data = stream.read(limit + 1)
    require(len(data) <= limit, 'oversized evidence')
    return data


def check_log(data, project, selector):
    lines = [line for line in data.decode().splitlines() if line.strip()]
    verdicts = [line for line in lines if line.lstrip().startswith('doctor:')]
    require(verdicts == ['doctor: all checks passed'] and lines[-1] == verdicts[0],
            'missing or contradictory verdict')
    allowed = (r'ok +.+|note +.+|== [^=]+ ==|test databases present: [0-9]+|'
               r'heavy slots: [1-9]\d* configured, 0 in use|  (?:slot|light) \d+ +free|'
               r'light slots \(filtered runs only, [0-9]+g each\): [1-9]\d* configured|'
               r'queue: empty|authorized agent keys:| +IDENTITY +ADDED +FINGERPRINT +TYPE|'
               r' +[a-zA-Z0-9_-]+ +\d{4}-\d{2}-\d{2} +SHA256:[a-zA-Z0-9+/=]+ +[\w@.-]+|'
               r'test runs recorded: [0-9]+ \(last: [^()\r\n]+\)|'
               r'disk /: [0-9]+% used, [0-9.]+[A-Za-z]* free')
    require(all(re.fullmatch(allowed, line) and 'COULD NOT MEASURE' not in line
                and 'access: FAILED' not in line for line in lines[:-1]), 'adverse finding')
    tests = [line for line in lines if 'bf-selftest:' in line]
    require(len(tests) == 1 and re.fullmatch(r'ok +bf-selftest: [1-9]\d* passed, 0 failed',
                                             tests[0]), 'incomplete self-test')
    prefix = r'ok +' + re.escape(project) + r' +project\.env is assignments only; suites: '
    rows = [line for line in lines if re.match(prefix, line)]
    require(len(rows) == 1, 'missing or ambiguous project')
    match = re.fullmatch(prefix + r'([^;]+); db connection: [\w-]+', rows[0])
    require(match and selector in match[1].split(), 'filter absent')


def recover(root, target, current_digest):
    binding = bind(target)
    approval, manifest = target['approval'], target['manifest']
    folder = root / approval
    protected(root, True)
    protected(folder, True)
    claim = json.loads(read_private(folder / 'claim.json'))
    require(claim.get('binding') == binding and claim['approval'] == approval and
            claim['manifest'] == manifest, 'wrong claim')
    raw = read_private(folder / 'process.json')
    terminal = folder / 'terminal.json'
    if os.path.lexists(terminal):
        require(read_private(terminal) == raw, 'conflicting receipt')
    result = json.loads(raw)
    require(type(claim['started']) is int and type(result['finished']) is int and
            0 < claim['started'] <= result['finished'], 'invalid timestamps')
    require(result['approval'] == approval and result['before'] == result['after'] == manifest
            and type(result['exitCode']) is int and result['exitCode'] == 0 and
            result['verdict'] == 'pass', 'incomplete or failed doctor')
    log = read_private(folder / 'doctor.log', 4 << 20)
    digest = hashlib.sha256(log).hexdigest()
    require(result['logSha256'] == digest, 'log mismatch')
    check_log(log, target['project'], target['selector'])
    require(current_digest() == manifest, 'manifest changed')
    return dict(kind='doctor-health-v1', binding=binding, approval=approval, manifest=manifest,
                candidate=target['candidate'], logSha256=digest, finished=result['finished'],
                exitCode=0, verdict='pass')


def operator_read(target):
    require(os.geteuid() == 0, 'operator required')

    def current():
        path = Path('/srv/buildfarm/state/deployed.manifest')
        for parent in path.parents:
            trusted_path(parent, True)
        trusted_path(path)
        return hashlib.sha256(path.read_bytes()).hexdigest()

    return recover(Path('/var/lib/paperclip-doctor-receipts'), target, current)
