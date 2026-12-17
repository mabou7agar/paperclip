"""Called by the protected preview runner during setup, never by a tenant."""
import hashlib
import os
from pathlib import Path
import subprocess
import sys

sys.path.insert(0,str(Path(__file__).resolve().parent))
from snapshot import PreviewMysql, cache_key, require, snapshot


def main(mode, root, project, commit, job):
    require(mode in ('restore','save') and os.geteuid()==0, 'operator only')
    base=Path(root)
    profile=base/'state'/'template-policy'
    if not profile.exists():
        return
    st=profile.lstat()
    require(st.st_uid==0 and not st.st_mode & 0o022 and not profile.is_symlink(), 'policy')
    manifest=hashlib.sha256((base/'state/deployed.manifest').read_bytes()).hexdigest()
    db=PreviewMysql('bfprev-'+job+'-mysql')
    image=subprocess.check_output(['docker','inspect','--format','{{.Image}}',db.container],text=True,timeout=10).strip()
    key=cache_key(project,commit,manifest,image)
    if key not in profile.read_text().splitlines():
        print('template: cold (outside reviewed scope)')
        return
    print('template:',snapshot(base/'state'/'preview-template', key, db, capture=(mode=='save')))

if __name__=='__main__':
    main(*sys.argv[1:])
