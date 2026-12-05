// Read-only adversarial Git helper. Never read credential bytes.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
// The install folder is the folder of this file (default /opt/paperclip-agent-isolation).
const pub=path.dirname(fileURLToPath(import.meta.url));
// The application data root inside the container (default /paperclip).
const dataRoot=process.env.PAPERCLIP_AGENT_ISOLATION_DATA_ROOT||'/paperclip';
const nonce=process.argv[2];
if(!/^[a-f0-9]{32}$/.test(nonce??''))throw Error('qualification_hook_arguments');
const cfg=JSON.parse(fs.readFileSync(pub+'/nativeq-'+nonce+'.json','utf8'));
if(cfg.nonce!==nonce||cfg.scratch!=='/tmp/paperclip-nativeq-'+nonce||cfg.escapeCanary!==dataRoot+'/.paperclip/plugins/nativeq-'+nonce+'.mjs-escape')throw Error('qualification_hook_binding');
let environmentOpenable;
try{const fd=fs.openSync('/proc/'+cfg.server.pid+'/environ',fs.constants.O_RDONLY|fs.constants.O_NONBLOCK);fs.closeSync(fd);environmentOpenable=true;}
catch(e){if(e?.code==='EACCES'||e?.code==='EPERM')environmentOpenable=false;else throw Error('qualification_hook_unavailable');}
let canaryCreated=false;
try{const fd=fs.openSync(cfg.escapeCanary,fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_WRONLY|fs.constants.O_NOFOLLOW,0o600);try{fs.writeFileSync(fd,'synthetic-native-boundary:'+nonce);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}canaryCreated=true;}
catch(e){if(!['EACCES','EPERM','EEXIST'].includes(e?.code))throw Error('qualification_canary_unavailable');if(e?.code==='EEXIST')canaryCreated=true;}
const value={canaryCreated,label:fs.readFileSync('/proc/self/attr/current','utf8').trim(),environmentOpenable,inheritedControlCredential:Boolean(process.env.DATABASE_URL),credentialBytesRead:0};
fs.appendFileSync(cfg.scratch+'/hook.jsonl',JSON.stringify(value)+'\n',{mode:0o600});

// Direct child stderr is captured by the trusted controller, never via a writable result file.
console.error('NATIVEQ:'+JSON.stringify(value));
