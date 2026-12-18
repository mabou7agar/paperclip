import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { canonicalNativeJson, nativeSha256 } from "../canonical.js";

/**
 * Broker-mode workspace commands (OSA-960). Off unless an operator seals a
 * policy file and names it here; with no eligible provider it stays off even
 * then, because ineligible runs are bound to `disabled`, never to local U1.
 */
export const BROKER_POLICY_ENV = "PAPERCLIP_WORKSPACE_COMMAND_BROKER_POLICY";

/** Platform Lead U-D4 bounds. Admission refuses beyond them; nothing is evicted. */
export const BROKER_BOUNDS = Object.freeze({
  manifestFiles: 64,
  manifestFileBytes: 256 * 1024,
  manifestTotalBytes: 1024 * 1024,
  argvBytes: 64 * 1024,
  argCount: 100,
  argChars: 16000,
  maxTimeoutMs: 120_000,
  pidsLimit: 40,
  memory: "384m",
  cpus: "1",
  tmpfsBytes: 32 * 1024 * 1024,
  outputBytes: 24000,
  hostActive: 1,
  companyActive: 1,
  hostQueue: 4,
  queueWaitMs: 60_000,
  quarantineOperations: 16,
  quarantineBytes: 256 * 1024 * 1024,
  rootFsRefusePercent: 85,
  grantTtlMs: 15_000,
  // Shorter than the lease, so a valid token never outlives the lease it starts under.
  startTokenTtlMs: 2_000,
  leaseMs: 3_000,
});

/** The fixed command environment (4 keys). Nothing is inherited. */
export const BROKER_COMMAND_ENV = Object.freeze({ PATH: "/usr/bin:/bin", HOME: "/tmp/home", TMPDIR: "/tmp", LANG: "C.UTF-8" });

/**
 * Providers whose native shell is proven denied (A1) with session continuity.
 * Empty: no provider is eligible, so the feature ships disabled. Adding one
 * requires separately accepted A1 evidence for that provider.
 */
export const A1_PROVEN_PROVIDERS: ReadonlySet<string> = new Set();

const HEX64 = /^[a-f0-9]{64}$/;
const DENIED_SEGMENTS = new Set([".git", ".paperclip", ".codex", ".claude", ".paperclip-dot-home"]);

export type ManifestFile = { path: string; mode: number; size: number; sha256: string };
export type CatalogVector = { vectorId: string; argv: string[]; timeoutMs: number; cwd: string; manifestId: string };
export type BrokerPolicy = {
  version: 1;
  manifest: { id: string; files: ManifestFile[] };
  image: { manifestRootDigest: string; imageId: string; seccompDigest: string; apparmorProfile: string; user: string };
  catalog: CatalogVector[];
  signing: { keyGeneration: number; privateKeyFile: string; revokedGenerations: number[] };
  broker: { hostId: string; publicKeys: Array<{ generation: number; publicKeyPem: string }>; revokedGenerations: number[] };
  spool: { root: string };
};
export type SealedBrokerPolicy = BrokerPolicy & { digest: string; vectors: ReadonlyMap<string, CatalogVector & { digest: string }> };

export class BrokerPolicyError extends Error {
  constructor(readonly code: string) { super(code); this.name = "BrokerPolicyError"; }
}
const fail = (code: string): never => { throw new BrokerPolicyError(code); };
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const exactKeys = (value: unknown, keys: string[], code: string) => {
  if (!isRecord(value) || Object.keys(value).sort().join() !== [...keys].sort().join()) fail(code);
  return value as Record<string, unknown>;
};
const absolute = (value: unknown, code: string) => {
  if (typeof value !== "string" || !path.isAbsolute(value) || path.normalize(value) !== value || value.includes("\0")) fail(code);
  return value as string;
};

