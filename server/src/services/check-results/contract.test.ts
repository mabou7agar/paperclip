import { describe, expect, it } from "vitest";
import { canResume, deliveryKey, failedCheck } from "./contract.js";

const event = {sourceRunId:"0345bfd8-8a0f-4277-ae16-38d584601999",sha:"a".repeat(40),
  check:"delivery",code:"assertion",passed:["cart"]};
const ready = {status:"in_progress",currentOwner:"worker",worker:"worker",busy:false,
  held:false,session:"thread",saved:"thread",latest:true};

describe("origin-bound failure receipt",()=>{
  it("resumes the compatible worker",()=>{
    expect(failedCheck.parse(event)).toEqual(event);
    expect(canResume(ready)).toBe(true);
  });
  it.each([{currentOwner:"other"},{held:true},{busy:true},{session:null},{saved:"other"},
    {latest:false},{status:"blocked"},{status:"done"}])("holds %j", patch=>{
    expect(canResume({...ready,...patch})).toBe(false);
  });
  it.each([{sourceRunId:null},{passed:["delivery"]},{code:"private log"},{sha:"main"},
    {agentId:"replacement"},{check:"bad\ncheck"}])("rejects %j",patch=>{
    expect(failedCheck.safeParse({...event,...patch}).success).toBe(false);
  });
  it("does not let a changed error or new run buy another attempt",()=>{
    const key=deliveryKey("issue",event);
    expect(deliveryKey("issue",{...event,sourceRunId:"other",code:"timeout"})).toBe(key);
    expect(deliveryKey("other",event)).not.toBe(key);
    expect(deliveryKey("issue",{...event,sha:"b".repeat(40)})).not.toBe(key);
  });
});
