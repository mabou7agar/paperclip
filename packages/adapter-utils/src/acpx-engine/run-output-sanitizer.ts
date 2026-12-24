/**
 * Per-run credential sanitizer for everything the ACPX engine emits, returns or
 * stores (OSA-1099).
 *
 * One instance belongs to one run. It knows the exact credentials forwarded to
 * that run (registered by the engine at its trusted boundaries) and also
 * recognises credential *shapes* (`Bearer <token>`, `Authorization: <value>`,
 * secret-named `key=value` and `"key":"value"`) for values it was never told
 * about.
 *
 * Two surfaces:
 *  - snapshots (`sanitizeText`, `sanitizeValue`): stateless, whole value at once.
 *  - deltas (`createDeltaStream`): chunked text. Only a tail that could still
 *    become a credential is held back; ordinary text is released immediately.
 *    The concatenated output equals `sanitizeText` of the concatenated input.
 *
 * Limits (also listed in the patch notes): encodings other than raw, JSON-escaped
 * and URL-encoded forms (base64, hex, split across unrelated fields) are not
 * detected, and nothing here protects a child argv visible on the host.
 */

export const REDACTED = "***REDACTED***";

/** Hard bounds. Overflow fails closed (the uncertain content is suppressed). */
export const MAX_PENDING_CHARS = 8192;
export const MAX_DELTA_STREAMS = 64;
export const MAX_VALUE_DEPTH = 24;
const MAX_CREDENTIAL_CHARS = 1_048_576;
const MAX_FORMS = 1024;
const MAX_FORMS_HARD = 4096;

const NAME_SOURCE =
  "authorization|api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|token|secret|password|passwd";
const VALUE_CHARS = "[A-Za-z0-9._~+\\/=\\-]";
const BEARER_TRIGGERS = ["bearer"];
const NAME_TRIGGERS = [
  "authorization", "api_key", "api-key", "apikey", "access_token", "access-token", "accesstoken",
  "auth_token", "auth-token", "authtoken", "client_secret", "client-secret", "clientsecret",
  "private_key", "private-key", "privatekey", "token", "secret", "password", "passwd",
];
const ALL_TRIGGERS = [...BEARER_TRIGGERS, ...NAME_TRIGGERS];

