import { createHash, createPrivateKey, createPublicKey, randomBytes, sign, verify, type KeyObject } from "node:crypto";
import { canonicalNativeJson } from "../canonical.js";

/**
 * Authenticated bidirectional messages between the control plane and the host
 * broker (CTO U-D1: D1(a′) spool with leases, no host control socket).
 * Every message is signed (Ed25519, U-D2) and bound to direction, issuer,
 * audience, company, run, grant, body digest and a per-direction sequence.
 * Receivers correlate by these verified fields, never by file name.
 */
export const CONTROL_ISSUER = "paperclip-control";
export const BROKER_ISSUER_PREFIX = "paperclip-broker:";

export type Direction = "control_to_broker" | "broker_to_control";
const TYPES: Record<Direction, ReadonlySet<string>> = {
  control_to_broker: new Set(["grant", "start_token", "lease", "cancel"]),
  broker_to_control: new Set(["rejected", "start_request", "started", "result"]),
};

export type Grant = {
  grantId: string;
  version: 1;
  companyId: string;
  issueId: string;
  agentId: string;
  runId: string;
  callKeyDigest: string;
  workspaceKey: string;
  workspaceGeneration: number;
  vectorId: string;
  vectorDigest: string;
  policyDigest: string;
  manifestRootDigest: string;
  imageId: string;
  effectiveTimeoutMs: number;
  notBefore: number;
  expiresAt: number;
};

export type Envelope = {
  v: 1;
  type: string;
  direction: Direction;
  issuer: string;
  audience: string;
  companyId: string;
  runId: string;
  grantId: string;
  seq: number;
  keyGeneration: number;
  issuedAt: number;
  digest: string;
  body: Record<string, unknown>;
};
export type SignedMessage = { envelope: Envelope; signature: string };

export class BrokerProtocolError extends Error {
  constructor(readonly code: string) { super(code); this.name = "BrokerProtocolError"; }
}
const fail = (code: string): never => { throw new BrokerProtocolError(code); };

export const newGrantId = () => randomBytes(16).toString("hex");
export const GRANT_ID = /^[a-f0-9]{32}$/;
const bodyDigest = (body: unknown) => createHash("sha256").update(canonicalNativeJson(body)).digest("hex");
const signedBytes = (envelope: Envelope) => Buffer.from(canonicalNativeJson({ schema: "paperclip.broker-message.v1", envelope }), "utf8");

/**
 * Keys pinned by generation. The control domain holds only its own private
 * key; the broker holds only control public keys (and the reverse for the
 * broker's own direction). A revoked or unknown generation is rejected.
 */
export type KeyRing = {
  signer?: { generation: number; privateKey: KeyObject };
  verifiers: ReadonlyMap<number, KeyObject>;
  revoked: ReadonlySet<number>;
};
export function keyRing(input: { signer?: { generation: number; privateKeyPem: string }; verifiers: Array<{ generation: number; publicKeyPem: string }>; revoked?: number[] }): KeyRing {
  const signer = input.signer ? { generation: input.signer.generation, privateKey: createPrivateKey(input.signer.privateKeyPem) } : undefined;
  if (signer && signer.privateKey.asymmetricKeyType !== "ed25519") fail("broker_key_type_invalid");
  const verifiers = new Map<number, KeyObject>();
  for (const entry of input.verifiers) {
    const key = createPublicKey(entry.publicKeyPem);
    if (key.asymmetricKeyType !== "ed25519" || !Number.isInteger(entry.generation) || entry.generation < 1) fail("broker_key_type_invalid");
    verifiers.set(entry.generation, key);
  }
  return { signer, verifiers, revoked: new Set(input.revoked ?? []) };
}

export function signMessage(ring: KeyRing, input: Omit<Envelope, "v" | "keyGeneration" | "digest">): SignedMessage {
  if (!ring.signer) return fail("broker_signer_unavailable");
  if (ring.revoked.has(ring.signer.generation)) fail("broker_signer_revoked");
  if (!TYPES[input.direction]?.has(input.type)) fail("broker_message_type_invalid");
  const envelope: Envelope = { v: 1, ...input, keyGeneration: ring.signer.generation, digest: bodyDigest(input.body) };
  return { envelope, signature: sign(null, signedBytes(envelope), ring.signer.privateKey).toString("base64") };
}

