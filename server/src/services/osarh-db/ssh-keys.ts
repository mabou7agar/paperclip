import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes } from "node:crypto";

/**
 * SSH keys for the database tunnel. Paperclip generates an ed25519 pair, keeps
 * the private half as an encrypted company secret and shows only the public
 * half, which an admin adds to the jump user's authorized_keys.
 */

function sshString(value: Buffer | string): Buffer {
  const bytes = typeof value === "string" ? Buffer.from(value, "utf8") : value;
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
}

function uint32(value: number): Buffer {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(value >>> 0);
  return out;
}

/** SSH mpint for a positive big-endian integer. */
function mpint(bytes: Buffer): Buffer {
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0) start += 1;
  let value = bytes.subarray(start);
  if (value[0]! & 0x80) value = Buffer.concat([Buffer.from([0]), value]);
  return sshString(value);
}

function ed25519PublicBlob(publicKey: Buffer): Buffer {
  return Buffer.concat([sshString("ssh-ed25519"), sshString(publicKey)]);
}

/** OpenSSH SHA256 fingerprint of a public key blob. */
export function sshPublicKeyFingerprint(blob: Buffer): string {
  return `SHA256:${createHash("sha256").update(blob).digest("base64").replace(/=+$/, "")}`;
}

function wrap(base64: string, width = 70): string {
  const lines: string[] = [];
  for (let i = 0; i < base64.length; i += width) lines.push(base64.slice(i, i + width));
  return lines.join("\n");
}

/** Unencrypted openssh-key-v1 encoding of one ed25519 key. */
function opensshEd25519PrivateKey(seed: Buffer, publicKey: Buffer, comment: string): string {
  const check = randomBytes(4);
  const blob = ed25519PublicBlob(publicKey);
  let privateSection = Buffer.concat([
    check, check,
    sshString("ssh-ed25519"),
    sshString(publicKey),
    sshString(Buffer.concat([seed, publicKey])),
    sshString(comment),
  ]);
  const padding: number[] = [];
  for (let i = 1; (privateSection.length + padding.length) % 8 !== 0; i += 1) padding.push(i);
  privateSection = Buffer.concat([privateSection, Buffer.from(padding)]);
  const body = Buffer.concat([
    Buffer.from("openssh-key-v1\0", "binary"),
    sshString("none"),
    sshString("none"),
    sshString(""),
    uint32(1),
    sshString(blob),
    sshString(privateSection),
  ]);
  return `-----BEGIN OPENSSH PRIVATE KEY-----\n${wrap(body.toString("base64"))}\n-----END OPENSSH PRIVATE KEY-----\n`;
}

export interface GeneratedSshKey {
  privateKey: string;
  /** One authorized_keys line. */
  publicKey: string;
  fingerprint: string;
}

export function generateEd25519SshKey(comment = "paperclip-database-tunnel"): GeneratedSshKey {
  const { privateKey } = generateKeyPairSync("ed25519");
  const jwk = privateKey.export({ format: "jwk" }) as { d?: string; x?: string };
  if (!jwk.d || !jwk.x) throw new Error("ed25519 key generation failed");
  const seed = Buffer.from(jwk.d, "base64url");
  const publicKey = Buffer.from(jwk.x, "base64url");
  const blob = ed25519PublicBlob(publicKey);
  return {
    privateKey: opensshEd25519PrivateKey(seed, publicKey, comment),
    publicKey: `ssh-ed25519 ${blob.toString("base64")} ${comment}`,
    fingerprint: sshPublicKeyFingerprint(blob),
  };
}

function readSshString(buffer: Buffer, offset: number): { value: Buffer; next: number } {
  if (offset + 4 > buffer.length) throw new Error("truncated");
  const length = buffer.readUInt32BE(offset);
  const end = offset + 4 + length;
  if (end > buffer.length) throw new Error("truncated");
  return { value: buffer.subarray(offset + 4, end), next: end };
}

function authorizedKeyLine(blob: Buffer, comment: string): string {
  const type = readSshString(blob, 0).value.toString("utf8");
  return `${type} ${blob.toString("base64")} ${comment}`;
}

/**
 * Check a pasted private key and derive its public half. Accepts unencrypted
 * OpenSSH keys and PEM (PKCS#1/PKCS#8) RSA, ECDSA and ed25519 keys. Encrypted
 * keys are refused: the tunnel cannot prompt for a passphrase.
 */
export function inspectSshPrivateKey(input: string, comment = "paperclip-database-tunnel"): { publicKey: string | null; fingerprint: string | null } {
  const text = input.trim();
  if (text.length > 16_384 || !/^-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]+-----END [A-Z0-9 ]*PRIVATE KEY-----$/.test(text))
    throw new Error("Paste a private key in OpenSSH or PEM format");
  if (/ENCRYPTED/.test(text)) throw new Error("The private key is protected by a passphrase; paste an unencrypted key");
  if (text.startsWith("-----BEGIN OPENSSH PRIVATE KEY-----")) {
    const body = Buffer.from(text.replace(/-----[A-Z ]+-----/g, "").replace(/\s+/g, ""), "base64");
    const magic = "openssh-key-v1\0";
    if (body.subarray(0, magic.length).toString("binary") !== magic) throw new Error("The OpenSSH private key is not valid");
    let offset = magic.length;
    const cipher = readSshString(body, offset);
    if (cipher.value.toString() !== "none") throw new Error("The private key is protected by a passphrase; paste an unencrypted key");
    offset = readSshString(body, cipher.next).next; // kdf name
    offset = readSshString(body, offset).next; // kdf options
    if (body.readUInt32BE(offset) !== 1) throw new Error("The private key file must hold exactly one key");
    const blob = readSshString(body, offset + 4).value;
    return { publicKey: authorizedKeyLine(blob, comment), fingerprint: sshPublicKeyFingerprint(blob) };
  }
  let key;
  try {
    key = createPrivateKey(text);
  } catch {
    throw new Error("The private key is not valid");
  }
  const jwk = createPublicKey(key).export({ format: "jwk" }) as Record<string, string | undefined>;
  let blob: Buffer | null = null;
  if (jwk.kty === "OKP" && jwk.crv === "Ed25519" && jwk.x) blob = ed25519PublicBlob(Buffer.from(jwk.x, "base64url"));
  else if (jwk.kty === "RSA" && jwk.n && jwk.e)
    blob = Buffer.concat([sshString("ssh-rsa"), mpint(Buffer.from(jwk.e, "base64url")), mpint(Buffer.from(jwk.n, "base64url"))]);
  else if (jwk.kty === "EC" && jwk.x && jwk.y && jwk.crv) {
    const curve = ({ "P-256": "nistp256", "P-384": "nistp384", "P-521": "nistp521" } as Record<string, string>)[jwk.crv];
    if (curve) {
      const point = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]);
      blob = Buffer.concat([sshString(`ecdsa-sha2-${curve}`), sshString(curve), sshString(point)]);
    }
  }
  if (!blob) return { publicKey: null, fingerprint: null };
  return { publicKey: authorizedKeyLine(blob, comment), fingerprint: sshPublicKeyFingerprint(blob) };
}

/** OpenSSH-style host key fingerprint ("SHA256:" + 43 base64 characters). */
export const SSH_HOST_KEY_FINGERPRINT = /^SHA256:[A-Za-z0-9+/]{43}$/;
