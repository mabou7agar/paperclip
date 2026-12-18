import type { BrokerChannel } from "./channel.js";
import type { BrokerClock } from "./clock.js";
import { parseCommandConfinement, type CommandConfinement, type SealedBrokerPolicy } from "./policy.js";
import type { KeyRing } from "./protocol.js";
import type { FenceTrace } from "./operations.js";
import type { RunnerBridgeCommandMode } from "../runner-bridge-tools.js";

/** Server-owned broker wiring for a broker-mode run. Never derived from tool input. */
export type WorkspaceCommandBrokerRuntime = {
  channel: BrokerChannel;
  ring: KeyRing;
  clock: BrokerClock;
  hostId: string;
  /** Re-reads the sealed policy; null or a throw means it is missing or invalid now. */
  readPolicy: () => SealedBrokerPolicy | null;
  pollMs?: number;
  /** Ordered-trace hook for fence tests; called inside the fence transaction. */
  trace?: FenceTrace;
};

const record = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

/**
 * The run record is authoritative (X01). The in-memory binding only makes it
 * stricter: if either says broker or disabled, the run never reaches local U1.
 * A record that exists but does not parse is disabled, never legacy.
 */
export function effectiveCommandConfinement(bound: CommandConfinement | undefined, runResultJson: unknown): CommandConfinement {
  const raw = record(runResultJson).commandConfinement;
  const stored = raw === undefined ? null : parseCommandConfinement(raw) ?? { version: 1 as const, mode: "disabled" as const, reason: "broker_confinement_record_invalid" };
  if (stored && stored.mode !== "legacy") return stored;
  if (bound && bound.mode !== "legacy") return bound;
  return stored ?? bound ?? { version: 1, mode: "legacy" };
}

/** What to advertise: broker vectors only while the sealed policy still matches the run's bound digest. */
export function commandModeFor(confinement: CommandConfinement | undefined, runtime: WorkspaceCommandBrokerRuntime | undefined): RunnerBridgeCommandMode {
  if (!confinement || confinement.mode === "legacy") return { kind: "legacy" };
  if (confinement.mode === "disabled" || !runtime) return { kind: "none" };
  const policy = currentPolicy(confinement, runtime);
  return policy ? { kind: "broker", vectorIds: [...policy.vectors.keys()] } : { kind: "none" };
}

export function currentPolicy(confinement: Extract<CommandConfinement, { mode: "broker" }>, runtime: WorkspaceCommandBrokerRuntime) {
  try {
    const policy = runtime.readPolicy();
    return policy && policy.digest === confinement.policyDigest ? policy : null;
  } catch { return null; }
}
