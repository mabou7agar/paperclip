import {test} from "node:test";
import assert from "node:assert/strict";
import {generateKeyPairSync,sign} from "node:crypto";
import {servedRevision} from "./served-revision.mjs";
const {privateKey,publicKey}=generateKeyPairSync("ed25519");
const scope={host:"stage.example.com",repository:"org/app",ref:"stage",sha:"a".repeat(40)};
const trust={...scope,key:publicKey.export({format:"der",type:"spki"}).toString("base64"),requiredJobs:["deploy","validate"]};
const checks={total:2,jobs:trust.requiredJobs.map(name=>({name,passed:true}))};
function observe(extra={},bad=false,jobs=checks) {
  const raw=Buffer.from(JSON.stringify({...scope,observed:Math.floor(Date.now()/1000),...extra}));
  return servedRevision(scope,jobs,trust,async()=>Response.json({payload:raw.toString("base64"),
    signature:sign(null,bad?Buffer.from("other"):raw,privateKey).toString("base64")}));
}
test("fresh proof matches signed checkout",async()=>assert.equal((await observe()).servedSha,scope.sha));
test("reject stale, mismatched, forged and incomplete evidence",async()=>{
  assert.equal((await observe({observed:1})).revisionReason,"expired");
  assert.equal((await observe({sha:"b".repeat(40)})).revisionReason,"revision_mismatch");
  assert.equal((await observe({},true)).revisionReason,"invalid_signature");
  assert.equal((await observe({},false,{jobs:checks.jobs.slice(1)})).revisionReason,"required_job_names_unmatched");
});
test("reject array-like fields before decoding", async()=>{
  for(const envelope of [{payload:{length:8},signature:"a".repeat(86)+"=="},
                         {payload:"YQ==",signature:{length:64}}]){
    const reply=await servedRevision(scope,checks,trust,async()=>Response.json(envelope));
    assert.equal(reply.revisionReason,"invalid_envelope");
  }
});
