"""Render a private operator-only test adapter. Never replace the SSH runner."""
from hashlib import sha256
from pathlib import Path
import sys

def render(original, driver, here):
    if sha256(original).hexdigest() != '4ed22b9ebe952ec1209ea2605f0e84b27c6bdeb0615f20522a86172ddc7e9d27':
        raise ValueError('runner revision')
    if sha256(driver).hexdigest() != '3d0678f17a1577b50ff2fdd6de52292a29d82e5797478176b62cbbfdf55f4269':
        raise ValueError('driver revision')
    runner=original.decode()
    def edit(old,new):
        nonlocal runner
        if runner.count(old)!=1:
            raise ValueError(old)
        runner=runner.replace(old,new)
    edit('APP_ENV=preview\n','APP_ENV=preview\nTHEME_BUILDER_SSR_MODE=runtime\n')
    edit('SELF="$BF_ROOT/tools/bf-preview-runner"','SELF="$(realpath "$0")"')
    edit('^(none|429|500)$','^(200)$')
    edit('  phase build\n','''  /usr/bin/python3 -IB /opt/paperclip-preview-jobs/hook.py restore "$BF_ROOT" "$(meta_get "$id" PROJECT)" "$full" "$id" || die "template restore failed"
  phase build
''')
    edit('  local token; token="$(openssl rand -hex 16)"','''  install -m 644 -o root -g root "${SELF%/*}/success.mjs" "$d/def/ai-fake.mjs"
  install -m 644 -o root -g root "${SELF%/*}/scenario.mjs" "$d/def/scenario-runner.mjs"
  local token; token="$(openssl rand -hex 16)"''')
    edit('docker exec "$(cname "$id" chromium)" test -f "/work/source/tests/Browser/$script"',
         '''[ "$script" = generation.mjs ] && [ "$(meta_get "$id" AI_FAKE)" = 200 ] && [ "$(meta_get "$id" STARTED_BY)" = qa-generation ] && docker exec "$(cname "$id" chromium)" test -f /preview/scenario-runner.mjs''')
    edit('node /preview/scenario-runner.mjs scenario 2>&1','node /preview/scenario-runner.mjs generation 2>&1')
    text=driver.decode()
    main='async function main(mode) {'
    if text.count(main)!=1:
        raise ValueError('entry point')
    text=text.replace(main,(here/'journey.mjs').read_text()+'\n'+main+"""
    if (mode==='generation') return generation();
""")
    return runner,text

if __name__=='__main__':
    here=Path(__file__).resolve().parent
    base=Path('/srv/buildfarm')
    runner,driver=render((base/'tools/bf-preview-runner').read_bytes(),
                         (base/'images/osarh-preview/scenario-runner.mjs').read_bytes(),here)
    for name,data in [('runner',runner),('scenario.mjs',driver)]:
        with (here/name).open('x') as out:
            out.write(data)
    call='return generation();'
    if driver.count(call)!=1:
        raise ValueError('resume entry')
    with (here/'resume.mjs').open('x') as out:
        out.write(driver.replace(call,'return generation(true);'))
    (here/'runner').chmod(0o700)

    with (here/'publish.mjs').open('x') as out:
        out.write(driver.replace(call,'return generation(true,true);'))
