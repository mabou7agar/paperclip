import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { mkdir } from "node:fs/promises";
import { memoryChannelPair, SpoolChannel, type BrokerChannel } from "../workspace-command-broker/channel.js";
import type { BrokerClock } from "../workspace-command-broker/clock.js";
import { containerCreateArgs, type ContainerSpec } from "../workspace-command-broker/host/container.js";
import { BrokerHost, DockerAmbiguousError, type DockerPort, type HostProbe } from "../workspace-command-broker/host/broker.js";
import { FileBrokerLedger, type BrokerLedger } from "../workspace-command-broker/host/ledger.js";
import type { OutputCapture } from "../workspace-command-broker/output.js";
import { BROKER_COMMAND_ENV, manifestRootDigest, parseBrokerPolicy, type SealedBrokerPolicy } from "../workspace-command-broker/policy.js";
import { keyRing, type KeyRing, type SignedMessage } from "../workspace-command-broker/protocol.js";

/** Synthetic fixtures only: no real image, key, workspace data or Docker. */
export const SECCOMP_JSON = JSON.stringify({ defaultAction: "SCMP_ACT_ERRNO", syscalls: [] });

export function keyPair() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return { privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(), publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString() };
}

export function policyDocument(overrides: { vectors?: Array<{ vectorId: string; argv: string[]; timeoutMs: number }>; brokerPublicKeyPem: string; spoolRoot?: string }) {
  const files = [{ path: "bin/hello.sh", mode: 0o755, size: 22, sha256: createHash("sha256").update("#!/bin/sh\necho hello\n").digest("hex") }];
  const vectors = overrides.vectors ?? [{ vectorId: "hello", argv: ["/bin/sh", "/work/bin/hello.sh"], timeoutMs: 5000 }];
  return {
    version: 1,
    manifest: { id: "synthetic-v1", files },
    image: { manifestRootDigest: manifestRootDigest(files), imageId: `sha256:${"a".repeat(64)}`,
      seccompDigest: createHash("sha256").update(SECCOMP_JSON).digest("hex"), apparmorProfile: "paperclip-command", user: "1000:1000" },
    catalog: vectors.map(vector => ({ ...vector, cwd: "/work", manifestId: "synthetic-v1" })),
    signing: { keyGeneration: 1, privateKeyFile: "/etc/paperclip/broker/control-signing.pem", revokedGenerations: [] },
    broker: { hostId: "host-1", publicKeys: [{ generation: 1, publicKeyPem: overrides.brokerPublicKeyPem }], revokedGenerations: [] },
    spool: { root: overrides.spoolRoot ?? "/var/lib/paperclip/broker-spool" },
  };
}

export function sealedPolicy(document: unknown): SealedBrokerPolicy {
  return parseBrokerPolicy(Buffer.from(JSON.stringify(document)));
}

/** Virtual time: each sleep advances it, then yields to I/O. */
export class ManualClock implements BrokerClock {
  constructor(public t = 1_800_000_000_000) {}
  now() { return this.t; }
  async sleep(ms: number) { this.t += ms; await new Promise(resolve => setTimeout(resolve, 1)); }
  advance(ms: number) { this.t += ms; }
}

type FakeContainer = { spec: ContainerSpec; running: boolean; exited: boolean; exitCode: number | null; killed: boolean; startedAt: number | null };
export type FakeDockerFaults = {
  createAmbiguous?: boolean;
  createRefused?: boolean;
  tamper?: (inspect: Record<string, any>) => void;
  tamperAfterCreateCalls?: number;
  waitFails?: boolean;
  removeThrows?: boolean;
  survivesRemove?: boolean;
  runMs?: number;
  exitCode?: number;
  output?: Buffer;
  /** Called on each inspect with its 1-based count; may advance time or deliver messages. */
  onInspect?: (count: number) => void | Promise<void>;
  waitHangs?: boolean;
  killIgnored?: boolean;
  /** wait rejects at once while the command keeps running. */
  waitRejectsWhileRunning?: boolean;
  /** docker start acknowledges only after this promise settles (the command runs from the call). */
  startAck?: Promise<void>;
  createHangs?: boolean;
};

