import { createHash } from "node:crypto";
import { BROKER_BOUNDS, BROKER_COMMAND_ENV } from "../policy.js";

/** Pins the broker verifies before every start (X06, O4 flat container). */
export type ImagePins = { imageId: string; manifestRootDigest: string; seccompDigest: string; apparmorProfile: string; user: string };
export type ContainerSpec = { grantId: string; cidfile: string; seccompFile: string; argv: string[]; cwd: string; pins: ImagePins };

const MEMORY_BYTES = 384 * 1024 * 1024;
const TMPFS = `rw,noexec,nosuid,nodev,size=${BROKER_BOUNDS.tmpfsBytes}`;

/** Exact `docker create` arguments: no bind mounts, no network, no added capabilities, no inherited environment. */
export function containerCreateArgs(spec: ContainerSpec): string[] {
  return ["create", "--cidfile", spec.cidfile, "--network", "none", "--cap-drop", "ALL", "--read-only", "--user", spec.pins.user,
    "--security-opt", "no-new-privileges", "--security-opt", `seccomp=${spec.seccompFile}`, "--security-opt", `apparmor=${spec.pins.apparmorProfile}`,
    "--pids-limit", String(BROKER_BOUNDS.pidsLimit), "--memory", BROKER_BOUNDS.memory, "--memory-swap", BROKER_BOUNDS.memory, "--cpus", BROKER_BOUNDS.cpus,
    "--tmpfs", `/tmp:${TMPFS}`, "--workdir", spec.cwd, "--init",
    ...Object.entries(BROKER_COMMAND_ENV).flatMap(([key, value]) => ["--env", `${key}=${value}`]),
    "--label", `paperclip.broker.grant=${spec.grantId}`, "--entrypoint", spec.argv[0]!, spec.pins.imageId, ...spec.argv.slice(1)];
}

const list = (value: unknown) => Array.isArray(value) ? value as unknown[] : [];
const object = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

/**
 * Compare `docker inspect` output with the sealed set. Any difference is a
 * named mismatch; the caller refuses start and tears down by recorded ID.
 */
export function effectiveConfigMismatches(inspect: unknown, pins: ImagePins, expected: { grantId: string; argv: string[]; cwd: string }): string[] {
  const root = object(inspect), host = object(root.HostConfig), config = object(root.Config);
  const problems: string[] = [];
  const check = (ok: boolean, code: string) => { if (!ok) problems.push(code); };
  check(root.Image === pins.imageId, "image_id");
  check(host.ReadonlyRootfs === true, "read_only");
  check(host.NetworkMode === "none", "network");
  check(host.Privileged === false, "privileged");
  check(list(host.CapDrop).map(String).map(value => value.toUpperCase()).includes("ALL") && list(host.CapAdd).length === 0, "capabilities");
  const securityOpt = list(host.SecurityOpt).map(String);
  check(securityOpt.some(value => value === "no-new-privileges" || value === "no-new-privileges:true"), "no_new_privileges");
  check(root.AppArmorProfile === pins.apparmorProfile && securityOpt.includes(`apparmor=${pins.apparmorProfile}`), "apparmor");
  const seccomp = securityOpt.filter(value => value.startsWith("seccomp="));
  check(seccomp.length === 1 && createHash("sha256").update(seccomp[0]!.slice("seccomp=".length)).digest("hex") === pins.seccompDigest, "seccomp");
  check(list(host.Binds).length === 0 && list(root.Mounts).length === 0 && list(host.Mounts).length === 0, "mounts");
  check(list(host.Devices).length === 0 && list(host.VolumesFrom).length === 0, "devices");
  check(JSON.stringify(Object.keys(object(host.Tmpfs))) === JSON.stringify(["/tmp"]) && object(host.Tmpfs)["/tmp"] === TMPFS, "tmpfs");
  check(config.User === pins.user, "user");
  check(host.PidsLimit === BROKER_BOUNDS.pidsLimit && host.Memory === MEMORY_BYTES && host.NanoCpus === 1_000_000_000, "resources");
  check(JSON.stringify([...list(config.Env).map(String)].sort()) === JSON.stringify(Object.entries(BROKER_COMMAND_ENV).map(([k, v]) => `${k}=${v}`).sort()), "environment");
  check(object(config.Labels)["paperclip.broker.grant"] === expected.grantId, "grant_label");
  check(JSON.stringify([...list(config.Entrypoint), ...list(config.Cmd)]) === JSON.stringify(expected.argv) && config.WorkingDir === expected.cwd, "command");
  check(host.PidMode === "" || host.PidMode === undefined, "pid_namespace");
  check(host.IpcMode === "private" || host.IpcMode === "none" || host.IpcMode === "shareable", "ipc_namespace");
  return problems;
}

/** Count `mountinfo` lines that still reference a recorded container ID (X07 mount absence). */
export function mountsReferencing(mountinfo: string, containerId: string): number {
  if (!/^[a-f0-9]{64}$/.test(containerId)) throw new Error("broker_container_id_invalid");
  return mountinfo.split("\n").filter(line => line.includes(containerId)).length;
}