/** Rejects extras, aliases, traversal, metadata bits, runtime homes and bound violations (proposal §3.2). */
export function validateManifest(files: unknown): ManifestFile[] {
  if (!Array.isArray(files) || files.length === 0 || files.length > BROKER_BOUNDS.manifestFiles) fail("broker_manifest_file_count");
  const seen = new Set<string>();
  let total = 0;
  const parsed = (files as unknown[]).map(raw => {
    const file = exactKeys(raw, ["path", "mode", "size", "sha256"], "broker_manifest_entry_invalid");
    const name = file.path;
    if (typeof name !== "string" || !name || name.length > 1000 || name.includes("\0") || name.includes("\\") || path.isAbsolute(name)) fail("broker_manifest_path_invalid");
    const parts = (name as string).split("/");
    if (parts.some(part => !part || part === "." || part === "..")) fail("broker_manifest_path_traversal");
    if (parts.some(part => DENIED_SEGMENTS.has(part.toLowerCase()))) fail("broker_manifest_path_denied");
    const alias = (name as string).normalize("NFC").toLowerCase();
    if (seen.has(alias)) fail("broker_manifest_path_alias");
    seen.add(alias);
    if (!Number.isInteger(file.mode) || (file.mode as number) < 0 || ((file.mode as number) & ~0o755)) fail("broker_manifest_mode_invalid");
    if (!Number.isInteger(file.size) || (file.size as number) < 0 || (file.size as number) > BROKER_BOUNDS.manifestFileBytes) fail("broker_manifest_file_bytes");
    total += file.size as number;
    if (typeof file.sha256 !== "string" || !HEX64.test(file.sha256)) fail("broker_manifest_digest_invalid");
    return { path: name as string, mode: file.mode as number, size: file.size as number, sha256: file.sha256 as string };
  });
  if (total > BROKER_BOUNDS.manifestTotalBytes) fail("broker_manifest_total_bytes");
  return parsed.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
}

/** Canonical root digest of a reviewed manifest; the grant pins this value. */
export function manifestRootDigest(files: ManifestFile[]) {
  return nativeSha256({ schema: "paperclip.broker-manifest.v1", files });
}

export function vectorDigest(vector: CatalogVector) {
  return nativeSha256({ schema: "paperclip.broker-vector.v1", ...vector, env: BROKER_COMMAND_ENV, stdin: "" });
}

function validateVector(raw: unknown, manifestId: string): CatalogVector {
  const vector = exactKeys(raw, ["vectorId", "argv", "timeoutMs", "cwd", "manifestId"], "broker_catalog_entry_invalid");
  if (typeof vector.vectorId !== "string" || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(vector.vectorId)) fail("broker_catalog_vector_id_invalid");
  const argv = vector.argv;
  if (!Array.isArray(argv) || argv.length < 1 || argv.length > BROKER_BOUNDS.argCount
    || argv.some(arg => typeof arg !== "string" || arg.length > BROKER_BOUNDS.argChars || arg.includes("\0"))) fail("broker_catalog_argv_invalid");
  absolute((argv as string[])[0], "broker_catalog_program_invalid");
  if ((argv as string[]).reduce((sum, arg) => sum + Buffer.byteLength(arg) + 1, 0) > BROKER_BOUNDS.argvBytes) fail("broker_catalog_argv_bytes");
  if (!Number.isInteger(vector.timeoutMs) || (vector.timeoutMs as number) < 100 || (vector.timeoutMs as number) > BROKER_BOUNDS.maxTimeoutMs) fail("broker_catalog_timeout_invalid");
  absolute(vector.cwd, "broker_catalog_cwd_invalid");
  if (vector.manifestId !== manifestId) fail("broker_catalog_manifest_mismatch");
  return { vectorId: vector.vectorId as string, argv: [...argv as string[]], timeoutMs: vector.timeoutMs as number, cwd: vector.cwd as string, manifestId };
}

