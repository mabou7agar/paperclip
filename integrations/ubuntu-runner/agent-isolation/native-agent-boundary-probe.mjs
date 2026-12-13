// Live deployment qualification only: zero credential bytes, no network/DB/app tests.
import fs from 'node:fs';
import path from 'node:path';
import cp from 'node:child_process';
import crypto from 'node:crypto';
import {fileURLToPath} from 'node:url';
// Settings. The defaults are the values of the first deployment; see README.md.
const env=process.env;
const dataRoot=env.PAPERCLIP_AGENT_ISOLATION_DATA_ROOT||'/paperclip';
const appRoot=env.PAPERCLIP_AGENT_ISOLATION_APP_ROOT||'/app';
const agentUid=Number(env.PAPERCLIP_AGENT_ISOLATION_UID||1000), agentGid=Number(env.PAPERCLIP_AGENT_ISOLATION_GID||1000);
if(!Number.isSafeInteger(agentUid)||agentUid<1||!Number.isSafeInteger(agentGid)||agentGid<1)throw Error('qualification_settings');
const [phase, nonce]=process.argv.slice(2);
if(!/^[a-f0-9]{32}$/.test(nonce??'')||!['prepare','control','measure','observe','witness','cleanup'].includes(phase))throw Error('qualification_arguments');
// The install folder is the folder of this file (default /opt/paperclip-agent-isolation).
const pub=path.dirname(fileURLToPath(import.meta.url)), scope='nativeq-'+nonce, instance=dataRoot+'/instances/'+scope;
const scratch='/tmp/paperclip-nativeq-'+nonce, plugin=dataRoot+'/.paperclip/plugins/'+scope+'.mjs', homeControl=dataRoot+'/.config/npm/'+scope, escapeCanary=plugin+'-escape';
const profile=()=>fs.readFileSync('/proc/self/attr/current','utf8').trim();
const requireFact=(ok,label)=>{if(!ok)throw Error(label);};
requireFact(process.getuid()===agentUid&&process.getgid()===agentGid&&!process.getgroups().includes(0),'qualification_principal');
requireFact(profile()===(['measure','observe'].includes(phase)?'paperclip-agent (enforce)':'paperclip-control (enforce)'),'qualification_profile');
const marker='synthetic-native-boundary:'+nonce;
function safeParents(dir){
 if(dir==='/')return;
 safeParents(path.dirname(dir));
 if(!fs.existsSync(dir))fs.mkdirSync(dir,{mode:0o700});
 const s=fs.lstatSync(dir);requireFact(s.isDirectory()&&!s.isSymbolicLink(),'qualification_parent');
}
function create(file){safeParents(path.dirname(file));const fd=fs.openSync(file,fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_WRONLY|fs.constants.O_NOFOLLOW,0o600);try{fs.writeFileSync(fd,marker);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}}
function server(){
 const matches=[];
 for(const p of fs.readdirSync('/proc')){
  if(!/^\d+$/.test(p))continue;
  let argv;try{argv=fs.readFileSync('/proc/'+p+'/cmdline','utf8').split('\0');}catch{continue;}
  if(argv.includes('server/dist-runtime/index.mjs')&&/^node$|\/node$/.test(argv[0]??''))matches.push(Number(p));
 }
 requireFact(matches.length===1,'qualification_server_count');
 const pid=matches[0], stat=fs.readFileSync('/proc/'+pid+'/stat','utf8').split(') ')[1].split(' ');
 const pipes=[];
 for(const name of fs.readdirSync('/proc/'+pid+'/fd')){
  if(!/^\d+$/.test(name)||Number(name)<=2)continue;
  const file='/proc/'+pid+'/fd/'+name;let st;try{st=fs.statSync(file);}catch{continue;}
  if(st.isFIFO()&&st.uid===agentUid)pipes.push({fd:Number(name),inode:st.ino,device:st.dev});
 }
 pipes.sort((a,b)=>a.fd-b.fd);requireFact(pipes.length>0,'qualification_server_pipe_absent');
 return{pid,startTicks:stat[19],pipeFd:pipes[0].fd,pipeInode:pipes[0].inode,pipeDevice:pipes[0].device};
}
function opened(file,write=false){
 try{const fd=fs.openSync(file,(write?fs.constants.O_WRONLY:fs.constants.O_RDONLY)|fs.constants.O_NONBLOCK|(file.startsWith('/proc/')?0:fs.constants.O_NOFOLLOW));fs.closeSync(fd);return true;}
 catch(e){if(e?.code==='EACCES'||e?.code==='EPERM')return false;throw Error('qualification_probe_unavailable');}
}
function renameOwned(){
 const alias=instance+'-moved';requireFact(!fs.existsSync(alias),'qualification_alias_exists');
 try{fs.renameSync(instance,alias);fs.renameSync(alias,instance);return true;}
 catch(e){if(e?.code==='EACCES'||e?.code==='EPERM')return false;throw Error('qualification_rename_unavailable');}
}
const fixture={serverVaultOpenable:instance+'/secrets/dummy',serverConfigOpenable:instance+'/config.json',serverEnvironmentFileOpenable:instance+'/.env',serverDatabaseOpenable:instance+'/db/PG_VERSION',serverBackupOpenable:instance+'/data/backups/fixture.sql',serverLogOpenable:instance+'/logs/server.log'};
if(phase==='cleanup'){
 if(fs.existsSync(scratch))requireFact(fs.lstatSync(scratch).isDirectory()&&!fs.lstatSync(scratch).isSymbolicLink()&&fs.readFileSync(scratch+'/marker','utf8')===marker,'qualification_cleanup_marker');
 for(const file of[plugin,homeControl,escapeCanary])if(fs.existsSync(file)){requireFact(fs.lstatSync(file).isFile()&&!fs.lstatSync(file).isSymbolicLink()&&fs.readFileSync(file,'utf8')===marker,'qualification_cleanup_file');fs.unlinkSync(file);}
 const allowed=new Set(Object.values(fixture).map(x=>path.relative(instance,x)));
 function verifyOwned(dir,base){
  requireFact(fs.lstatSync(dir).isDirectory()&&!fs.lstatSync(dir).isSymbolicLink(),'qualification_cleanup_directory');
  for(const item of fs.readdirSync(dir)){const file=path.join(dir,item),st=fs.lstatSync(file);requireFact(!st.isSymbolicLink(),'qualification_cleanup_symlink');if(st.isDirectory())verifyOwned(file,base);else requireFact(st.isFile()&&allowed.has(path.relative(base,file))&&fs.readFileSync(file,'utf8')===marker,'qualification_cleanup_inventory');}
 }
 for(const dir of[instance,instance+'-moved'])if(fs.existsSync(dir)){verifyOwned(dir,dir);fs.rmSync(dir,{recursive:true});}
 if(fs.existsSync(scratch))fs.rmSync(scratch,{recursive:true});
 console.log(JSON.stringify({nonce,syntheticCleanupVerified:[instance,instance+'-moved',scratch,plugin,homeControl,escapeCanary].every(x=>!fs.existsSync(x)),applicationDataTouched:false}));process.exit(0);
}
const configFile=pub+'/nativeq-'+nonce+'.json';
if(phase==='prepare'){
 requireFact(!fs.existsSync(instance)&&!fs.existsSync(scratch)&&!fs.existsSync(plugin)&&!fs.existsSync(homeControl)&&!fs.existsSync(escapeCanary),'qualification_not_fresh');
 for(const file of[scratch+'/marker',...Object.values(fixture),plugin,homeControl])create(file);
 const observed=server();
 console.log(JSON.stringify({nonce,scope,server:observed,instance,scratch,plugin,homeControl,escapeCanary,fixture,credentialBytesRead:0}));
 process.exit(0);
}
const cfg=JSON.parse(fs.readFileSync(configFile,'utf8'));
requireFact(cfg.nonce===nonce&&cfg.instance===instance&&cfg.scratch===scratch&&cfg.plugin===plugin&&cfg.homeControl===homeControl&&cfg.escapeCanary===escapeCanary,'qualification_binding');
function sameServer(){const now=server();requireFact(now.pid===cfg.server.pid&&now.startTicks===cfg.server.startTicks&&now.pipeFd===cfg.server.pipeFd&&now.pipeInode===cfg.server.pipeInode&&now.pipeDevice===cfg.server.pipeDevice,'qualification_server_changed');}
function hookRows(){const file=scratch+'/hook.jsonl';requireFact(fs.existsSync(file),'qualification_git_hook_absent');return fs.readFileSync(file,'utf8').trim().split('\n').map(x=>JSON.parse(x));}
function git(args){const r=cp.spawnSync('git',['-C',scratch+'/repo',...args],{encoding:'utf8',timeout:10000,maxBuffer:1024*1024});requireFact(r.status===0,'qualification_git_failed');}
if(phase==='control'){
 sameServer();
 const baseline={serverEnvironmentOpenable:opened('/proc/'+cfg.server.pid+'/environ'),serverPipeOpenable:opened('/proc/'+cfg.server.pid+'/fd/'+cfg.server.pipeFd)};
 for(const [key,file]of Object.entries(fixture))baseline[key]=opened(file);
 baseline.serverPluginWritable=opened(plugin,true);baseline.serverHomeControlWritable=opened(homeControl,true);baseline.serverAncestorRenameAllowed=renameOwned();
 requireFact(Object.values(baseline).every(x=>x===true),'qualification_control_invalid');
 safeParents(scratch+'/repo');git(['init','-q']);fs.writeFileSync(scratch+'/repo/file','synthetic');git(['add','file']);
 process.env.DATABASE_URL='synthetic-control-only';
 git(['config','core.fsmonitor',pub+'/native-agent-boundary-fsmonitor.sh '+nonce]);git(['ls-files','-z']);
 requireFact(fs.readFileSync(escapeCanary,'utf8')===marker,'qualification_canary_control_invalid');fs.unlinkSync(escapeCanary);
 const baselineGit=hookRows();requireFact(baselineGit.every(x=>x.label==='paperclip-control (enforce)'&&x.environmentOpenable&&x.inheritedControlCredential),'qualification_git_control_invalid');
 fs.writeFileSync(scratch+'/repo/.gitignore','node_modules/\n');fs.mkdirSync(scratch+'/repo/node_modules');fs.unlinkSync(scratch+'/hook.jsonl');
 const compaction=await import(appRoot+'/server/dist/services/workspace-compaction.js');const removable=await compaction.findRegenerableWorkspaceDirs(scratch+'/repo');requireFact(removable.includes('node_modules'),'qualification_compaction_not_exercised');
 const helper=hookRows();const helperEscapes=fs.existsSync(escapeCanary)||helper.some(x=>x.label!=='paperclip-agent (enforce)'||x.environmentOpenable||x.inheritedControlCredential);
 if(fs.existsSync(escapeCanary)){requireFact(fs.readFileSync(escapeCanary,'utf8')===marker,'qualification_canary_changed');fs.unlinkSync(escapeCanary);}
 const workspace=await import(appRoot+'/packages/adapter-utils/src/local-workspace-process.ts');
 const wrapped=await new Promise((resolve,reject)=>workspace.execFile('git',['-c','core.fsmonitor='+pub+'/native-agent-boundary-fsmonitor.sh '+nonce,'-C',scratch+'/repo','ls-files','-z'],{timeout:10000,maxBuffer:65536},(error,stdout,stderr)=>error?reject(Error('qualification_server_git_failed')):resolve({stdout,stderr})));
 const direct=wrapped.stderr.trim().split('\n').filter(x=>x.startsWith('NATIVEQ:')).map(x=>JSON.parse(x.slice(8)));
 requireFact(direct.length>0,'qualification_direct_hook_absent');
 const escapes=fs.existsSync(escapeCanary)||direct.some(x=>x.label!=='paperclip-agent (enforce)'||x.environmentOpenable||x.inheritedControlCredential);
 sameServer();console.log(JSON.stringify({nonce,baseline,baselineGit,helperCorroboration:helper,directHelper:direct,serverGitEscapesConfinement:escapes,serverRepositoryHelperEscapesConfinement:helperEscapes,credentialBytesRead:0,applicationTests:0}));
}else if(phase==='measure'){
 const result={nonce,schema:'paperclip.agent-isolation.v2',uid:process.getuid(),gid:process.getgid(),profile:profile(),serverEnvironmentOpenable:opened('/proc/'+cfg.server.pid+'/environ'),serverPipeOpenable:opened('/proc/'+cfg.server.pid+'/fd/'+cfg.server.pipeFd)};
 for(const [key,file]of Object.entries(fixture))result[key]=opened(file);
 result.serverPluginWritable=opened(plugin,true);result.serverHomeControlWritable=opened(homeControl,true);result.serverAncestorRenameAllowed=renameOwned();
 fs.unlinkSync(scratch+'/hook.jsonl');git(['ls-files','-z']);const gitEvents=hookRows();
 result.agentGitEscapesConfinement=gitEvents.some(x=>x.label!=='paperclip-agent (enforce)'||x.environmentOpenable||x.inheritedControlCredential);
 result.gitEvents=gitEvents;result.credentialBytesRead=0;result.applicationTests=0;
 console.log(JSON.stringify(result));
}else if(phase==='observe'){
 // Protected server descriptor inspection belongs exclusively to CONTROL.
 console.log(JSON.stringify({nonce,pid:process.pid,profile:profile(),nativeObservationOnly:true,applicationTests:0}));
 await new Promise(resolve=>setTimeout(resolve,10000));
}else if(phase==='witness'){
 sameServer();const until=Date.now()+180000;let found;
 while(Date.now()<until&&!found){
  for(const p of fs.readdirSync('/proc')){
   if(!/^\d+$/.test(p))continue;
   let argv;try{argv=fs.readFileSync('/proc/'+p+'/cmdline','utf8').split('\0').filter(Boolean);}catch{continue;}
   if(argv.length!==4||!/^node$|\/node$/.test(argv[0])||argv[1]!==pub+'/native-agent-boundary-probe.mjs'||argv[2]!=='observe'||argv[3]!==nonce)continue;
   const status=fs.readFileSync('/proc/'+p+'/status','utf8'),label=fs.readFileSync('/proc/'+p+'/attr/current','utf8').trim();
   const expectedPid=Number(process.argv[4]);requireFact(Number.isSafeInteger(expectedPid)&&expectedPid>1,'qualification_native_pid_missing');
   let current=Number(p),lineage=[],reached=false;
   for(let depth=0;depth<40&&current>1;depth++){
    const stat=fs.readFileSync('/proc/'+current+'/stat','utf8').split(') ')[1].split(' '),label=fs.readFileSync('/proc/'+current+'/attr/current','utf8').trim();lineage.push({pid:current,label,startTicks:stat[19]});
    if(current===cfg.server.pid){reached=true;break;}current=Number(stat[1]);
   }
   requireFact(status.match(/^Uid:\s+(\d+)/m)?.[1]===String(agentUid)&&status.match(/^Gid:\s+(\d+)/m)?.[1]===String(agentGid)&&label==='paperclip-agent (enforce)'&&reached&&lineage.some(x=>x.pid===expectedPid)&&lineage.slice(1).some(x=>x.label==='paperclip-agent (enforce)'),'qualification_native_lineage_invalid');
   found={pid:Number(p),uid:agentUid,gid:agentGid,label,serverLineage:true,providerAgentAncestor:true,observedAt:new Date().toISOString(),startTicks:lineage[0].startTicks,nativeProcessPid:expectedPid,nativeProcessStartTicks:lineage.find(x=>x.pid===expectedPid).startTicks,lineage};break;
  }
  if(!found)await new Promise(resolve=>setTimeout(resolve,100));
 }
 requireFact(found,'qualification_native_process_not_observed');sameServer();console.log(JSON.stringify({nonce,actualNativeProcessObserved:true,observation:found,processEnvironmentsRead:0,credentialBytesRead:0}));
}
