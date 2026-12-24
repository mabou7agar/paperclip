import { describe, expect, it } from "vitest";
import { createRunOutputSanitizer, isCredentialEnvName, MAX_PENDING_CHARS, REDACTED } from "./run-output-sanitizer.js";

// Synthetic values only.
const KEY = "pcp_SYNTH_abc123XYZ789";

function sanitizer(known: string[] = [KEY]) {
  const s = createRunOutputSanitizer();
  for (const k of known) s.registerCredential(k);
  return s;
}

function streamed(known: string[], chunks: string[]) {
  const s = sanitizer(known);
  const d = s.createDeltaStream();
  let out = "";
  for (const c of chunks) out += d.push(c);
  return out + d.finish();
}

describe("run output sanitizer", () => {
  const samples = [
    `Authorization: Bearer ${KEY} done`,
    "x Bearer unknownTOKEN_9981abcd, y",
    '{"token":"zzzzzzzz1234"} ok',
    `{\\"authorization\\":\\"Bearer ${KEY}\\"} nested`,
    `مرحبا بالعالم ${KEY}!`,
    `PAPERCLIP_API_KEY=${KEY}\n`,
    `u=${encodeURIComponent(`${KEY}/a b`)}&v=1`,
  ];

  it("gives the same result at every 3-way split as for the whole text", () => {
    for (const text of samples) {
      const want = sanitizer().sanitizeText(text);
      expect(want).not.toContain("abc123XYZ789");
      expect(want).not.toContain("9981abcd");
      for (let i = 0; i <= text.length; i += 1) {
        for (let j = i; j <= text.length; j += 1) {
          const got = streamed([KEY], [text.slice(0, i), text.slice(i, j), text.slice(j)]);
          if (got !== want) throw new Error(`split ${i}/${j} of ${JSON.stringify(text)} gave ${JSON.stringify(got)}`);
        }
      }
    }
  });

  it("passes ordinary and Arabic text unchanged and releases it without delay", () => {
    const s = sanitizer();
    const d = s.createDeltaStream();
    for (const text of ["hello world. ", "هذا نص عادي ", "Bearer authentication is described below. ", "a tokens list "]) {
      expect(d.push(text)).toBe(text);
    }
    expect(d.finish()).toBe("");
  });

  it("holds only a possible credential tail", () => {
    const d = sanitizer().createDeltaStream();
    expect(d.push("go Bearer ")).toBe("go ");
    expect(d.push("pcp_SYNTH_abc")).toBe("");
    expect(d.push("123XYZ789 end")).toBe(`Bearer ${REDACTED} end`);
  });

  it("matches a very short explicit credential without stalling the stream", () => {
    const s = sanitizer(["ab1"]);
    const d = s.createDeltaStream();
    expect(d.push("text ab1 more")).toBe(`text ${REDACTED} more`);
    expect(d.push("a")).toBe("");
    expect(d.push("b1!")).toBe(`${REDACTED}!`);
    expect(d.finish()).toBe("");
  });

  it("fails closed on an unterminated or interrupted secret", () => {
    expect(streamed([KEY], ["see Bearer shortv"])).toBe(`see Bearer ${REDACTED}`);
    expect(streamed([KEY], ["partial pcp_SYNTH_abc1"])).toBe(`partial ${REDACTED}`);
  });

  it("bounds pending state and keeps masking until a delimiter", () => {
    const d = sanitizer().createDeltaStream();
    const out = d.push(`Bearer ${"A".repeat(MAX_PENDING_CHARS + 10)}`);
    expect(out).toContain(REDACTED);
    expect(d.push("B".repeat(100))).toBe("");
    expect(d.push(" visible")).toBe(" visible");
  });

  it("sanitizes values, keys and nested JSON, and bounds depth", () => {
    const s = sanitizer();
    const out = s.sanitizeValue({ [`k_${KEY}`]: [{ a: `Bearer ${KEY}` }], n: 1, ok: "plain" });
    expect(JSON.stringify(out)).not.toContain("abc123XYZ789");
    expect(out).toMatchObject({ n: 1, ok: "plain" });
    let deep: unknown = "x";
    for (let i = 0; i < 40; i += 1) deep = { d: deep };
    expect(JSON.stringify(s.sanitizeValue(deep))).toContain(REDACTED);
  });

  it("keeps state per run and drops it on release", () => {
    const a = sanitizer();
    const b = sanitizer(["other_run_secret_1"]);
    expect(a.sanitizeText("other_run_secret_1")).toBe("other_run_secret_1");
    expect(b.sanitizeText(KEY)).toBe(KEY);
    a.release();
    expect(a.formCount).toBe(0);
    expect(a.sanitizeText(KEY)).toBe(KEY);
  });

  it("fails closed past the form limit and for a failed registration", () => {
    const s = createRunOutputSanitizer();
    s.registerCredential(KEY, { essential: true });
    for (let i = 0; i < 1100; i += 1) s.registerCredential(`synthetic-credential-value-${i}`);
    expect(s.sanitizeText("ordinary")).toBe(REDACTED);
    const t = createRunOutputSanitizer();
    t.markDegraded();
    expect(t.sanitizeText("x")).toBe(REDACTED);
  });

  it("flushes a held tail at an event boundary and stays usable", () => {
    const d = sanitizer().createDeltaStream();
    expect(d.push("go Bearer ")).toBe("go ");
    expect(d.flush()).toBe("Bearer ");
    expect(d.push("next")).toBe("next");
  });

  it("reports held text released unchanged as belonging to the segment it was written in", () => {
    const d = sanitizer().createDeltaStream();
    expect(d.push("I will reset the password")).toBe("I will reset the ");
    expect(d.heldLength).toBe(8);
    d.markBoundary(3);
    expect(d.push("All done.")).toBe("passwordAll done.");
    expect(d.pieces).toEqual([{ segment: 3, text: "password" }, { segment: null, text: "All done." }]);
    // Two boundaries over the same held word: the word stays with the first segment.
    const e = sanitizer().createDeltaStream();
    expect(e.push("I checked the token")).toBe("I checked the ");
    e.markBoundary(0);
    e.markBoundary(1);
    expect(e.flush()).toBe("token");
    expect(e.pieces[0]).toEqual({ segment: 0, text: "token" });
    // A release that is only partly before the boundary is split at it.
    const g = sanitizer().createDeltaStream();
    expect(g.push("x Bearer secret")).toBe("x ");
    g.markBoundary(5);
    expect(g.push(" ")).toBe("Bearer ");
    expect(g.pieces[0]).toEqual({ segment: 5, text: "Bearer " });
    // A masked release is not attributed to the earlier segment.
    const f = sanitizer().createDeltaStream();
    expect(f.push("see pcp_SYNTH_")).toBe("see ");
    f.markBoundary(2);
    expect(f.push("abc123XYZ789 x")).toBe(`${REDACTED} x`);
    expect(f.pieces.every((piece) => piece.segment === null)).toBe(true);
  });

  it("treats Basic as a credential scheme only after an Authorization header", () => {
    const s = sanitizer();
    expect(s.sanitizeText("I added basic end-to-end tests")).toBe("I added basic end-to-end tests");
    expect(s.sanitizeText("This is only a basic test.")).toBe("This is only a basic test.");
    expect(s.sanitizeText("Authorization: Basic dXNlcjpwYXNz more")).toBe(`Authorization: Basic ${REDACTED} more`);
    expect(s.sanitizeText('{"authorization":"Basic dXNl"}')).toBe(`{"authorization":"Basic ${REDACTED}"}`);
    // Any value after an explicit Authorization scheme is masked, even letters only and short.
    expect(s.sanitizeText("Authorization: Bearer abc more")).toBe(`Authorization: Bearer ${REDACTED} more`);
    for (const text of ["This is only a basic test.", "Authorization: Basic dXNlcjpwYXNz more", "Authorization: Bearer abc", '{"authorization":"Bearer abc"} x']) {
      const want = s.sanitizeText(text);
      for (let i = 0; i <= text.length; i += 1) {
        for (let j = i; j <= text.length; j += 1) {
          expect(streamed([KEY], [text.slice(0, i), text.slice(i, j), text.slice(j)]), `${text} @${i}/${j}`).toBe(want);
        }
      }
    }
  });

  it("recognises credential-named environment keys only", () => {
    for (const name of ["PAPERCLIP_API_KEY", "GITHUB_BROKER_TOKEN", "DB_PASSWORD", "PAPERCLIP_AGENT_PRIVATE_KEY", "X_AUTH_JSON"]) {
      expect(isCredentialEnvName(name), name).toBe(true);
    }
    for (const name of ["PAPERCLIP_AGENT_KEY_ID", "PAPERCLIP_GITHUB_AUTH_MODE", "PATH", "HOME", "PAPERCLIP_API_URL"]) {
      expect(isCredentialEnvName(name), name).toBe(false);
    }
  });
});
