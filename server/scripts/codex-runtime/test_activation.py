import subprocess,sys,tempfile
from pathlib import Path
from activation import switch,bounded,verify_catalog

for failure in ['acp','post']:
    clients={'cli':'original','acp':'bundled'}
    def change(name):
        def link(value):
            if failure==name and value=='next':
                raise OSError('rename failure')
            clients[name]=value
        return link
    def post():
        raise OSError('version mismatch')
    try:
        switch([(change(k),v,'next') for k,v in clients.items()],post)
        raise AssertionError('did not reject')
    except OSError:
        assert clients=={'cli':'original','acp':'bundled'}
with tempfile.TemporaryDirectory() as tmp:
    path=Path(tmp)/'artifact'
    try:
        bounded([sys.executable,'-c','print("a"*100000)'],None,path,path.with_suffix('.log'),128)
        raise AssertionError()
    except (ValueError,subprocess.CalledProcessError):
        assert not list(Path(tmp).iterdir())
try:
    verify_catalog('Bundled catalog only gpt-6.1-sol')
    raise AssertionError()
except ValueError:
    pass
verify_catalog(Path(sys.argv[1]).read_text())
