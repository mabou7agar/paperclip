import { verifyWhatsAppSignature, whatsAppSignature, type WhatsAppSignatureFailure } from "../whatsapp/signature.js";

/**
 * Request signing shared with the customer database sidecar (its src/signature.js).
 * Same v1 scheme and five-minute replay window as the WhatsApp sidecar, under
 * its own header names and its own instance secret:
 *   "v1\n" + METHOD + "\n" + path-with-query + "\n" + timestamp + "\n" + body
 * signed with HMAC-SHA256, sent as "v1=" + hex.
 */
export const CUSTOMER_DB_SIGNATURE_HEADER = "x-osarh-db-sidecar-signature";
export const CUSTOMER_DB_TIMESTAMP_HEADER = "x-osarh-db-sidecar-timestamp";

export function customerDbSignedHeaders(input: {
  secret: string;
  method: string;
  path: string;
  body?: string | Uint8Array | null;
  now?: number;
}): Record<string, string> {
  const timestamp = String(Math.trunc(input.now ?? Date.now()));
  return {
    [CUSTOMER_DB_TIMESTAMP_HEADER]: timestamp,
    [CUSTOMER_DB_SIGNATURE_HEADER]: whatsAppSignature({ ...input, timestamp }),
  };
}

export function verifyCustomerDbSignature(input: {
  secret: string | null | undefined;
  method: string;
  path: string;
  timestamp: string | null | undefined;
  signature: string | null | undefined;
  body?: string | Uint8Array | null;
  now?: number;
}): { ok: true } | { ok: false; reason: WhatsAppSignatureFailure } {
  return verifyWhatsAppSignature(input);
}
