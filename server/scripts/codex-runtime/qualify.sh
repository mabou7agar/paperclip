#!/bin/sh
set -eu
cd /tmp
export HOME=/tmp CODEX_HOME=/tmp/config npm_config_registry=https://registry.npmjs.org npm_config_fetch_retries=0
mkdir -p /tmp/config /tmp/release
cd /tmp/release
echo '{"name":"codex-runtime","version":"1.0.0","private":true}' >package.json
npm install --ignore-scripts --no-fund --no-audit --save-exact "@openai/codex@$1" >&2
npm audit signatures >&2
test "$(node_modules/.bin/codex --version)" = "codex-cli $1"
node --input-type=module <<'JS'
import {spawn} from "node:child_process";
import {createInterface} from "node:readline";
const proc=spawn("node_modules/.bin/codex",["app-server"],{stdio:["pipe","pipe","ignore"]});
const send=data=>proc.stdin.write(JSON.stringify(data)+"\n");
const timeout=setTimeout(()=>{proc.kill();process.exit(1)},15000);
process.exitCode=1;
send({id:0,method:"initialize",params:{clientInfo:{name:"compat",version:"1.0.0"}}});
for await(const line of createInterface({input:proc.stdout})){
 const msg=JSON.parse(line);
 if(msg.error)break;
 if(msg.id===0&&msg.result){
  send({method:"initialized"});
  send({id:1,method:"model/list",params:{limit:100}});
 }
 if(msg.id===1&&msg.result?.data?.length){
  console.error("Bundled catalog only", msg.result.data.map(m=>m.model).join(" "));
  process.exitCode=0;
  break;
 }
}
clearTimeout(timeout);
proc.kill();
JS
tar -cf - node_modules/@openai