export type VerifyExpectation = { direction: Direction; issuer: string; audience: string; now: number; maxSkewMs?: number };

/** Authenticates one message. Sequence monotonicity is the receiver's state (see SequenceGuard). */
export function verifyMessage(ring: KeyRing, raw: unknown, expect: VerifyExpectation): Envelope {
  if (!raw || typeof raw !== "object") return fail("broker_message_shape_invalid");
  const { envelope, signature } = raw as SignedMessage;
  if (!envelope || typeof envelope !== "object" || typeof signature !== "string" || signature.length > 200) fail("broker_message_shape_invalid");
  const keys = ["v", "type", "direction", "issuer", "audience", "companyId", "runId", "grantId", "seq", "keyGeneration", "issuedAt", "digest", "body"];
  if (Object.keys(envelope).sort().join() !== [...keys].sort().join() || envelope.v !== 1) fail("broker_message_shape_invalid");
  if (envelope.direction !== expect.direction || !TYPES[expect.direction].has(envelope.type)) fail("broker_message_direction_invalid");
  if (envelope.issuer !== expect.issuer) fail("broker_message_issuer_invalid");
  if (envelope.audience !== expect.audience) fail("broker_message_audience_invalid");
  if (ring.revoked.has(envelope.keyGeneration)) fail("broker_key_generation_revoked");
  const key = ring.verifiers.get(envelope.keyGeneration);
  if (!key) return fail("broker_key_generation_unknown");
  if (!verify(null, signedBytes(envelope), key, Buffer.from(signature, "base64"))) fail("broker_message_signature_invalid");
  if (envelope.digest !== bodyDigest(envelope.body) || !envelope.body || typeof envelope.body !== "object") fail("broker_message_digest_invalid");
  if (!GRANT_ID.test(envelope.grantId) || envelope.body.grantId !== envelope.grantId) fail("broker_message_grant_invalid");
  if (!Number.isSafeInteger(envelope.seq) || envelope.seq < 1) fail("broker_message_sequence_invalid");
  if (!Number.isFinite(envelope.issuedAt) || envelope.issuedAt > expect.now + (expect.maxSkewMs ?? 2_000)) fail("broker_message_issued_in_future");
  return envelope;
}

/** Accepts each (grant, direction) sequence number once and only in increasing order. */
export class SequenceGuard {
  #last = new Map<string, number>();
  constructor(initial?: Iterable<[string, number]>) { for (const [key, value] of initial ?? []) this.#last.set(key, value); }
  accept(envelope: Envelope) {
    const key = `${envelope.grantId}:${envelope.direction}`;
    if (envelope.seq <= (this.#last.get(key) ?? 0)) fail("broker_message_sequence_replayed");
    this.#last.set(key, envelope.seq);
  }
  last(grantId: string, direction: Direction) { return this.#last.get(`${grantId}:${direction}`) ?? 0; }
}

export function parseGrant(envelope: Envelope): Grant {
  if (envelope.type !== "grant") fail("broker_grant_type_invalid");
  const body = envelope.body as Record<string, unknown>;
  const keys = ["grantId", "version", "companyId", "issueId", "agentId", "runId", "callKeyDigest", "workspaceKey", "workspaceGeneration", "vectorId",
    "vectorDigest", "policyDigest", "manifestRootDigest", "imageId", "effectiveTimeoutMs", "notBefore", "expiresAt"];
  if (Object.keys(body).sort().join() !== [...keys].sort().join() || body.version !== 1) fail("broker_grant_shape_invalid");
  if (body.companyId !== envelope.companyId || body.runId !== envelope.runId) fail("broker_grant_binding_mismatch");
  for (const key of ["callKeyDigest", "workspaceKey", "vectorDigest", "policyDigest", "manifestRootDigest"]) {
    if (typeof body[key] !== "string" || !/^[a-f0-9]{64}$/.test(body[key] as string)) fail("broker_grant_digest_invalid");
  }
  for (const key of ["workspaceGeneration", "effectiveTimeoutMs", "notBefore", "expiresAt"]) if (!Number.isSafeInteger(body[key])) fail("broker_grant_shape_invalid");
  return body as unknown as Grant;
}
