"""Convert terminal, reviewed synthetic AI-error captures to Paperclip attachments."""
from hashlib import sha256
import json
from pathlib import Path
import re
import stat
import time
from png import verify_png

def check(ok, reason):
    if not ok:
        raise ValueError(reason)

def artifact(root, relative, limit):
    path = root / relative
    for item in (root, path.parent, path):
        s = item.lstat()
        check(s.st_uid == 0 and not s.st_mode & 0o022 and
              (stat.S_ISREG(s.st_mode) if item == path else stat.S_ISDIR(s.st_mode)), 'unsafe artifact')
    check(0 < s.st_size <= limit, 'artifact size')
    return path.read_bytes()

def validate(meta, capture, receipt, png, policy, run, case):
    lang, width = case.split('-')
    code = policy['error']
    status = policy['status']
    check(case in policy['cases'] and lang in ('ar','en') and width in ('375','1280'), 'unrequested case')
    check(meta['COMMIT'] == capture['app_commit'] == policy['app'] and
          meta['PROJECT'] == policy['project'] and meta['STARTED_BY'] == policy['actor'] and
          meta['PHASE'] == 'down-by-'+policy['actor'] and meta['EXIT']=='0' and meta['ENDED_UTC'] and
          meta['AI_FAKE'] == str(status), 'wrong preview or teardown')
    check(capture['schema']=='bf-preview.ai-error-capture.v2' and
          capture['preview']==policy['preview'] and capture['run']==run and
          capture['browser_exit']==capture['exit']==0 and
          capture['fake_chat_requests_after']>capture['fake_chat_requests_before']>=0 and
          capture['runner']['sha256']==policy['runner_sha256'] and
          capture['runner']['installed'] and all(x['commit']==policy['runner'] for x in capture['runner']['installed']),
          'invalid capture')
    check(receipt['schema']=='bf-preview.ai-error-receipt.v1' and receipt['ok'] is True and
          receipt['failures']==[] and receipt['builder_status']==200 and
          receipt['request']=={'method':'POST','path':policy['endpoint']}, 'failed receipt')
    for item in (receipt,capture):
        check((item['lang'], item['width'], item['fake_status'])==(lang,int(width),status), 'case mismatch')
    response, page = receipt['response'], receipt['page']
    check(response['status']==status and response['error_code']==code and
          response['retry_after_present'] is False and page['alert_matches'] is True and
          page['html_dir']==('rtl' if lang=='ar' else 'ltr'), 'wrong response')
    for item in (response,page):
        check(item['canary_present'] is False and item['provider_name_present'] is False,'unsafe exposure')
    verify_png(png,int(width))
    pinned = policy.get('png_sha256', {}).get(case)
    check(pinned is None or pinned==sha256(png).hexdigest(),'unexpected screenshot')
    return {'case':case,'app':policy['app'],'runner':policy['runner'],'preview':policy['preview'],
            'capture':run,'status':status,'code':code,'direction':page['html_dir'],
            'alert_matches':True,'retry_after_present':False,'provider_exposed':False,
            'png_sha256':sha256(png).hexdigest()}

def wait_for_teardown(base, policy, pause=time.sleep):
    seconds = policy.get('wait_seconds', 0)
    check(type(seconds) is int and 0 <= seconds <= 3600, 'invalid wait')
    for remaining in range(seconds, -5, -5):
        try:
            meta = dict(line.split('=',1) for line in artifact(base,'preview.meta',65536).decode().splitlines() if '=' in line)
        except FileNotFoundError:
            meta = {}
        phase = meta.get('PHASE', '')
        check(phase != 'failed', 'preview failed')
        if phase == 'down-by-'+policy['actor'] and meta.get('ENDED_UTC') and meta.get('EXIT') == '0':
            return meta
        check(remaining > 0 and not phase.startswith('down-by-'), 'no matching teardown')
        pause(min(5,remaining))


def collect(root, policy):
    check(re.fullmatch(r'[0-9]{8}T[0-9]{6}Z-[a-z0-9-]+',policy['preview']), 'preview id')
    base = root / policy['preview']
    meta = wait_for_teardown(base,policy)
    files = {}
    for case in policy['cases']:
        check(re.fullmatch(r'(ar|en)-(1280|375)',case),'case')
        found = list((base/'artifacts').glob('capture-*-'+case+'.capture.json'))
        check(len(found)==1, 'missing or ambiguous case')
        run = found[0].name.removesuffix('.capture.json')
        check(re.fullmatch(r'capture-\d{8}T\d{6}Z-[0-9a-f]{8}-'+case,run), 'capture id')
        stem = 'artifacts/'+run
        c, r = (artifact(base,stem+suffix,262144) for suffix in ('.capture.json','.receipt.json'))
        png = artifact(base,'screenshots/'+run+'.png',8<<20)
        report = validate(meta,json.loads(c),json.loads(r),png,policy,run,case)
        report.update(receipt_sha256=sha256(r).hexdigest(),capture_sha256=sha256(c).hexdigest())
        files[case+'.png']=png
        files[case+'.json']=json.dumps(report,sort_keys=True).encode()
    return files

def deliver(files, issue, store, ledger):
    # Resolve ambiguous HTTP completion from server hashes. Never repeat a lost POST.
    ledger.execute('CREATE TABLE IF NOT EXISTS sends(issue TEXT, digest TEXT, PRIMARY KEY(issue,digest))')
    for label, data in files.items():
        digest=sha256(data).hexdigest()
        if store.has(issue,digest):
            continue
        with ledger:
            inserted=ledger.execute('INSERT OR IGNORE INTO sends VALUES(?,?)',(issue,digest))
            check(inserted.rowcount==1,'unconfirmed upload requires reconciliation')
        store.upload(issue,digest[:16]+'-'+label,data)
        check(store.has(issue,digest),'missing attachment receipt')
