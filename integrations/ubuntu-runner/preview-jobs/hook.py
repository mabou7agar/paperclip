"""Called by the protected preview runner during setup, never by a tenant."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys

sys.path.insert(0,str(Path(__file__).resolve().parent))
from snapshot import PreviewMysql, cache_key, require, snapshot


def policy_allows(state, project, manifest, key):
    policy = state / 'policy.json'
    try:
        if not policy.exists():
            return False
        from admission import protected
        protected(state, True)
        protected(policy)
        config = json.loads(policy.read_bytes())
        trusted = config['projects'].get(project, {})
        pins = trusted.get('syntheticTemplates')
        return (config['enabled'] is True and trusted.get('manifest') == manifest
                and type(pins) is list and key in pins)
    except (ImportError, ValueError, KeyError, OSError, TypeError, AttributeError):
        print('template: invalid optional policy, cold start', file=sys.stderr)
        return False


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
    approved = key in profile.read_text().splitlines()
    if not approved:
        approved = policy_allows(Path('/var/lib/paperclip-checks'), project, manifest, key)
    if not approved:
        print('template: cold (outside reviewed scope)')
        return
    print('template:',snapshot(base/'state'/'preview-template', key, db, capture=(mode=='save')))

if __name__=='__main__':
    main(*sys.argv[1:])
