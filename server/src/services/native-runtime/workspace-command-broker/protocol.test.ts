import { mkdir, mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { keyPair } from "../__fixtures__/workspace-command-broker.js";
import { SpoolChannel } from "./channel.js";
import { boundOutput, OutputCapture } from "./output.js";
import { CONTROL_ISSUER, keyRing, newGrantId, SequenceGuard, signMessage, verifyMessage } from "./protocol.js";
import { compareContinuity, continuityRecord, CONTINUITY_REFUSAL_CODE } from "./continuity.js";

const control = keyPair(), broker = keyPair(), stranger = keyPair();
const signer = keyRing({ signer: { generation: 2, privateKeyPem: control.privateKeyPem }, verifiers: [] });
const verifier = (revoked: number[] = []) => keyRing({ verifiers: [{ generation: 2, publicKeyPem: control.publicKeyPem }], revoked });
const grantId = newGrantId();
const message = (overrides: Record<string, unknown> = {}) => signMessage(signer, { type: "cancel", direction: "control_to_broker", issuer: CONTROL_ISSUER,
  audience: "paperclip-broker:host-1", companyId: "company-a", runId: "run-a", grantId, seq: 1, issuedAt: 1000, body: { grantId, reason: "x" }, ...overrides });
const expect_ = { direction: "control_to_broker" as const, issuer: CONTROL_ISSUER, audience: "paperclip-broker:host-1", now: 1000 };

describe("broker message authentication (X03, U-D2)", () => {
  it("accepts an authentic message and rejects tampering, wrong direction, audience, issuer and keys", () => {
    expect(verifyMessage(verifier(), message(), expect_)).toMatchObject({ type: "cancel", keyGeneration: 2 });
    const tampered = message(); (tampered.envelope.body as Record<string, unknown>).reason = "changed";
    expect(() => verifyMessage(verifier(), tampered, expect_)).toThrow("broker_message_signature_invalid");
    const swapped = message(); swapped.envelope.companyId = "company-b";
    expect(() => verifyMessage(verifier(), swapped, expect_)).toThrow("broker_message_signature_invalid");
    expect(() => verifyMessage(verifier(), message(), { ...expect_, direction: "broker_to_control" })).toThrow("broker_message_direction_invalid");
    expect(() => verifyMessage(verifier(), message(), { ...expect_, audience: "paperclip-broker:host-2" })).toThrow("broker_message_audience_invalid");
    expect(() => verifyMessage(verifier(), message({ issuer: "paperclip-broker:host-1" }), expect_)).toThrow("broker_message_issuer_invalid");
    expect(() => verifyMessage(verifier([2]), message(), expect_)).toThrow("broker_key_generation_revoked");
    expect(() => verifyMessage(keyRing({ verifiers: [{ generation: 3, publicKeyPem: control.publicKeyPem }] }), message(), expect_)).toThrow("broker_key_generation_unknown");
    expect(() => verifyMessage(keyRing({ verifiers: [{ generation: 2, publicKeyPem: stranger.publicKeyPem }] }), message(), expect_)).toThrow("broker_message_signature_invalid");
    expect(() => signMessage(signer, { ...message().envelope, type: "result" } as never)).toThrow("broker_message_type_invalid");
    expect(() => verifyMessage(verifier(), message({ body: { grantId: newGrantId() } }), expect_)).toThrow("broker_message_grant_invalid");
  });

  it("accepts each sequence number once and in order", () => {
    const guard = new SequenceGuard();
    const first = verifyMessage(verifier(), message({ seq: 1 }), expect_);
    guard.accept(first);
    expect(() => guard.accept(first)).toThrow("broker_message_sequence_replayed");
    guard.accept(verifyMessage(verifier(), message({ seq: 3 }), expect_));
    expect(() => guard.accept(verifyMessage(verifier(), message({ seq: 2 }), expect_))).toThrow("broker_message_sequence_replayed");
  });

  it("publishes whole spool messages and ignores names, partial files and junk", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "broker-spool-"));
    await mkdir(path.join(root, "to-broker")); await mkdir(path.join(root, "to-control"));
    const controlSide = SpoolChannel.control(root), brokerSide = SpoolChannel.broker(root);
    await controlSide.send(message());
    await writeFile(path.join(root, "to-broker", `.${"0".repeat(32)}.tmp`), "{partial");
    await writeFile(path.join(root, "to-broker", `${"1".repeat(32)}.msg`), "not json");
    const received = await brokerSide.receive();
    expect(received).toHaveLength(1);
    expect(verifyMessage(verifier(), received[0], expect_).grantId).toBe(grantId);
    expect(await brokerSide.receive()).toEqual([]);
    expect((await readdir(path.join(root, "to-broker"))).filter(name => name.endsWith(".msg"))).toEqual([]);
  });
});

