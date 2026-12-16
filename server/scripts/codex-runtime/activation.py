import os
import resource
import subprocess
import uuid

LIMIT = 650*1024**2
REQUIRED = {'gpt-6.3-astra','gpt-6.1-sol','gpt-6-luna'}

def verify_catalog(text):
    line=next((line for line in text.splitlines() if line.startswith('Bundled catalog only ')), '')
    if not REQUIRED.issubset(line.split()):
        raise ValueError('required model missing')

def bounded(command, source, output, log, limit=LIMIT):
    def restrict():
        resource.setrlimit(resource.RLIMIT_FSIZE,(limit,limit))
    try:
        with output.open('xb') as out, log.open('xb') as err:
            subprocess.run(command,check=True,timeout=240,stdin=source,stdout=out,
                           stderr=err,preexec_fn=restrict)
        if output.stat().st_size>=limit or log.stat().st_size>1024**2:
            raise ValueError('unexpected output size')
        verify_catalog(log.read_text())
    except BaseException:
        output.unlink(missing_ok=True)
        log.unlink(missing_ok=True)
        raise

def capture(args, source, output):
    name='paperclip-qualify-'+uuid.uuid4().hex
    try:
        bounded([*args[:2],'--name',name,*args[2:]],source,output,output.with_suffix('.log'))
    except BaseException:
        subprocess.run(['docker','rm','-f',name],timeout=15,check=False)
        raise

def switch(links, validate):
    changed=[]
    try:
        for link,old,new in links:
            if old!=new:
                changed.append((link,old))
                link(new)
        validate()
    except BaseException:
        errors=[]
        for link,old in reversed(changed):
            try:
                link(old)
            except Exception as exc:
                errors.append(exc)
        if errors:
            raise RuntimeError('rollback incomplete',errors)
        raise