/** Fake Docker daemon. Inspect output is derived from the exact `docker create` argv. */
export class FakeDocker implements DockerPort {
  containers = new Map<string, FakeContainer>();
  calls: Array<{ op: string; id?: string; at: number }> = [];
  inspections = 0;
  constructor(readonly clock: BrokerClock, public faults: FakeDockerFaults = {}) {}

  async create(spec: ContainerSpec) {
    this.calls.push({ op: "create", at: this.clock.now() });
    if (this.faults.createAmbiguous) throw new DockerAmbiguousError();
    if (this.faults.createHangs) return new Promise<string>(() => {});
    if (this.faults.createRefused) throw new Error("daemon refused");
    containerCreateArgs(spec); // the real argument builder must accept the spec
    const id = randomBytes(32).toString("hex");
    this.containers.set(id, { spec, running: false, exited: false, exitCode: null, killed: false, startedAt: null });
    return id;
  }

  async inspect(id: string) {
    const container = this.containers.get(id);
    if (!container) return null;
    this.inspections++;
    await this.faults.onInspect?.(this.inspections);
    const { spec } = container;
    const inspect: Record<string, any> = {
      Image: spec.pins.imageId, AppArmorProfile: spec.pins.apparmorProfile, Mounts: [],
      HostConfig: { ReadonlyRootfs: true, NetworkMode: "none", Privileged: false, CapDrop: ["ALL"], CapAdd: null,
        SecurityOpt: ["no-new-privileges", `seccomp=${SECCOMP_JSON}`, `apparmor=${spec.pins.apparmorProfile}`],
        Binds: null, Mounts: null, Devices: [], VolumesFrom: null, Tmpfs: { "/tmp": "rw,noexec,nosuid,nodev,size=33554432" },
        PidsLimit: 40, Memory: 384 * 1024 * 1024, NanoCpus: 1_000_000_000, PidMode: "", IpcMode: "private" },
      Config: { User: spec.pins.user, Env: Object.entries(BROKER_COMMAND_ENV).map(([key, value]) => `${key}=${value}`),
        Labels: { "paperclip.broker.grant": spec.grantId }, Entrypoint: [spec.argv[0]], Cmd: spec.argv.slice(1), WorkingDir: spec.cwd },
    };
    if (this.faults.tamper && this.inspections > (this.faults.tamperAfterCreateCalls ?? 0)) this.faults.tamper(inspect);
    return inspect;
  }

  async start(id: string) {
    const container = this.containers.get(id)!;
    this.calls.push({ op: "start", id, at: this.clock.now() });
    container.running = true; container.startedAt = this.clock.now();
    if (this.faults.startAck) await this.faults.startAck;
  }

  async wait(id: string) {
    const container = this.containers.get(id)!;
    if (this.faults.waitHangs) return new Promise<number>(() => {});
    if (this.faults.waitRejectsWhileRunning) throw new Error("wait stream reset");
    for (;;) {
      if (container.killed) { container.running = false; container.exited = true; break; }
      if (container.startedAt !== null && this.clock.now() - container.startedAt >= (this.faults.runMs ?? 50)) {
        container.running = false; container.exited = true; container.exitCode = this.faults.exitCode ?? 0; break;
      }
      await this.clock.sleep(5);
    }
    if (this.faults.waitFails) throw new Error("wait connection lost");
    return container.killed ? 137 : container.exitCode ?? 0;
  }

  async kill(id: string) {
    this.calls.push({ op: "kill", id, at: this.clock.now() });
    const container = this.containers.get(id);
    if (container && !this.faults.killIgnored) container.killed = true;
  }

  async logs(id: string, capture: OutputCapture) { this.calls.push({ op: "logs", id, at: this.clock.now() }); return this.writeLogs(capture); }
  private async writeLogs(capture: OutputCapture) { capture.push(this.faults.output ?? Buffer.from("hello\n")); }

  async remove(id: string) {
    this.calls.push({ op: "remove", id, at: this.clock.now() });
    if (this.faults.removeThrows) throw new Error("daemon unreachable");
    if (!this.faults.survivesRemove) this.containers.delete(id);
    return id;
  }

  created() { return this.calls.filter(call => call.op === "create").length; }
  started() { return this.calls.filter(call => call.op === "start").length; }
}