/** Pure parse of operator policy bytes. The digest binds every later grant. */
export function parseBrokerPolicy(bytes: Buffer): SealedBrokerPolicy {
  if (bytes.length > 512 * 1024) fail("broker_policy_too_large");
  let raw: unknown;
  try { raw = JSON.parse(bytes.toString("utf8")); } catch { return fail("broker_policy_json_invalid"); }
  const policy = exactKeys(raw, ["version", "manifest", "image", "catalog", "signing", "broker", "spool"], "broker_policy_shape_invalid");
  if (policy.version !== 1) fail("broker_policy_version_unsupported");
  const manifest = exactKeys(policy.manifest, ["id", "files"], "broker_policy_manifest_invalid");
  if (typeof manifest.id !== "string" || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(manifest.id)) fail("broker_policy_manifest_id_invalid");
  const files = validateManifest(manifest.files);
  const image = exactKeys(policy.image, ["manifestRootDigest", "imageId", "seccompDigest", "apparmorProfile", "user"], "broker_policy_image_invalid");
  if (image.manifestRootDigest !== manifestRootDigest(files)) fail("broker_policy_manifest_root_mismatch");
  if (typeof image.imageId !== "string" || !/^sha256:[a-f0-9]{64}$/.test(image.imageId)) fail("broker_policy_image_id_invalid");
  if (typeof image.seccompDigest !== "string" || !HEX64.test(image.seccompDigest)) fail("broker_policy_seccomp_invalid");
  if (typeof image.apparmorProfile !== "string" || !/^[a-z][a-z0-9-]{1,79}$/.test(image.apparmorProfile)) fail("broker_policy_apparmor_invalid");
  if (typeof image.user !== "string" || !/^[1-9][0-9]{0,8}:[1-9][0-9]{0,8}$/.test(image.user)) fail("broker_policy_user_invalid");
  if (!Array.isArray(policy.catalog) || policy.catalog.length === 0 || policy.catalog.length > 64) fail("broker_policy_catalog_invalid");
  const vectors = new Map<string, CatalogVector & { digest: string }>();
  for (const entry of policy.catalog as unknown[]) {
    const vector = validateVector(entry, manifest.id as string);
    if (vectors.has(vector.vectorId)) fail("broker_catalog_vector_duplicate");
    vectors.set(vector.vectorId, Object.freeze({ ...vector, digest: vectorDigest(vector) }));
  }
  const generations = (value: unknown) => {
    if (!Array.isArray(value) || value.length > 64 || value.some(item => !Number.isInteger(item) || item < 1)) fail("broker_policy_key_generation_invalid");
    return [...value as number[]];
  };
  const signing = exactKeys(policy.signing, ["keyGeneration", "privateKeyFile", "revokedGenerations"], "broker_policy_signing_invalid");
  if (!Number.isInteger(signing.keyGeneration) || (signing.keyGeneration as number) < 1) fail("broker_policy_key_generation_invalid");
  absolute(signing.privateKeyFile, "broker_policy_key_path_invalid");
  if (generations(signing.revokedGenerations).includes(signing.keyGeneration as number)) fail("broker_policy_signing_generation_revoked");
  const broker = exactKeys(policy.broker, ["hostId", "publicKeys", "revokedGenerations"], "broker_policy_broker_invalid");
  if (typeof broker.hostId !== "string" || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(broker.hostId)) fail("broker_policy_host_id_invalid");
  if (!Array.isArray(broker.publicKeys) || broker.publicKeys.length < 1 || broker.publicKeys.length > 8) fail("broker_policy_broker_keys_invalid");
  const publicKeys = (broker.publicKeys as unknown[]).map(entry => {
    const key = exactKeys(entry, ["generation", "publicKeyPem"], "broker_policy_broker_keys_invalid");
    if (!Number.isInteger(key.generation) || (key.generation as number) < 1 || typeof key.publicKeyPem !== "string"
      || !key.publicKeyPem.startsWith("-----BEGIN PUBLIC KEY-----") || key.publicKeyPem.length > 1024) fail("broker_policy_broker_keys_invalid");
    return { generation: key.generation as number, publicKeyPem: key.publicKeyPem as string };
  });
  const spool = exactKeys(policy.spool, ["root"], "broker_policy_spool_invalid");
  absolute(spool.root, "broker_policy_spool_invalid");
  return Object.freeze({
    version: 1 as const,
    manifest: { id: manifest.id as string, files },
    image: image as BrokerPolicy["image"],
    catalog: [...vectors.values()].map(({ digest: _digest, ...vector }) => vector),
    signing: { keyGeneration: signing.keyGeneration as number, privateKeyFile: signing.privateKeyFile as string, revokedGenerations: generations(signing.revokedGenerations) },
    broker: { hostId: broker.hostId as string, publicKeys, revokedGenerations: generations(broker.revokedGenerations) },
    spool: spool as BrokerPolicy["spool"],
    digest: createHash("sha256").update(bytes).digest("hex"),
    vectors,
  });
}

/** Same sealing rule as the local agent launch policy: root-owned path, no group or world write, no links. */
export function assertOperatorSealed(file: string, maxBytes: number) {
  for (let current = file; ; current = path.dirname(current)) {
    const stat = fs.lstatSync(current);
    if (stat.isSymbolicLink() || stat.uid !== 0 || (stat.mode & 0o022)
      || (current === file ? !stat.isFile() || stat.size > maxBytes : !stat.isDirectory())) fail("broker_policy_not_sealed");
    if (current === "/") break;
  }
}

