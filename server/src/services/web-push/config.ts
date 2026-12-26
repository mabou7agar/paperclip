import { logger } from "../../middleware/logger.js";

export type WebPushConfig = { publicKey: string; privateKey: string; subject: string };

const PUBLIC_KEY_BYTES = 65;
const PRIVATE_KEY_BYTES = 32;

function decodes(value: string, bytes: number) {
  return /^[A-Za-z0-9_-]+$/.test(value) && Buffer.from(value, "base64url").length === bytes;
}

function validSubject(value: string) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || (url.protocol === "mailto:" && url.pathname.includes("@"));
  } catch {
    return false;
  }
}

/** The configured push keys, or null when notifications are off for this server. */
export function readWebPushConfig(env: NodeJS.ProcessEnv = process.env): WebPushConfig | null {
  const publicKey = env.PAPERCLIP_WEB_PUSH_PUBLIC_KEY?.trim() ?? "";
  const privateKey = env.PAPERCLIP_WEB_PUSH_PRIVATE_KEY?.trim() ?? "";
  const subject = env.PAPERCLIP_WEB_PUSH_SUBJECT?.trim() ?? "";
  if (!decodes(publicKey, PUBLIC_KEY_BYTES) || !decodes(privateKey, PRIVATE_KEY_BYTES) || !validSubject(subject)) return null;
  return { publicKey, privateKey, subject };
}

/** Says at startup, without any value, that the settings are present but unusable. */
export function warnAboutUnusableWebPushConfig(env: NodeJS.ProcessEnv = process.env) {
  const names = ["PAPERCLIP_WEB_PUSH_PUBLIC_KEY", "PAPERCLIP_WEB_PUSH_PRIVATE_KEY", "PAPERCLIP_WEB_PUSH_SUBJECT"];
  if (names.some((name) => env[name]?.trim()) && !readWebPushConfig(env)) {
    logger.warn({ settings: names }, "Phone notifications are off: the web push settings are incomplete or invalid");
  }
}
