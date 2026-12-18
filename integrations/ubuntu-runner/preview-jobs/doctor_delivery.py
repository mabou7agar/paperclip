"""Use the existing operator spool and hash ledger for health receipts."""
import hashlib
import json
from pathlib import Path
import re
import subprocess

from admission import require
from doctor_recovery import bind, scope_for
from evidence import deliver

# Load only the installed, operator-owned reader matching this receiver.
READER = """
import hashlib,json,os,pathlib,stat,sys
base=pathlib.Path('/opt/paperclip/doctor')
p,expected=json.load(sys.stdin)
for directory in (base,*base.parents):
    st=directory.lstat()
    if not stat.S_ISDIR(st.st_mode) or st.st_uid or st.st_mode & 0o022:
        raise ValueError('unsafe directory')
for name,digest in expected.items():
    path=base/name
    st=path.lstat()
    if (not stat.S_ISREG(st.st_mode) or st.st_uid or st.st_mode & 0o022 or
            hashlib.sha256(path.read_bytes()).hexdigest()!=digest):
        raise ValueError('reader mismatch')
if os.path.lexists(base/'__pycache__'):
    raise ValueError('unexpected bytecode')
if {p.name for p in base.iterdir()} != set(expected):
    raise ValueError('unexpected module')
sys.path.insert(0,str(base))
from doctor_recovery import operator_read
print(json.dumps(operator_read(p)))
"""


def fetch(p):
    hashes = {name: hashlib.sha256(Path(__file__).with_name(name).read_bytes()).hexdigest()
              for name in ('admission.py', 'doctor_receipt.py', 'doctor_recovery.py')}
    scope = scope_for(p)
    raw = subprocess.check_output(['/usr/bin/incus', 'exec', p['host'], '--',
                                   '/usr/bin/python3', '-IB', '-c', READER],
                                  input=json.dumps([scope, hashes]).encode(), timeout=30)
    return json.loads(raw)


def handoff_health(p, ledger, store, reader=fetch):
    binding = bind(p)
    result = reader(p)
    expected = dict(kind='doctor-health-v1', binding=binding, approval=p['approval'],
                    manifest=p['manifest'], candidate=p['candidate'], exitCode=0, verdict='pass')
    require(type(result['finished']) is int and result['finished'] > 0 and
            type(result['exitCode']) is int and re.fullmatch('[a-f0-9]{64}', result['logSha256']),
            'invalid evidence')
    expected.update(finished=result['finished'], logSha256=result['logSha256'])
    require(result == expected, 'unexpected evidence')
    body = json.dumps(expected, sort_keys=True).encode()
    deliver({'doctor.json': body}, p['issue'], store, ledger)


def on_termination(events, profile):
    """Trusted board supervisor exit hook, including disconnect reconciliation."""
    from admission import canonical, protected
    from publish import publish

    protected(events, True)
    protected(events / 'jobs', True)
    require(profile['kind'] == 'doctor-health-v1' and type(profile.get('wait_seconds', 0)) is int
            and profile.get('wait_seconds', 0) == 0 and 'recovered' not in profile,
            'invalid terminal profile')
    bind(profile)
    data = canonical(profile)
    require(len(data) <= 65536, 'oversized profile')
    key = hashlib.sha256(data).hexdigest()
    if not (events / 'jobs' / key).exists() and not (events / 'inbox' / key).exists():
        publish(events / 'inbox', key, data)
    return key


def on_result_available(events, profile, reader=fetch):
    """Supervisor callback for a confirmed result after an interrupted read."""
    from admission import canonical, protected
    from publish import publish

    protected(events, True)
    protected(events / 'jobs', True)
    require(profile['kind'] == 'doctor-health-v1' and 'recovered' not in profile, 'wrong event')
    original = canonical(profile)
    job = events / 'jobs' / hashlib.sha256(original).hexdigest()
    protected(job, True)
    protected(job / 'profile')
    protected(job / 'hold')
    require((job / 'profile').read_bytes() == original and not (job / 'verified').exists(),
            'not held')
    data = canonical(dict(profile, recovered=True))
    require(len(data) <= 65536, 'oversized recovery')
    key = hashlib.sha256(data).hexdigest()
    if (events / 'jobs' / key).exists() or (events / 'inbox' / key).exists():
        return key
    # No scheduling on elapsed time. Require a currently verifiable bound receipt.
    result = reader(profile)
    require(result['binding'] == bind(profile) and result['verdict'] == 'pass', 'no result')
    publish(events / 'inbox', key, data)
    return key
