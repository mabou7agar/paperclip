// Read-only observations. A branch or check run cannot attest the served deployment.
import { servedRevision } from "./served-revision.mjs";
import { SHA } from "./policy.mjs";
import { evaluateStagingApproval, validateStagingPolicy } from "./staging-approval.mjs";
import { githubChecksSource } from "./staging-sources.mjs";

const literal = /^source\/lang\/(?:[a-z\d_.-]+\/)*[a-z\d_.-]+\.(?:json|php)$/i;
const refused = (reason) => ({ mode: "dry_run", decision: "refused", reasons: [reason] });

export function stagingObserver(config, repository, read) {
  if (!config || config.mode === "disabled") return null;
  const get = (path, filter) => read(["api", "--method", "GET", "repos/" + repository + "/" + path, "--jq", filter]);
  // gh --jq emits raw strings for scalar results. Keep each value inside JSON.
  async function revision(path, field) {
    const {sha} = await get(path, "{sha:" + field + "}");
    if (typeof sha !== "string" || !SHA.test(sha)) throw Error("invalid revision");
    return sha;
  }
  let branch;
  async function observeStage() {
    const ref = config.stagingRef;
    if (!/^[a-z0-9_-]{1,100}$/i.test(ref)) throw Error("invalid staging ref");
    const sha = await revision("branches/" + ref, ".commit.sha");
    const checks = await get("commits/" + sha + "/check-runs?per_page=100",
      `{total:.total_count,success:([.check_runs[] | select(.conclusion=="success")]|length),
        jobs:[.check_runs[] | select(.app.slug=="github-actions" and .head_sha=="${sha}") |
          {name,passed:(.conclusion=="success" and .status=="completed")}]}`);
    if (![checks.total,checks.success].every(x=>Number.isSafeInteger(x) && x>=0) || checks.success>checks.total)
      throw Error("invalid checks");
    return { sha, total: checks.total, succeededOnFirstPage: checks.success, ...await servedRevision({host:config.stagingHost,repository,ref,sha},checks) };
  }
  return async (pr, bundle) => {
    let stage;
    try {
      const policy = validateStagingPolicy(config);
      if (policy.mode !== "dry_run" || repository !== pr.repository) return refused("scope_invalid");
      if (!policy.targets.some(t=>t.repository.toLowerCase()===repository && t.baseRef===pr.baseRef)) return undefined;
      branch ??= observeStage().catch(()=>null);
      stage = await branch;
      if (!stage) return refused("staging_observation_unavailable");
      if (![pr.baseSha,pr.headSha].every(s=>typeof s==="string" && SHA.test(s)) || !pr.filesComplete)
        return {...refused("candidate_identity_unavailable"),stage};
      const files = pr.files.map(f=>({...f}));
      // Bound extra reads. Missing text remains unknown, never eligible.
      const translations = files.filter(f=>literal.test(f.path) && !f.path.includes(".."));
      if (translations.length > 0 && translations.length <= 4 && files.every(f=>literal.test(f.path)||f.documentPatchSafe)) {
        for (const f of translations) {
          if (typeof f.blobSha !== "string" || !SHA.test(f.blobSha)) continue;
          const {content} = await get("git/blobs/"+f.blobSha,
            '{content:(if .encoding=="base64" and .size<=65536 then .content else null end)}');
          if (typeof content !== "string") continue;
          const bytes = Buffer.from(content,"base64");
          if (bytes.length>65536 || bytes.includes(0) || bytes.toString("base64")!==content.replace(/\s/g,"")) continue;
          f.headText = new TextDecoder("utf-8",{fatal:true}).decode(bytes);
          f.binary = false;
        }
      }
      const snapshot = {...pr,files};
      if (bundle && translations.length) {
        snapshot.mergeBaseSha = await revision("compare/"+pr.baseSha+"..."+pr.headSha+"?per_page=1",".merge_base_commit.sha");
        snapshot.treeSha = await revision("git/commits/"+pr.headSha,".tree.sha");
      }
      const result = await evaluateStagingApproval(policy,snapshot,bundle,{
        receipts:{github_checks:githubChecksSource({repository,request:read})}
      });
      return {mode:"dry_run",stage,decision:result.decision,reasons:result.reasons,
        hasBundle:Boolean(bundle),servedRevisionVerified:stage.servedRevisionVerified};
    } catch {
      return {...refused("staging_evidence_unavailable"),stage};
    }
  };
}
