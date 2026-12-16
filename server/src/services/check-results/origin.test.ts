import {expect,it} from "vitest";
import { callback } from "./contract.js";
import { selectOrigin } from "./origin.js";
import { checkAssignment, matchesWait } from "./wait.js";
const r={sha:"c".repeat(40),check:"catalog",passed:[],code:"assertion"};
const {assignment,evidence}=checkAssignment(r,10);
const wait={executionState:{status:"idle",monitor:{status:"scheduled"}},executionPolicy:assignment.executionPolicy,
  monitorNextCheckAt:new Date(assignment.executionPolicy.monitor.nextCheckAt),monitorWakeRequestedAt:null};
it("allows unbound results but refuses malformed bindings and contradictory receipts",()=>{
  expect(callback.parse(r)).toEqual(r);
  for(const patch of [{sourceRunId:""},{sourceRunId:null},{passed:["catalog"]},{issueId:"override"}])
    expect(callback.safeParse({...r,...patch}).success).toBe(false);
});
it("matches exact jobs first and refuses ambiguous or unrelated registrations",()=>{
 const a={id:"a",label:null},b={id:"b",label:evidence.check};
 expect(selectOrigin([a,b,b],r.check)).toBe("b");
 expect(selectOrigin([a],"other")).toBe("a");
 expect(selectOrigin([b],"other")).toBeNull();
 expect(()=>selectOrigin([a,{...a,id:"c"}],r.check)).toThrow("ambiguous");
 expect(()=>selectOrigin([b,{...b,id:"c"}],r.check)).toThrow("ambiguous");
});
it("only admits its own live wait without review policy or claimed wake",()=>{
 expect(matchesWait(wait,r,11)).toBe(true);
 expect(matchesWait(wait,r,1800010)).toBe(false);
 expect(matchesWait(wait,{...r,check:"other"},11)).toBe(false);
 expect(matchesWait({...wait,monitorWakeRequestedAt:new Date()},r,11)).toBe(false);
 for(const key of ["authorizationPolicy","reviewGuard","requiredQualityReview","reviewPreset","stages"])
   expect(matchesWait({...wait,executionPolicy:{...wait.executionPolicy,[key]:{}}},r,11)).toBe(false);
 expect(matchesWait({...wait,executionState:{...wait.executionState,status:"pending"}},r,11)).toBe(false);
});
it("does not turn a withdrawn registered wait into a legacy callback",()=>{
 const removed={executionState:null,executionPolicy:null,monitorNextCheckAt:null,monitorWakeRequestedAt:null};
 expect(matchesWait(wait,r,11,true)).toBe(true);
 expect(matchesWait(removed,r,12,true)).toBe(false);
 expect(matchesWait(removed,r,12,false)).toBe(true);
});
