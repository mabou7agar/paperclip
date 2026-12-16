from refresh import due,version,verify
import hashlib,tarfile,tempfile
from pathlib import Path
previous=dict(day='a',failure='x',instance='1',time=1)
assert not due(previous,'a','x','1',99999)
assert not due(previous,'a','y','1',1000)
assert due(previous,'a','y','1',1801)
assert due(previous,'b','none','1',3)
assert due(previous,'a','none','2',3)
assert version('0.178.0')>version('0.99.0')
try:
    version('0.179.0-alpha')
    raise AssertionError()
except ValueError:
    pass
with tempfile.TemporaryDirectory() as directory:
    path=Path(directory)/'test.tar'
    for name in ['node_modules/@openai/test','node_modules/@openai/../../etc','/tmp/bad']:
        with tarfile.open(path,'w') as out:
            out.addfile(tarfile.TarInfo(name))
        try:
            verify(path,hashlib.sha256(path.read_bytes()).hexdigest())
            assert name.endswith('/test')
        except ValueError:
            assert not name.endswith('/test')
