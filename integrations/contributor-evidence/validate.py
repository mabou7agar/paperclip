"""Read-only Paperclip contributor evidence. Never grants execution or approval."""
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
from uuid import UUID

ROOT = Path('/var/lib/paperclip-contributors')


class EvidenceHold(ValueError):
    pass


def need(ok, reason):
    if not ok:
        raise EvidenceHold(reason)


def facts(packet):
    scope = packet["scope"]
    keys = ['company','issue','decision','workspace','worker','reviewer']
    variables = ['-v' + k + '=' + str(UUID(scope[k])) for k in keys]
    variables.append('-vversion=' + str(int(scope['version'])))
    times = [str(int(row['timestamp'])) for row in packet['changes'] if len(row['parents']) == 1]
    need(0 < len(times) <= 256, 'invalid number of commits')
    variables.append('-vtimes=' + ','.join(times))
    sql = Path(__file__).with_name('facts.sql').read_bytes()
    return json.loads(subprocess.check_output([
        'docker','exec','-i',os.environ['DB_CONTAINER'],'psql','-XqAt','-vON_ERROR_STOP=1',
        '-U',os.environ['DB_USER'],'-d',os.environ['DB_NAME'],*variables], input=sql, timeout=25))


# No Git invocation. Read only the expected linked-worktree metadata with
# directory descriptors, refusing symlinks, devices, hard links and large files.
READER = r"""
import os, stat, sys, re
from pathlib import Path
work = Path(sys.argv[1])
if not work.is_absolute() or '..' in work.parts:
    raise ValueError('invalid path')
if work.parent.parent.name != '.paperclip' or work.parent.name != 'worktrees':
    raise ValueError('unsupported checkout')
meta = work.parents[2] / '.git' / 'worktrees' / work.name
def read(path, limit):
    fd = os.open('/', os.O_DIRECTORY)
    try:
        for part in path.parts[1:-1]:
            nxt = os.open(part, os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd)
            fd = nxt
        f = os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
    finally:
        os.close(fd)
    with os.fdopen(f,'rb') as stream:
        st = os.fstat(f)
        if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1 or st.st_size > limit:
            raise ValueError('unsafe file')
        data = stream.read(limit+1)
        if len(data) != st.st_size:
            raise ValueError('changed file')
        return data
if read(work / '.git',4096).strip() != b'gitdir: '+bytes(meta) or read(meta/'gitdir',4096).strip() != bytes(work/'.git'):
    raise ValueError('wrong metadata')
data = read(meta/'logs'/'HEAD',1048576)
if not data.endswith(b'\n') or b'\x00' in data:
    raise ValueError('invalid log framing')
for line in data[:-1].split(b'\n'):
    m = re.match(rb'^([0-9a-f]{40}) ([0-9a-f]{40}) [^\t\r<>]*<[^\t\r<>]*> (\d+) [+-](?:0\d|1[0-4])[0-5]\d(?:\t|$)', line)
    if not m:
        raise ValueError('unparseable movement')
    print(m[1].decode(),m[2].decode(),m[3].decode())
"""


def history(path):
    raw = subprocess.check_output([
        'docker','exec','-u','node','-w','/',os.environ['APP_CONTAINER'],'/usr/bin/python3',
        '-ISB','-c',READER,path], timeout=20, text=True)
    return parse_history(raw)


def parse_history(raw):
    rows = []
    for line in raw.splitlines():
        match = re.fullmatch(r'([0-9a-f]{40}) ([0-9a-f]{40}) (\d+)',line)
        need(match, 'invalid movement')
        rows.append((match[1],match[2],int(match[3])))
    return rows