// A bare `Bearer <value>` is a credential shape on its own. `Basic` is ordinary English
// ("a basic test"), so it only counts straight after an `Authorization` separator.
const BEARER_RE = new RegExp(`(?<![A-Za-z0-9])(Bearer)((?:\\s|%20)+)(${VALUE_CHARS}{8,})`, "gi");
const AUTH_PREFIX = `authorization(?:\\\\*["']?)\\s*[:=]\\s*\\\\*["']?`;
// After an explicit Authorization header the value is masked whatever its length or characters.
const AUTH_SCHEME_RE = new RegExp(`(?<![A-Za-z0-9])(${AUTH_PREFIX})(Bearer|Basic)((?:\\s|%20)+)(?!\\*\\*\\*REDACTED)([^\\s"',;\\\\]+)`, "gi");
const OPEN_AUTH_SCHEME_RE = new RegExp(`(?<![A-Za-z0-9])${AUTH_PREFIX}(?:Bearer|Basic)(?:(?:\\s|%20)+[^\\s"',;\\\\]*)?$`, "i");
const AUTH_SCHEME_TAIL_RE = new RegExp(`^(${AUTH_PREFIX})(Bearer|Basic)((?:\\s|%20)+)([^\\s"',;\\\\]*)$`, "i");
const KEYVAL_RE = new RegExp(
  `(?<![A-Za-z0-9])(${NAME_SOURCE})(\\\\*["']?\\s*[:=]\\s*\\\\*["']?)(?!\\*\\*\\*REDACTED)([^\\s"',;&\\\\]{8,})`,
  "gi",
);
const OPEN_BEARER_RE = new RegExp(`(?<![A-Za-z0-9])(?:Bearer)(?:(?:\\s|%20)+${VALUE_CHARS}*)?$`, "i");
const OPEN_KEYVAL_RE = new RegExp(
  `(?<![A-Za-z0-9])(?:${NAME_SOURCE})(?:\\\\*["']?\\s*(?:[:=]\\s*(?:\\\\*["']?[^\\s"',;&\\\\]*)?)?)?$`,
  "i",
);
const DELIMITER_RE = /[\s"',;\\]/;

function looksSecret(value: string): boolean {
  if (value.length >= 20) return true;
  return value.length >= 8 && /[^A-Za-z]/.test(value);
}

export function isCredentialEnvName(name: string): boolean {
  const tokens = name.toUpperCase().split(/[^A-Z0-9]+/).filter(Boolean);
  if (tokens.length === 0) return false;
  const has = (t: string) => tokens.includes(t);
  if (["TOKEN", "SECRET", "PASSWORD", "PASSWD", "CREDENTIAL", "CREDENTIALS", "AUTHORIZATION", "APIKEY"].some(has)) return true;
  for (let i = 0; i < tokens.length - 1; i += 1) {
    if (tokens[i + 1] === "KEY" && ["API", "PRIVATE", "ACCESS", "SECRET", "AUTH", "SIGNING", "ENCRYPTION"].includes(tokens[i]!)) return true;
    if (tokens[i] === "AUTH" && tokens[i + 1] === "JSON") return true;
  }
  return tokens[tokens.length - 1] === "KEY" && tokens.length > 1;
}

function formsOf(value: string): string[] {
  const escaped = JSON.stringify(value).slice(1, -1);
  const twice = JSON.stringify(escaped).slice(1, -1);
  let urlEncoded = value;
  try { urlEncoded = encodeURIComponent(value); } catch { /* lone surrogate: skip this form */ }
  return [value, escaped, twice, urlEncoded];
}

export interface DeltaStream {
  /** Returns text that is safe to release now. May be empty while a candidate is pending. */
  push(chunk: string): string;
  /**
   * Marks a segment boundary: the text held back right now was written in segment
   * `segmentId`. When it is released unchanged, `pieces` says which segment each part
   * belongs to, so a run summary keeps held words in the segment they came from.
   */
  markBoundary(segmentId: number): void;
  /** How many chars are held back right now. */
  readonly heldLength: number;
  /** Parts of the last push/flush result, in order. `segment` null means the current segment. */
  readonly pieces: ReadonlyArray<{ segment: number | null; text: string }>;
  /** Flushes the pending tail at an event boundary; the stream stays usable. */
  flush(): string;
  /** Flushes the pending tail once, failing closed on an interrupted secret. */
  finish(): string;
}

export interface RunOutputSanitizer {
  /** `essential` forms (the run key) are kept even past the normal form cap. */
  registerCredential(value: string | null | undefined, options?: { essential?: boolean }): void;
  /** Called when a registration could not be completed: every later text is fully masked. */
  markDegraded(): void;
  registerEnvironment(env: Record<string, string | undefined> | null | undefined): void;
  sanitizeText(text: string): string;
  sanitizeValue<T>(value: T): T;
  createDeltaStream(): DeltaStream;
  /** Drops every credential and open stream. Safe to call more than once. */
  release(): void;
  /** Test/diagnostic: number of registered match forms. */
  readonly formCount: number;
}

export function createRunOutputSanitizer(): RunOutputSanitizer {
  let forms: string[] = [];
  let streams = 0;
  let released = false;
  let degraded = false;

  const registerCredential = (value: string | null | undefined, options?: { essential?: boolean }) => {
    if (released || typeof value !== "string") return;
    const cap = options?.essential ? MAX_FORMS_HARD : MAX_FORMS;
    const candidates = [value];
    if (/[\r\n]/.test(value)) {
      for (const line of value.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed.length >= 8) candidates.push(trimmed);
      }
    }
    for (const candidate of candidates) {
      if (candidate.length === 0 || candidate.trim().length === 0 || candidate.length > MAX_CREDENTIAL_CHARS) continue;
      for (const form of formsOf(candidate)) {
        if (form.length === 0 || forms.includes(form)) continue;
        // Past the cap a credential cannot be matched: fail closed, never skip silently.
        if (forms.length >= cap) { degraded = true; continue; }
        forms.push(form);
      }
    }
    forms.sort((a, b) => b.length - a.length);
  };

  const sanitizeText = (text: string): string => {
    if (typeof text !== "string" || text.length === 0) return text;
    if (degraded) return REDACTED;
    let out = text;
    for (const form of forms) {
      if (out.includes(form)) out = out.split(form).join(REDACTED);
    }
    out = out.replace(AUTH_SCHEME_RE, (_whole, prefix: string, scheme: string, ws: string) => `${prefix}${scheme}${ws}${REDACTED}`);
    out = out.replace(BEARER_RE, (whole, scheme: string, ws: string, token: string) =>
      looksSecret(token) ? `${scheme}${ws}${REDACTED}` : whole);
    out = out.replace(KEYVAL_RE, (whole, name: string, sep: string, value: string) =>
      looksSecret(value) ? `${name}${sep}${REDACTED}` : whole);
    return out;
  };

  const sanitizeValue = <T,>(value: T, depth = 0): T => {
    if (typeof value === "string") return sanitizeText(value) as unknown as T;
    if (value === null || typeof value !== "object") return value;
    if (depth >= MAX_VALUE_DEPTH) return REDACTED as unknown as T;
    const withJson = value as { toJSON?: () => unknown };
    if (typeof withJson.toJSON === "function") {
      let json: unknown;
      try { json = withJson.toJSON(); } catch { return REDACTED as unknown as T; }
      return sanitizeValue(json, depth + 1) as T;
    }
    if (Array.isArray(value)) return value.map((item) => sanitizeValue(item, depth + 1)) as unknown as T;
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[sanitizeText(key)] = sanitizeValue(item, depth + 1);
    }
    return out as T;
  };

  /** Start index of the earliest tail of `buf` that could still become a credential, or buf.length. */
  const holdStart = (buf: string): number => {
    let start = buf.length;
    const consider = (index: number) => { if (index >= 0 && index < start) start = index; };
    const bearer = OPEN_BEARER_RE.exec(buf);
    if (bearer) consider(bearer.index);
    const keyval = OPEN_KEYVAL_RE.exec(buf);
    if (keyval) consider(keyval.index);
    const scheme = OPEN_AUTH_SCHEME_RE.exec(buf);
    if (scheme) consider(scheme.index);
    const lower = buf.toLowerCase();
    for (const trigger of ALL_TRIGGERS) {
      const max = Math.min(trigger.length - 1, buf.length);
      for (let k = max; k >= 1; k -= 1) {
        if (lower.endsWith(trigger.slice(0, k))) {
          const before = buf.length - k - 1;
          if (before < 0 || !/[A-Za-z0-9]/.test(buf[before]!)) consider(buf.length - k);
          break;
        }
      }
    }
    for (const form of forms) {
      const max = Math.min(form.length, buf.length);
      for (let k = max; k >= 1; k -= 1) {
        if (!buf.endsWith(form.slice(0, k))) continue;
        if (k < form.length || forms.some((other) => other.length > form.length && other.startsWith(form))) {
          consider(buf.length - k);
        }
        break;
      }
    }
    return start;
  };

  /** Fail-closed flush of a tail that never completed. */
  const flushTail = (pending: string): string => {
    if (pending.length === 0) return "";
    let out = pending;
    const authScheme = OPEN_AUTH_SCHEME_RE.exec(out);
    const bearer = OPEN_BEARER_RE.exec(out);
    if (authScheme) {
      const m = AUTH_SCHEME_TAIL_RE.exec(authScheme[0]);
      if (m && m[4]!.length > 0 && !m[4]!.startsWith("***REDACTED")) out = `${out.slice(0, authScheme.index)}${m[1]}${m[2]}${m[3]}${REDACTED}`;
    } else if (bearer) {
      const m = /^(Bearer)((?:\s|%20)+)(.*)$/is.exec(bearer[0]);
      const value = m?.[3] ?? "";
      out = value.length > 0 ? `${out.slice(0, bearer.index)}${m![1]}${m![2]}${REDACTED}` : out;
    } else {
      const keyval = OPEN_KEYVAL_RE.exec(out);
      if (keyval) {
        const m = new RegExp(`^(${NAME_SOURCE})(\\\\*["']?\\s*[:=]\\s*\\\\*["']?)([^\\s"',;&\\\\]+)$`, "i").exec(keyval[0]);
        if (m && !m[3]!.startsWith("***REDACTED")) out = `${out.slice(0, keyval.index)}${m[1]}${m[2]}${REDACTED}`;
      }
    }
    for (const form of forms) {
      const min = Math.min(4, form.length - 1);
      for (let k = Math.min(form.length - 1, out.length); k >= Math.max(min, 1); k -= 1) {
        if (out.endsWith(form.slice(0, k))) { out = `${out.slice(0, out.length - k)}${REDACTED}`; break; }
      }
    }
    return sanitizeText(out);
  };

  const createDeltaStream = (): DeltaStream => {
    let pending = "";
    let masking = false;
    let finished = false;
    let marks: Array<{ pos: number; segment: number }> = [];
    let pieces: Array<{ segment: number | null; text: string }> = [];
    streams += 1;
    const overCap = streams > MAX_DELTA_STREAMS;
    let capNoticeSent = false;
    /**
     * Splits a released result at the marked boundaries. A part is attributed to its
     * earlier segment only while the sanitized text still begins with the raw text;
     * once something was masked, the rest goes to the current segment.
     */
    const settlePieces = (source: string, out: string, consumed: number): void => {
      pieces = [];
      let prev = 0;
      let intact = true;
      for (const mark of marks) {
        // Text before a mark belongs to that mark's segment, even when only part of it is released now.
        const limit = Math.min(mark.pos, consumed);
        if (intact && out.startsWith(source.slice(0, limit))) {
          pieces.push({ segment: mark.segment, text: source.slice(prev, limit) });
          prev = limit;
        } else {
          intact = false;
        }
        if (mark.pos > consumed) break;
      }
      pieces.push({ segment: null, text: out.slice(prev) });
      marks = marks.filter((mark) => mark.pos > consumed).map((mark) => ({ ...mark, pos: mark.pos - consumed }));
    };
    return {
      get pieces() { return pieces; },
      get heldLength() { return pending.length; },
      markBoundary(segmentId: number): void {
        if (pending.length > 0) marks.push({ pos: pending.length, segment: segmentId });
      },
      push(chunk: string): string {
        pieces = [];
        if (finished || released) return "";
        if (overCap) {
          // Too many open streams: suppress rather than hold unbounded state.
          if (capNoticeSent) return "";
          capNoticeSent = true;
          return REDACTED;
        }
        let text = chunk;
        if (masking) {
          const at = text.search(DELIMITER_RE);
          if (at < 0) return "";
          masking = false;
          text = text.slice(at);
        }
        const buf = pending + text;
        const cut = holdStart(buf);
        const ready = buf.slice(0, cut);
        pending = buf.slice(cut);
        let out = sanitizeText(ready);
        settlePieces(ready, out, ready.length);
        if (pending.length > MAX_PENDING_CHARS) {
          out += REDACTED;
          pieces.push({ segment: null, text: REDACTED });
          pending = "";
          masking = true;
          marks = [];
        }
        return out;
      },
      flush(): string {
        pieces = [];
        if (finished || released || overCap || masking) return "";
        const tail = pending;
        pending = "";
        const out = flushTail(tail);
        settlePieces(tail, out, tail.length);
        return out;
      },
      finish(): string {
        if (finished) return "";
        finished = true;
        if (!overCap) streams -= 1;
        const tail = pending;
        pending = "";
        if (released) return "";
        if (masking) return "";
        const out = flushTail(tail);
        settlePieces(tail, out, tail.length);
        return out;
      },
    };
  };

  return {
    registerCredential,
    markDegraded() { degraded = true; },
    registerEnvironment(env) {
      if (!env) return;
      for (const [name, value] of Object.entries(env)) {
        if (isCredentialEnvName(name)) registerCredential(value, { essential: /(^|_)PAPERCLIP_API_KEY$/i.test(name) });
      }
    },
    sanitizeText,
    sanitizeValue: (value) => sanitizeValue(value),
    createDeltaStream,
    release() {
      released = true;
      forms = [];
      streams = 0;
    },
    get formCount() { return forms.length; },
  };
}
