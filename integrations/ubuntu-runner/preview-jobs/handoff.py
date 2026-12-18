"""A single operator invocation for a terminal preview. Configuration is operator-owned."""
import base64
import hashlib
import json
import os
from pathlib import Path
import runpy
import sqlite3
import subprocess
import sys
import urllib.request
import uuid

HERE=Path(__file__).resolve().parent
sys.path.insert(0,str(HERE))
from evidence import check,deliver


class Paperclip:
    def __init__(self, api, company, profile):
        self.profile=profile
        self.native=api['native']
        self.company=str(uuid.UUID(company))

    def has(self, issue, digest):
        return any(a['companyId']==self.company and a['issueId']==issue and a['sha256']==digest
                   for a in self.native.read('/api/issues/'+issue+'/attachments'))

    def upload(self, issue, filename, data):
        target=self.native.read('/api/issues/'+issue)
        check(target['companyId']==self.company and target['statusVersion']==self.profile['version'] and
              target['status'] in ('in_progress','in_review','blocked') and
              target['assigneeAgentId']==self.profile['assignee'],'task changed')
        boundary=uuid.uuid4().hex
        mime='image/png' if filename.endswith('.png') else 'application/json'
        body=(f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{filename}"\r\n'
              f'Content-Type: {mime}\r\n\r\n').encode()+data+f'\r\n--{boundary}--\r\n'.encode()
        token=Path(self.native.config['tokenFile']).read_text().strip()
        req=urllib.request.Request(f'http://127.0.0.1:3100/api/companies/{self.company}/issues/{issue}/attachments',
            data=body,headers={'Authorization':'Bearer '+token,'Content-Type':'multipart/form-data; boundary='+boundary})
        with urllib.request.urlopen(req,timeout=20) as response:
            check(response.status==201,'attachment refused')


def handoff(p,ledger):
    helper=Path(p['helper'])
    check(hashlib.sha256(helper.read_bytes()).hexdigest()==p['helper_sha256'],'operator mismatch')
    store=Paperclip(runpy.run_path(str(helper)),p['company'],p)
    issue=str(uuid.UUID(p['issue']))
    if p.get('kind') == 'doctor-health-v1':
        from doctor_delivery import handoff_health
        return handoff_health(p, ledger, store)
    program=(HERE/'png.py').read_text()+'\n'+(HERE/'evidence.py').read_text().replace('from png import verify_png','')+'''
import base64,sys
p=json.load(sys.stdin)
files=collect(Path(p["archive"]),p)
print(json.dumps({k:base64.b64encode(v).decode() for k,v in files.items()}))
'''
    wait=p.get("wait_seconds",0)
    check(type(wait) is int and 0 <= wait <= 3600,"invalid wait")
    raw=subprocess.check_output(['/usr/bin/incus','exec',p['host'],'--','/usr/bin/python3','-IB','-c',program],
        input=json.dumps(p).encode(),timeout=50+wait)
    files={k:base64.b64decode(v,validate=True) for k,v in json.loads(raw).items()}
    check(files and set(files)=={case+'.'+kind for case in p['cases'] for kind in ('png','json')},'incomplete evidence')
    target=store.native.read('/api/issues/'+issue)
    check(target['companyId']==store.company and target['statusVersion']==p['version'] and
          target['status'] in ('in_progress','in_review','blocked') and
          target['assigneeAgentId']==p['assignee'],'task changed')
    deliver(files,issue,store,ledger)
    print('attachments verified',len(files))

if __name__=='__main__':
    os.umask(0o077)
    profile=Path(sys.argv[1])
    check(os.geteuid()==0 and profile.lstat().st_uid==0 and not profile.is_symlink() and
          not profile.stat().st_mode & 0o022,'trusted profile only')
    handoff(json.loads(profile.read_text()),sqlite3.connect(HERE.parent/'handoff.sqlite'))
