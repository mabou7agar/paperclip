import {it, expect, vi} from "vitest";
import {recordEvidence} from "./publication.js";

const owner={assigneeAgentId:"worker",status:"in_progress",statusVersion:5,projectId:"project"};
const expected={agent:"worker",version:5,project:"project"};
const receipt={check:"delivery",sourceRunId:"original",sha:"a".repeat(40),code:"assertion",passed:["cart"]};

it.each([{assigneeAgentId:"new"},{statusVersion:6},{status:"done"},{projectId:"another"}])(
  "does not publish after ownership changes %j", async delta=>{
    const write=vi.fn();
    await expect(recordEvidence({...owner,...delta},expected,receipt,write)).rejects.toThrow("check_ownership_changed");
    expect(write).not.toHaveBeenCalled();
  });
it("only stores historical facts if admission is refused after the lock is released",async()=>{
  const write=vi.fn(async (_body:string)=>({id:"record"}));
  await recordEvidence(owner,expected,receipt,write);
  expect(JSON.parse(write.mock.calls[0][0])).toEqual({type:"staging.check.result",status:"failed",
    revision:receipt.sha,sourceRunId:"original",check:"delivery",code:"assertion",passed:["cart"]});
});