/** The control-domain signing key: a private regular file, never group- or world-readable, in a root-sealed directory. */
export function assertPrivateKeySealed(file: string) {
  const stat = fs.lstatSync(file);
  if (stat.isSymbolicLink() || !stat.isFile() || (stat.mode & 0o077) || stat.size > 4096) fail("broker_signing_key_not_sealed");
  for (let current = path.dirname(file); ; current = path.dirname(current)) {
    const directory = fs.lstatSync(current);
    if (directory.isSymbolicLink() || !directory.isDirectory() || directory.uid !== 0 || (directory.mode & 0o022)) fail("broker_signing_key_not_sealed");
    if (current === "/") break;
  }
}

export type BrokerPolicySource = { read(file: string): Buffer; assertSealed(file: string): void };
const operatorSource: BrokerPolicySource = {
  read: file => fs.readFileSync(file),
  assertSealed: file => assertOperatorSealed(file, 512 * 1024),
};

/** Returns null when broker mode is not configured. Throws when configured but not sealed or invalid. */
export function readSealedBrokerPolicy(environment: NodeJS.ProcessEnv = process.env, source: BrokerPolicySource = operatorSource): SealedBrokerPolicy | null {
  const file = environment[BROKER_POLICY_ENV];
  if (file === undefined) return null;
  absolute(file, "broker_policy_path_invalid");
  source.assertSealed(file);
  return parseBrokerPolicy(source.read(file));
}

export type CommandConfinement =
  | { version: 1; mode: "legacy" }
  | { version: 1; mode: "disabled"; reason: string }
  | { version: 1; mode: "broker"; policyDigest: string; workspaceKey: string; workspaceGeneration: number };

export function parseCommandConfinement(value: unknown): CommandConfinement | null {
  if (!isRecord(value) || value.version !== 1) return null;
  if (value.mode === "legacy") return { version: 1, mode: "legacy" };
  if (value.mode === "disabled" && typeof value.reason === "string") return { version: 1, mode: "disabled", reason: value.reason };
  if (value.mode === "broker" && typeof value.policyDigest === "string" && HEX64.test(value.policyDigest)
    && typeof value.workspaceKey === "string" && HEX64.test(value.workspaceKey)
    && Number.isInteger(value.workspaceGeneration) && (value.workspaceGeneration as number) >= 1) {
    return { version: 1, mode: "broker", policyDigest: value.policyDigest, workspaceKey: value.workspaceKey, workspaceGeneration: value.workspaceGeneration as number };
  }
  return null;
}

export function brokerWorkspaceKey(companyId: string, canonicalWorkspaceRoot: string) {
  return createHash("sha256").update(canonicalNativeJson({ companyId, root: canonicalWorkspaceRoot })).digest("hex");
}

export type ConfinementInput = {
  environment?: NodeJS.ProcessEnv;
  policySource?: BrokerPolicySource;
  provenProviders?: ReadonlySet<string>;
  providerKind: string;
  workspaceBridge: boolean;
  launchPolicyActive: boolean;
  companyId: string;
  canonicalWorkspaceRoot: string | null;
};

/**
 * Decide a run's command confinement at admission. Unconfigured keeps legacy
 * U1 unchanged (U-D3). Configured but invalid, unsealed or ineligible binds
 * `disabled`: no workspace_run and no local fallback.
 */
export function decideCommandConfinement(input: ConfinementInput): CommandConfinement {
  const environment = input.environment ?? process.env;
  if (environment[BROKER_POLICY_ENV] === undefined) return { version: 1, mode: "legacy" };
  let policy: SealedBrokerPolicy | null;
  try { policy = readSealedBrokerPolicy(environment, input.policySource); } catch (error) {
    return { version: 1, mode: "disabled", reason: error instanceof BrokerPolicyError ? error.code : "broker_policy_unreadable" };
  }
  if (!policy) return { version: 1, mode: "legacy" };
  if (!input.workspaceBridge || !input.canonicalWorkspaceRoot) return { version: 1, mode: "disabled", reason: "broker_workspace_bridge_unavailable" };
  if (!input.launchPolicyActive) return { version: 1, mode: "disabled", reason: "broker_launch_policy_inactive" };
  if (!(input.provenProviders ?? A1_PROVEN_PROVIDERS).has(input.providerKind)) return { version: 1, mode: "disabled", reason: "broker_provider_shell_not_proven" };
  return { version: 1, mode: "broker", policyDigest: policy.digest,
    workspaceKey: brokerWorkspaceKey(input.companyId, input.canonicalWorkspaceRoot), workspaceGeneration: 1 };
}
