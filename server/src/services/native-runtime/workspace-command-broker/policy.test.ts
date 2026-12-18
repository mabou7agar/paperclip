import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { keyPair, policyDocument } from "../__fixtures__/workspace-command-broker.js";
import { A1_PROVEN_PROVIDERS, BROKER_POLICY_ENV, BrokerPolicyError, decideCommandConfinement, parseBrokerPolicy, readSealedBrokerPolicy, validateManifest, type BrokerPolicySource } from "./policy.js";
import { effectiveCommandConfinement } from "./runtime.js";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const file = (name: string, extra: Record<string, unknown> = {}) => ({ path: name, mode: 0o644, size: 1, sha256: sha(name), ...extra });
const brokerKey = keyPair().publicKeyPem;
const bytes = (document: unknown) => Buffer.from(JSON.stringify(document));
const source = (document: unknown, sealed = true): BrokerPolicySource => ({
  read: () => bytes(document), assertSealed: () => { if (!sealed) throw new BrokerPolicyError("broker_policy_not_sealed"); },
});
const base = { providerKind: "openai_dot", workspaceBridge: true, launchPolicyActive: true, companyId: "c1", canonicalWorkspaceRoot: "/work/root" };

describe("broker policy and manifest (proposal test 7)", () => {
  it.each([
    ["extra field", [file("a.txt", { owner: 0 })], "broker_manifest_entry_invalid"],
    ["case alias", [file("A.txt"), file("a.txt")], "broker_manifest_path_alias"],
    ["traversal", [file("../a.txt")], "broker_manifest_path_traversal"],
    ["absolute", [file("/etc/passwd")], "broker_manifest_path_invalid"],
    ["backslash", [file("a\\b")], "broker_manifest_path_invalid"],
    ["NUL", [file("a\0b")], "broker_manifest_path_invalid"],
    [".git", [file("sub/.git/config")], "broker_manifest_path_denied"],
    [".paperclip", [file(".PaperClip/env")], "broker_manifest_path_denied"],
    ["runtime home", [file(".codex/auth.json")], "broker_manifest_path_denied"],
    ["setuid", [file("a", { mode: 0o4755 })], "broker_manifest_mode_invalid"],
    ["setgid", [file("a", { mode: 0o2755 })], "broker_manifest_mode_invalid"],
    ["per-file bytes", [file("a", { size: 256 * 1024 + 1 })], "broker_manifest_file_bytes"],
    ["file count", Array.from({ length: 65 }, (_, i) => file(`f${i}`)), "broker_manifest_file_count"],
    ["total bytes", Array.from({ length: 5 }, (_, i) => file(`f${i}`, { size: 256 * 1024 })), "broker_manifest_total_bytes"],
    ["digest", [file("a", { sha256: "zz" })], "broker_manifest_digest_invalid"],
  ])("rejects %s", (_name, files, code) => {
    expect(() => validateManifest(files)).toThrow(code);
  });

  it("binds the manifest root digest, the vector digests and the policy bytes", () => {
    const document = policyDocument({ brokerPublicKeyPem: brokerKey });
    const policy = parseBrokerPolicy(bytes(document));
    expect(policy.digest).toBe(sha(JSON.stringify(document)));
    expect(policy.vectors.get("hello")?.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(() => parseBrokerPolicy(bytes({ ...document, image: { ...document.image, manifestRootDigest: "0".repeat(64) } }))).toThrow("broker_policy_manifest_root_mismatch");
    expect(() => parseBrokerPolicy(bytes({ ...document, extra: true }))).toThrow("broker_policy_shape_invalid");
    expect(() => parseBrokerPolicy(bytes({ ...document, catalog: [{ ...document.catalog[0], argv: ["sh"] }] }))).toThrow("broker_catalog_program_invalid");
    expect(() => parseBrokerPolicy(bytes({ ...document, catalog: [{ ...document.catalog[0], argv: ["/bin/sh", ...Array.from({ length: 5 }, () => "x".repeat(16000))] }] }))).toThrow("broker_catalog_argv_bytes");
    expect(() => parseBrokerPolicy(bytes({ ...document, catalog: [{ ...document.catalog[0], timeoutMs: 120_001 }] }))).toThrow("broker_catalog_timeout_invalid");
    expect(() => parseBrokerPolicy(bytes({ ...document, signing: { ...document.signing, revokedGenerations: [1] } }))).toThrow("broker_policy_signing_generation_revoked");
  });
});

describe("run command confinement (X01, U-D3, A1)", () => {
  it("keeps legacy U1 when unconfigured and never reads a policy", () => {
    const reads: string[] = [];
    expect(decideCommandConfinement({ ...base, environment: {}, policySource: { read: name => { reads.push(name); return Buffer.alloc(0); }, assertSealed: () => {} } }))
      .toEqual({ version: 1, mode: "legacy" });
    expect(reads).toEqual([]);
  });

  it("ships disabled: no provider has proven native shell denial", () => {
    expect([...A1_PROVEN_PROVIDERS]).toEqual([]);
    const environment = { [BROKER_POLICY_ENV]: "/etc/paperclip/broker/policy.json" };
    const document = policyDocument({ brokerPublicKeyPem: brokerKey });
    expect(decideCommandConfinement({ ...base, environment, policySource: source(document) })).toEqual({ version: 1, mode: "disabled", reason: "broker_provider_shell_not_proven" });
  });

  it("binds broker only for an eligible binding with a sealed valid policy, and disables every other configured case", () => {
    const environment = { [BROKER_POLICY_ENV]: "/etc/paperclip/broker/policy.json" };
    const document = policyDocument({ brokerPublicKeyPem: brokerKey });
    const proven = new Set(["openai_dot"]);
    const broker = decideCommandConfinement({ ...base, environment, policySource: source(document), provenProviders: proven });
    expect(broker).toMatchObject({ mode: "broker", policyDigest: sha(JSON.stringify(document)), workspaceGeneration: 1 });
    expect(decideCommandConfinement({ ...base, environment, policySource: source(document, false), provenProviders: proven })).toMatchObject({ mode: "disabled", reason: "broker_policy_not_sealed" });
    expect(decideCommandConfinement({ ...base, environment, policySource: source({ junk: true }), provenProviders: proven })).toMatchObject({ mode: "disabled", reason: "broker_policy_shape_invalid" });
    expect(decideCommandConfinement({ ...base, launchPolicyActive: false, environment, policySource: source(document), provenProviders: proven })).toMatchObject({ mode: "disabled", reason: "broker_launch_policy_inactive" });
    expect(decideCommandConfinement({ ...base, canonicalWorkspaceRoot: null, environment, policySource: source(document), provenProviders: proven })).toMatchObject({ mode: "disabled" });
    expect(() => readSealedBrokerPolicy({ [BROKER_POLICY_ENV]: "relative/policy.json" }, source(document))).toThrow("broker_policy_path_invalid");
  });

  it("treats the run record as authoritative and only lets the binding make it stricter", () => {
    const broker = { version: 1 as const, mode: "broker" as const, policyDigest: "a".repeat(64), workspaceKey: "b".repeat(64), workspaceGeneration: 1 };
    expect(effectiveCommandConfinement(undefined, { commandConfinement: broker })).toEqual(broker);
    // Policy removed and binding rebuilt as legacy: the stored broker record still wins.
    expect(effectiveCommandConfinement({ version: 1, mode: "legacy" }, { commandConfinement: broker })).toEqual(broker);
    // Record lost from the run row: the in-memory broker binding still wins.
    expect(effectiveCommandConfinement(broker, {})).toEqual(broker);
    expect(effectiveCommandConfinement(undefined, { commandConfinement: { version: 1, mode: "broker" } })).toMatchObject({ mode: "disabled", reason: "broker_confinement_record_invalid" });
    expect(effectiveCommandConfinement(undefined, null)).toEqual({ version: 1, mode: "legacy" });
  });
});