def attribute(packet, db, log):
    scope = packet['scope']
    repo = scope['repository']
    need(db['url'] in {prefix+repo+suffix for prefix in ('https://github.com/','git@github.com:')
                       for suffix in ('','.git')}, 'wrong project repository')
    need(all(re.fullmatch('[a-f0-9]{%d}' % length, packet[k]) and re.search(r'(?<![0-9A-Fa-f])'+packet[k]+r'(?![0-9A-Fa-f])', db['answer'])
             for k,length in [('head',40),('base',40),('diff',64)]), 'decision revision mismatch')
    changes = packet['changes']
    authors, syncs = [], []
    seen = set()
    previous = changes[0]['parents'][0]
    production = previous
    last = None
    for step in changes:
        sha, ts = step['sha'], step['timestamp']
        need(sha not in seen and step['parents'][0] == previous, 'invalid chain')
        seen.add(sha)
        previous = sha
        if len(step['parents']) == 2:
            need(step['tree'] and step['workflow']['job'] and step['workflow']['run'], 'missing sync')
            production = step['parents'][1]
            syncs.append(step)
            continue
        need(not syncs and len(step['parents']) == 1, 'unsupported history')
        indices = [i for i, entry in enumerate(log) if entry[1] == sha]
        need(len(indices) == 1 and log[indices[0]] == (step['parents'][0],sha,ts),
             'no unique parent transition')
        index = indices[0]
        need(last is None or (index == last+1 and ts >= log[last][2]), 'discontinuous transitions')
        last = index
        # Include other agents sharing the worktree before testing the assignee.
        candidates = [w for w in db['windows'] if w['start_at'] < ts+1 and
                      (w['end_at'] is None or ts < w['end_at'])]
        need(len(candidates) == 1, 'ambiguous run window')
        run = candidates[0]
        need(run['agent_id'] == scope['worker'] and run['issue_id'] == scope['issue']
             and run['start_at'] <= ts and run['status'] == 'succeeded' and run['session'] and run['provider'] and run['model'],
             'unconfirmed worker')
        handoffs = [h for h in run['handoffs'] or [] if h['sha'] == sha and h['time'] >= ts]
        need(len(handoffs) == 1, 'no unique immutable handoff')
        authors.append(dict(commit=sha, timestamp=ts, run=run['id'], agent=run['agent_id'],
                            session=run['session'], provider=run['provider'], model=run['model'],
                            handoff=handoffs[0]['id']))
    need(authors and previous == packet['head'] and production == packet['base'], 'incomplete chain')
    need(scope['reviewProvider'] in {'anthropic','openai','google'} and all(UUID(a['agent']) != UUID(scope['reviewer']) and
         a['provider'] in {'anthropic','openai','google'} and a['provider'].casefold() != scope['reviewProvider'].casefold() for a in authors),
         'reviewer overlap')
    return dict(status='corroborated', scope=scope, decisionRun=db['decisionRun'],
                authors=authors, syncs=syncs, head=previous, base=production, diff=packet['diff'],
                files=packet['files'], editDigest=packet['editDigest'], decisionCheck='mentions-only', approval=False)


def process(root, file):
    raw = file.read_bytes()
    key = hashlib.sha256(raw).hexdigest()
    need(file.name == key+'.json', 'unsealed input')
    result = root / 'results' / file.name
    if result.exists():
        return
    packet = json.loads(raw)
    try:
        db = facts(packet)
        evidence = attribute(packet, db, history(db['cwd']))
    except (OSError, ValueError, IndexError, TypeError, KeyError, subprocess.SubprocessError) as exc:
        evidence = dict(status='hold', approval=False, reason=str(exc) if isinstance(exc, EvidenceHold) else type(exc).__name__)
    temp = result.with_suffix('.tmp')
    temp.write_text(json.dumps(dict(evidence, packet=key), sort_keys=True))
    temp.replace(result)


if __name__ == '__main__':
    # One systemd oneshot, no agent or mutation interface. Historical receipts only.
    for path in sorted((ROOT / 'approved').glob('*.json')):
        if not (ROOT / 'results' / path.name).exists():
            try:
                process(ROOT, path)
            except (ValueError, OSError):
                print('invalid contributor input', flush=True)
