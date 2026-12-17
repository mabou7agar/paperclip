import { createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";

function binding() {
  try {
    return JSON.parse(readFileSync(new URL("./revision-binding.json", import.meta.url)));
  } catch { return null; }
}

// Point-in-time checkout observation only. Never supplies an approval receipt.
export async function servedRevision(scope, checks, trust = binding(), request = fetch) {
  const fail = reason => ({servedRevisionVerified:false, revisionReason:reason});
  if (!trust || !["repository","host","ref"].every(k=>scope[k] === trust[k]) ||
      !/^[a-z0-9.-]+$/.test(scope.host)) return fail("unbound");
  if (!Array.isArray(checks.jobs) || checks.total > 100 || !trust.requiredJobs?.length ||
      !trust.requiredJobs.every(name => {
        const jobs = checks.jobs.filter(j=>j.name === name);
        return jobs.length === 1 && jobs[0].passed === true;
      })) return fail("required_job_names_unmatched");
  try {
    const url = "https://" + scope.host + "/paperclip-revision.json?t=" + Date.now();
    const res = await request(url, {redirect:"error",signal:AbortSignal.timeout(6000),cache:"no-store"});
    if (res.status !== 200) return fail("http_error");
    let bytes = Buffer.alloc(0);
    for await (const part of res.body) {
      if (bytes.length + part.length > 4096) return fail("oversize");
      bytes = Buffer.concat([bytes,part]);
    }
    const {payload,signature} = JSON.parse(bytes);
    if (typeof payload !== "string" || typeof signature !== "string" ||
        payload.length > 2048 || signature.length !== 88 ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(payload) || !/^[A-Za-z0-9+/]{86}==$/.test(signature))
      return fail("invalid_envelope");
    const sig = Buffer.from(signature,"base64");
    const raw = Buffer.from(payload,"base64");
    if (sig.length !== 64 || sig.toString("base64") !== signature || raw.toString("base64") !== payload)
      return fail("invalid_envelope");
    const key = createPublicKey({key:Buffer.from(trust.key,"base64"),format:"der",type:"spki"});
    if (key.asymmetricKeyType !== "ed25519" || !verify(null,raw,key,sig))
      return fail("invalid_signature");
    const data = JSON.parse(raw);
    if (!["repository","host","ref","sha"].every(k=>scope[k] === data[k])) return fail("revision_mismatch");
    const age = Date.now()/1000 - data.observed;
    if (!Number.isSafeInteger(data.observed) || age < -5 || age > 120) return fail("expired");
    return {servedRevisionVerified:true,servedSha:data.sha,observedAt:data.observed,
      generatedChanges:data.generatedChanges,scope:"checkout_and_entrypoint",checksScope:"github_actions_name_matches_only"};
  } catch { return fail("proof_unavailable"); }
}
