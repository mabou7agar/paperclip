// Migrations that upstream released before its migration-compatibility gate
// existed (upstream e8e548e85, 2026-11-11). They carry no
// `paperclip:migration-compat` directive, and adding one now would change
// their bytes, which client.ts pins by sha256 for 0484/0485.
//
// The fork merged upstream after renumbering these files (old upstream number
// in the comment), so the gate sees them as "added since the merge base" even
// though upstream shipped them already. The pull-request and `--check` guards
// skip them only while their content still matches the hash below; any edit
// puts them back under the normal rules.
//
// This does not change how deployers classify them: 0483 and 0484 still
// classify as requires_staging, and the guards print that as a notice, so the
// release that first carries them needs a maintenance (non-rolling) deploy.
//
// Loaded with Node's built-in type stripping by .github/scripts, like
// migration-compatibility.ts: only node: built-in imports, no TS-only syntax.
import { createHash } from "node:crypto";

export const PRE_COMPATIBILITY_GATE_MIGRATIONS: ReadonlyMap<string, string> = new Map([
  // upstream 0452
  ["0470_secret_proposal_secret_cascade.sql", "931c74bd4c507124375f31d6fdba9343f143506838804154be899096bb9ab209"],
  // upstream 0462
  ["0480_plugin_lifecycle_resource_cursors.sql", "9f0e9e0cd7afe691282efb87b59685cb613f3c7233cbafccf694c16f90955cf8"],
  // upstream 0464
  ["0482_project_environment.sql", "f3473c856e291203a92bbf3032b427c8d9df5890ef2967a56e20d02fe5a5a1db"],
  // upstream 0465
  ["0483_better_auth_account_identity.sql", "5a6438d8f658cc28a77260b5df84115537969e2fb28caa92c185059c393bb6d2"],
  // upstream 0466
  ["0484_drop_project_environment.sql", "07ca1c666c6471fdb9ce7a0a5fb31bf1a074138466fa8daae50b53199b8e0d7c"],
  // upstream 0467
  ["0485_fair_human_torch.sql", "50ce0eb2567570b098bea1de92fe6a220d139e4ba83438195fbbad1be51e31a1"],
]);

/** True when the file is a known pre-gate upstream migration with unchanged content. */
export function isPreCompatibilityGateMigration(fileName: string, sql: string): boolean {
  const baseName = fileName.split("/").pop() ?? fileName;
  const expected = PRE_COMPATIBILITY_GATE_MIGRATIONS.get(baseName);
  return expected !== undefined && createHash("sha256").update(sql).digest("hex") === expected;
}
