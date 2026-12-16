"""Host timer. Never wake, mutate, or replay an agent task."""
import datetime, hashlib, json, os, re, subprocess, tarfile, time
from pathlib import Path
from activation import capture,switch

ROOT = Path(__file__).resolve().parent
STATE = Path('/var/lib/paperclip-codex')
APP = 'paperclip-paperclip-1'
DB = 'paperclip-database-1'
CATALOG_FAILURE = """select coalesce(max(finished_at)::text,'none') from heartbeat_runs
where finished_at>now()-interval '24 hours' and status='failed'
and (error like '%model_not_in_accessible_catalog%' or error like '%model_not_found%'
or (error_code='acpx_turn_failed' and error ilike '%codex%crash%'))"""
BASE = '/opt/paperclip-codex'

def run(*args, **kw):
    return subprocess.run(args, check=True, timeout=240, **kw)

def read(*args):
    return run(*args,stdout=subprocess.PIPE).stdout.decode().strip()

def save(path, value):
    tmp=path.with_suffix('.tmp')
    tmp.write_text(json.dumps(value))
    tmp.replace(path)

def version(v):
    if not re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+',v):
        raise ValueError('Expected stable release')
    return tuple(map(int,v.split('.')))

def due(state, day, failure, instance, now):
    return (day!=state.get('day') or instance!=state.get('instance') or
            (failure!='none' and failure!=state.get('failure') and now-state.get('time',0)>=1800))

def verify(file, digest):
    with file.open('rb') as src:
        if hashlib.file_digest(src,'sha256').hexdigest()!=digest:
            raise ValueError('archive mismatch')
    with tarfile.open(file,'r:') as tar:
        for item in tar:
            name=Path(item.name)
            if not name.is_relative_to('node_modules/@openai') or '..' in name.parts or not (
                item.isdir() or item.isfile()) or item.mode & 0o6000:
                raise ValueError('unexpected archive member')

def refresh():
    os.umask(0o077)
    STATE.mkdir(exist_ok=True)
    state=STATE/'state.json'
    old=json.loads(state.read_text()) if state.exists() else {}
    instance,image=read('docker','inspect','-f','{{.Id}} {{.Image}}',APP).split()
    failure=read('docker','exec',DB,'psql','-XAt','-U','paperclip','-d','paperclip','-c',CATALOG_FAILURE)
    day=datetime.datetime.now(datetime.timezone.utc).date().isoformat()
    if not due(old,day,failure,instance,time.time()):
        return
    # Claim the observation first. Errors stay visible until a new event or day.
    save(state,dict(day=day,failure=failure,instance=instance,time=time.time()))
    isolated=['docker','run','--rm','-i','--user','node','--cap-drop','ALL',
              '--security-opt=no-new-privileges','--memory=1800m','--cpus=1','--entrypoint','sh',image]
    target=read(*isolated,'-c','cd /tmp && npm view @openai/codex@latest version --fetch-retries=0 --registry=https://registry.npmjs.org')
    candidate=version(target)
    node=['docker','exec','-u','node',instance,'sh','-ec']
    root=['docker','exec','-u','root',instance,'sh','-ec']
    acp='set -- /app/node_modules/.pnpm/@agentclientprotocol+codex-acp@*/node_modules/@openai/codex; test "$#" = 1; test -L "$1"; '
    versions=read(*node,acp+'codex --version; node "$1/bin/codex.js" --version')
    current=[version(line.split()[-1]) for line in versions.splitlines()]
    if len(current)!=2 or max(current)>candidate:
        raise ValueError('ambiguous runtime or downgrade')
    if current==[candidate,candidate]:
        print('Both clients current',target)
        return
    directory=STATE/target
    directory.mkdir(exist_ok=True)
    file=directory/'candidate.tar'
    receipt=directory/'verified.json'
    if not receipt.exists():
        if (directory/'attempt').exists():
            raise RuntimeError('candidate held after failed qualification')
        (directory/'attempt').touch(exist_ok=False)
        with (ROOT/'qualify.sh').open('rb') as script:
            capture([*isolated,'-s','--',target],script,file)
        with file.open('rb') as src:
            save(receipt,hashlib.file_digest(src,'sha256').hexdigest())
    verify(file,json.loads(receipt.read_text()))
    dest=BASE+'/'+target
    if read(*root,'test -d '+dest+' && echo installed || echo absent')=='absent':
        with file.open('rb') as src:
            run('docker','exec','-i','-u','root',instance,'sh','-ec',
                'mkdir -p '+BASE+'; d=$(mktemp -d '+BASE+'/stage.XXXXXXXX); chmod 755 "$d"; '
                'tar --no-same-owner -xf - -C "$d"; mv -T "$d" '+dest,stdin=src)
    if read(*node,dest+'/node_modules/@openai/codex/bin/codex.js --version')!='codex-cli '+target:
        raise RuntimeError('bad staged toolchain')
    # Both entrypoints follow a single root-controlled atomic selector. Only
    # the node account touches the package-local dependency, never host root.
    def prepare(user,path,new,optional=False):
        old=read(*user,'test -w "$(dirname "$1")"; if test -L "$1"; then readlink "$1"; else test ! -e "$1"; fi','link',path)
        if not old and not optional:
            raise RuntimeError('expected existing symlink')
        def change(value):
            run(*user,'if test -n "$2"; then ln -sfn "$2" "$1.next"; mv -Tf "$1.next" "$1"; else rm -f "$1"; fi','link',path,value)
        return change,old,new

    def validate():
        if read(*node,acp+'codex --version; node "$1/bin/codex.js" --version').splitlines()!=['codex-cli '+target]*2:
            raise RuntimeError('client mismatch')

    links=[prepare(root,BASE+'/current',target,True),
           prepare(root,'/usr/local/bin/codex',BASE+'/current/node_modules/@openai/codex/bin/codex.js'),
           prepare(node,read(*node,acp+'echo "$1"'),BASE+'/current/node_modules/@openai/codex')]
    switch(links,validate)
    # Retain the previous managed release for rollback. Never touch package
    # caches, active workspaces, sessions, or image-supplied installations.
    releases=sorted((p for p in STATE.iterdir() if re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+',p.name)
                     and version(p.name)<candidate and (p/'verified.json').exists()),key=lambda p:version(p.name))
    for stale in releases[:-1]:
        if time.time()-stale.stat().st_mtime>86400:
            (stale/'candidate.tar').unlink(missing_ok=True)
            run(*root,'cd '+BASE+'; test "$(readlink current)" = '+target+'; rm -rf -- '+stale.name)
    print('Activated',target,flush=True)

if __name__=='__main__':
    refresh()
