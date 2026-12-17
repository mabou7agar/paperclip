import test from "node:test";
import assert from "node:assert/strict";
import { scanRepositoryPullRequests } from "./scan.mjs";
import { stagingObserver } from "./staging-scan.mjs";

const repository="example/project", baseRef="production", sha="b".repeat(40);
const target={repository,baseRef,requiredChecks:["build"],reviewerIds:["reviewer"],acceptorIds:["lead"],lowRiskPaths:["docs/"]};
const staging={mode:"dry_run",stagingHost:"stage.example.com",stagingRef:"stage",companyId:"company",policyVersion:"1",
  suites:Object.fromEntries(["unit","http_browser","negative"].map(k=>[k,{suiteId:k,suiteRevision:"1",requiredCases:["x"]}])),
  targets:[{...target,issueIds:["issue"],reviewStages:[{stage:"review",reviewerIds:["reviewer"],independent:true}]}]};
const pr={repository,baseRef,baseSha:"a".repeat(40),headSha:sha,number:1,filesComplete:true};
test("hourly scan keeps approval separate and reuses a single stage observation",async()=>{
  const seen=[];
  const read=async args=>{
    if(args[1]==="view")return {number:+args[2],state:"OPEN",baseRefName:baseRef,headRefOid:sha,changedFiles:1};
    if(args[1]==="graphql")return [{data:{repository:{pullRequest:{reviewThreads:{nodes:[],pageInfo:{hasNextPage:false}}}}}}];
    assert.deepEqual(args.slice(0,3),["api","--method","GET"]);
    const path=args[3]; seen.push(path);
    if(path.endsWith("/branches/stage"))return {sha};
    if(path.includes("check-runs?"))return {total:2,success:1};
    if(path.includes("files?"))return [{filename:path.includes("pulls/1/")?"source/database/migrations/a.php":"source/app/Auth/Login.php",status:"modified",hasTextPatch:true}];
    if(path.includes("rules/branches"))return [[]];
    if(path.endsWith("/branches/production"))return {commit:{sha:pr.baseSha}};
    throw Error("unexpected call");
  };
  const {results}=await scanRepositoryPullRequests({mode:"dry_run",targets:[target],staging},repository,{numbers:[1,2],read});
  assert.deepEqual(results.map(x=>x.staging.reasons[0]),["high_risk:db_migration","high_risk:auth_permissions"]);
  assert.ok(results.every(x=>x.ownerApprovalRequired && x.staging.stage.succeededOnFirstPage===1 && !x.staging.stage.servedRevisionVerified));
  assert.equal(seen.filter(p=>p.includes("check-runs?")).length,1);
});
test("no network outside scope, no repeat on stage failure",async()=>{
  let calls=0;
  const observe=stagingObserver(staging,repository,async()=>{calls++;throw Error("offline")});
  assert.equal(await observe({...pr,baseRef:"other"}),undefined);
  assert.equal(stagingObserver(undefined,repository),null);
  for(const number of [1,2])assert.equal((await observe({...pr,number})).decision,"refused");
  assert.equal(calls,1);
});
test("branch match and a stale bundle never substitute for evidence",async()=>{
  const observe=stagingObserver(staging,repository,async args=>{
    const p=args[3];
    if(!args.at(-1).startsWith("{")) throw Error("non-JSON filter");
    if(p.includes("blobs/"))return JSON.parse('{"content":"eyJsYWJlbCI6\\nIkhlbGxvIn0="}');
    if(p.includes("check-runs"))return {total:1,success:1};
    return {sha};
  });
  const result=await observe({...pr,files:[{path:"source/lang/en.json",blobSha:sha,status:"modified"}]},
    {schema:"osarh.staging-evidence.v1",candidate:{repository,prNumber:1,headSha:pr.baseSha}});
  assert.deepEqual(result.reasons,["stale_head"]);
  assert.equal(result.servedRevisionVerified,false);
  assert.ok(!JSON.stringify(result).includes("Hello"));
});
test("raw SHA stdout is rejected and a broken blob cannot discard check counts",async()=>{
  const broken=stagingObserver(staging,repository,async()=>JSON.parse(sha));
  assert.deepEqual((await broken(pr)).reasons,["staging_observation_unavailable"]);
  const observe=stagingObserver(staging,repository,async args=>{
    if(args[3].includes("blobs/"))return JSON.parse('{"content":"/w=="}');
    if(args[3].includes("check-runs"))return JSON.parse('{"total":7,"success":5}');
    return JSON.parse('{"sha":"'+sha+'"}');
  });
  const r=await observe({...pr,files:[{path:"source/lang/en.json",blobSha:sha,status:"modified"}]});
  assert.equal(r.decision,"refused");
  assert.equal(r.stage.succeededOnFirstPage,5);
  assert.ok(!JSON.stringify(r).includes("/w=="));
});
