import fs from "node:fs";
import { readLocalAgentLaunchPolicy } from "@paperclipai/adapter-utils/local-agent-launch-policy";
import type { Db } from "@paperclipai/db";
import { SpoolChannel } from "./channel.js";
import { systemBrokerClock } from "./clock.js";
import { bindRunCommandConfinement } from "./operations.js";
import { assertPrivateKeySealed, BROKER_POLICY_ENV, decideCommandConfinement, readSealedBrokerPolicy, type CommandConfinement, type SealedBrokerPolicy } from "./policy.js";
import { keyRing } from "./protocol.js";
import type { WorkspaceCommandBrokerRuntime } from "./runtime.js";

function launchPolicyActive() {
  try { return readLocalAgentLaunchPolicy() !== null; } catch { return false; }
}

/** Control-side broker wiring from the sealed policy. Throws when any part is unavailable. */
export function createWorkspaceCommandBrokerRuntime(policy: SealedBrokerPolicy, environment: NodeJS.ProcessEnv = process.env): WorkspaceCommandBrokerRuntime {
  assertPrivateKeySealed(policy.signing.privateKeyFile);
  const ring = keyRing({
    signer: { generation: policy.signing.keyGeneration, privateKeyPem: fs.readFileSync(policy.signing.privateKeyFile, "utf8") },
    verifiers: policy.broker.publicKeys,
    revoked: policy.broker.revokedGenerations,
  });
  return { channel: SpoolChannel.control(policy.spool.root), ring, clock: systemBrokerClock, hostId: policy.broker.hostId,
    readPolicy: () => readSealedBrokerPolicy(environment) };
}

/**
 * Bind a Dot run's command confinement at admission (X01). With no policy
 * configured this does nothing, so legacy runs see no new reads or writes.
 * A broker run whose runtime cannot be built keeps its broker record: the
 * tool is withheld and dispatch is denied, never moved to local U1.
 */
export async function admitWorkspaceCommandConfinement(db: Db, input: {
  companyId: string; runId: string; providerKind: string; workspaceRoot: string; environment?: NodeJS.ProcessEnv;
}): Promise<{ confinement?: CommandConfinement; runtime?: WorkspaceCommandBrokerRuntime }> {
  const environment = input.environment ?? process.env;
  if (environment[BROKER_POLICY_ENV] === undefined) return {};
  const canonicalWorkspaceRoot = await fs.promises.realpath(input.workspaceRoot).catch(() => null);
  const decided = decideCommandConfinement({ environment, providerKind: input.providerKind, workspaceBridge: true,
    launchPolicyActive: launchPolicyActive(), companyId: input.companyId, canonicalWorkspaceRoot });
  const confinement = await bindRunCommandConfinement(db, { companyId: input.companyId, runId: input.runId, decided });
  if (confinement.mode !== "broker") return { confinement };
  try {
    const policy = readSealedBrokerPolicy(environment);
    return { confinement, runtime: policy && policy.digest === confinement.policyDigest ? createWorkspaceCommandBrokerRuntime(policy, environment) : undefined };
  } catch { return { confinement }; }
}