export class FakeProbe implements HostProbe {
  diskPercent = 40;
  lingeringMounts = new Set<string>();
  unknownCgroup = false;
  constructor(readonly docker: FakeDocker) {}
  async rootFsUsedPercent() { return this.diskPercent; }
  async cgroupProcesses(id: string) { return this.unknownCgroup ? null : this.docker.containers.get(id)?.running ? 1 : 0; }
  async mountsReferencing(id: string) { return this.lingeringMounts.has(id) ? 1 : 0; }
}

export type BrokerWorld = {
  clock: BrokerClock;
  control: BrokerChannel & { sent: SignedMessage[] };
  brokerChannel: BrokerChannel & { sent: SignedMessage[] };
  controlRing: KeyRing;
  brokerRing: KeyRing;
  policy: SealedBrokerPolicy;
  docker: FakeDocker;
  probe: FakeProbe;
  ledgerRoot: string;
  host: BrokerHost;
  keys: { control: ReturnType<typeof keyPair>; broker: ReturnType<typeof keyPair> };
};

export async function brokerWorld(options: { clock?: BrokerClock; faults?: FakeDockerFaults; vectors?: Array<{ vectorId: string; argv: string[]; timeoutMs: number }>;
  spool?: boolean; wrapLedger?: (ledger: BrokerLedger) => BrokerLedger; portTimeoutMs?: number; stopGraceMs?: number } = {}): Promise<BrokerWorld> {
  const clock = options.clock ?? new ManualClock();
  const keys = { control: keyPair(), broker: keyPair() };
  const policy = sealedPolicy(policyDocument({ brokerPublicKeyPem: keys.broker.publicKeyPem, vectors: options.vectors }));
  let { control, broker } = memoryChannelPair();
  if (options.spool) {
    const root = await mkdtemp(path.join(tmpdir(), "broker-spool-"));
    await mkdir(path.join(root, "to-broker")); await mkdir(path.join(root, "to-control"));
    // The same spool directory serves every grant, as on a real host; `sent` is kept for assertions.
    const withSent = (channel: BrokerChannel) => {
      const sent: SignedMessage[] = [];
      return { sent, send: async (message: SignedMessage) => { sent.push(message); await channel.send(message); },
        receive: (grantId?: string) => channel.receive(grantId), release: (grantId: string) => channel.release!(grantId) };
    };
    control = withSent(SpoolChannel.control(root)); broker = withSent(SpoolChannel.broker(root));
  }
  const controlRing = keyRing({ signer: { generation: 1, privateKeyPem: keys.control.privateKeyPem }, verifiers: [{ generation: 1, publicKeyPem: keys.broker.publicKeyPem }] });
  const brokerRing = keyRing({ signer: { generation: 1, privateKeyPem: keys.broker.privateKeyPem }, verifiers: [{ generation: 1, publicKeyPem: keys.control.publicKeyPem }] });
  const docker = new FakeDocker(clock, options.faults);
  const probe = new FakeProbe(docker);
  const ledgerRoot = await mkdtemp(path.join(tmpdir(), "broker-ledger-"));
  const ledger = await FileBrokerLedger.open(ledgerRoot);
  const host = new BrokerHost({ hostId: "host-1", channel: broker, ring: brokerRing, ledger: options.wrapLedger ? options.wrapLedger(ledger) : ledger, docker, probe, clock,
    policy: { digest: policy.digest, pins: { ...policy.image }, vectors: policy.vectors }, seccompFile: "/etc/paperclip/broker/seccomp.json", scratchRoot: ledgerRoot, pollMs: 10,
    portTimeoutMs: options.portTimeoutMs, stopGraceMs: options.stopGraceMs });
  return { clock, control, brokerChannel: broker, controlRing, brokerRing, policy, docker, probe, ledgerRoot, host, keys };
}

/** Drives the host until `done` settles. */
export async function pumpHost<T>(world: Pick<BrokerWorld, "host" | "clock">, done: Promise<T>, pollMs = 5): Promise<T> {
  let finished = false;
  const result = done.finally(() => { finished = true; });
  while (!finished) { await world.host.tick(); await world.clock.sleep(pollMs); }
  await Promise.all(world.host.pending);
  return result;
}