describe("per-grant reply boxes (X03 round 1)", () => {
  it("never lets one grant's reader consume another grant's replies", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "broker-spool-"));
    await mkdir(path.join(root, "to-broker")); await mkdir(path.join(root, "to-control"));
    const brokerSide = SpoolChannel.broker(root), controlSide = SpoolChannel.control(root);
    const brokerSigner = keyRing({ signer: { generation: 1, privateKeyPem: broker.privateKeyPem }, verifiers: [] });
    const reply = (id: string, seq: number) => signMessage(brokerSigner, { type: "result", direction: "broker_to_control", issuer: "paperclip-broker:host-1",
      audience: CONTROL_ISSUER, companyId: "c", runId: "r", grantId: id, seq, issuedAt: 1000, body: { grantId: id } });
    const a = newGrantId(), b = newGrantId();
    await brokerSide.send(reply(a, 1)); await brokerSide.send(reply(b, 1)); await brokerSide.send(reply(a, 2));
    const forA = await controlSide.receive(a);
    expect(forA.map(message => (message as { envelope: { grantId: string } }).envelope.grantId)).toEqual([a, a]);
    expect((await controlSide.receive(b)).map(message => (message as { envelope: { grantId: string } }).envelope.grantId)).toEqual([b]);
    await expect(controlSide.receive()).rejects.toThrow("broker_spool_grant_required");
    await expect(controlSide.receive("../to-broker")).rejects.toThrow("broker_spool_grant_invalid");
    await controlSide.release(a);
    expect(await readdir(path.join(root, "to-control"))).toEqual([b]);
  });
});

describe("output bounds (X05, proposal test 15)", () => {
  it("bounds combined streams at capture and again after encoding", () => {
    const capture = new OutputCapture(24000);
    capture.push(Buffer.alloc(20000, 0x61)); capture.push(Buffer.alloc(20000, 0x62));
    expect(capture.heldBytes).toBe(24000);
    const bounded = capture.finish();
    expect(bounded).toMatchObject({ truncated: true, byteLength: 24000 });
    // Invalid bytes decode to three-byte replacement characters; the encoded result stays bounded.
    const invalid = boundOutput(Buffer.alloc(24000, 0xff));
    expect(invalid.byteLength).toBeLessThanOrEqual(24000);
    expect(invalid.truncated).toBe(true);
    const multibyte = boundOutput(Buffer.from("🌍".repeat(7000)));
    expect(Buffer.byteLength(multibyte.output)).toBeLessThanOrEqual(24000);
    expect(multibyte.output).not.toMatch(/�$/u);
    expect(boundOutput(Buffer.from("a\u0000b\u001b[31mc\n\td")).output).toBe("ab[31mc\n\td");
  });
});

describe("continuity record (X08, proposal test 17)", () => {
  const input = { companyId: "c1", issueId: "i1", agentId: "a1", provider: "openai_dot", model: "m1", connectionId: "conn-1",
    credentialVersionRef: "grant-7:rev-3", taskSessionRef: "task-session-9", restrictions: ["shell:denied"], resumeAcknowledged: true };
  it("compares opaque references only and refuses an incompatible identity by a permanent name", () => {
    const before = continuityRecord(input);
    expect(JSON.stringify(before)).not.toContain("task-session-9");
    expect(compareContinuity(before, continuityRecord(input))).toEqual({ same: true });
    expect(compareContinuity(before, continuityRecord({ ...input, taskSessionRef: "task-session-10" }))).toMatchObject({ same: false, code: CONTINUITY_REFUSAL_CODE, differences: ["sessionCorrelation"] });
    expect(compareContinuity(before, continuityRecord({ ...input, restrictions: [] }))).toMatchObject({ differences: ["restrictionsDigest"] });
    expect(compareContinuity(before, continuityRecord({ ...input, resumeAcknowledged: false }))).toMatchObject({ differences: ["resumeAcknowledged"] });
    expect(() => continuityRecord({ ...input, taskSessionRef: "/home/agent/.codex/auth.json" })).toThrow("broker_continuity_reference_invalid");
  });
});
