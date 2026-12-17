import { createHash } from "node:crypto";

// Evidence sanitization for the staging approval gate (OSA-783 synthesis C-8).
// Order: field-allowlist projection, then scan, then hash the final bytes and
// bind a scan receipt to those hashes. v1 accepts structured JSON receipts
// only: no screenshots, HTML bodies, raw logs, free text or query strings.
// The claim is "allowlisted structure plus zero scanner findings", not "no PII".
export const SCANNER = "osarh-staging-evidence-scan";
export const SCANNER_VERSION = "1";

const SHA = /^[a-f\d]{40}$/;
// Synthetic aliases are opaque hex, so they cannot carry a name or message.
const ALIAS = /^syn-[a-f\d]{8,32}$/;
const CLASSES = ["unit", "http_browser", "negative"];
const count = (value) => Number.isSafeInteger(value) && value >= 0;
const string = (pattern) => (value) => typeof value === "string" && pattern.test(value);
const member = (values) => (value) => typeof value === "string" && values.includes(value);

// The only identifiers an artifact may carry: the suite ids and required case
// names from the reviewed policy. A grammar alone would still admit free text
// such as a person's name written as an identifier.
export function evidenceVocabulary(suites) {
  const entries = Object.values(suites ?? {});
  return {
    suiteIds: [...new Set(entries.map((suite) => suite?.suiteId))].filter((id) => typeof id === "string").sort(),
    caseNames: [...new Set(entries.flatMap((suite) => suite?.requiredCases ?? []))]
      .filter((name) => typeof name === "string").sort(),
  };
}

// One entry per evidence type. Each field has a value predicate; anything not
// listed is refused rather than silently dropped, so a producer cannot hide
// free text in an unexpected field.
function allowlist(vocabulary) {
  const suiteId = member(vocabulary?.suiteIds ?? []);
  const caseName = member(vocabulary?.caseNames ?? []);
  return {
    test_assertions: {
      type: (value) => value === "test_assertions",
      class: member(CLASSES),
      suiteId,
      headSha: string(SHA),
      alias: string(ALIAS),
      durationMs: count,
      assertions: (value) => Array.isArray(value) && value.length > 0 && value.length <= 500
        && value.every((item) => item && typeof item === "object" && !Array.isArray(item)
          && Object.keys(item).every((key) => ["name", "result", "status"].includes(key))
          && caseName(item.name) && member(["passed", "failed", "skipped"])(item.result)
          && (item.status === undefined || (Number.isSafeInteger(item.status) && item.status >= 100 && item.status <= 599))),
    },
    counts: {
      type: (value) => value === "counts",
      headSha: string(SHA),
      tests: count,
      failures: count,
      errors: count,
      skipped: count,
      durationMs: count,
    },
  };
}

export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    // Like JSON.stringify, an undefined property is omitted.
    return `{${Object.keys(value).filter((key) => value[key] !== undefined).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  if (typeof value === "number" && !Number.isFinite(value)) throw new Error("non-finite number");
  if (value === undefined || typeof value === "function" || typeof value === "bigint" || typeof value === "symbol") {
    throw new Error("unsupported value");
  }
  return JSON.stringify(value);
}

export function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

// Secret and PII shapes. Arabic-script runs are a name signal: v1 evidence
// has no free text, so any Arabic text in an artifact is a finding.
const RULES = [
  ["private_key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["bearer", /\bbearer\s+[a-z\d._~+/-]{8,}/i],
  ["github_token", /\b(?:gh[pousr]_[A-Za-z\d]{20,}|github_pat_[A-Za-z\d_]{20,})\b/],
  ["aws_key", /\bAKIA[0-9A-Z]{16}\b/],
  ["api_key", /\b(?:sk|pk|rk)-[A-Za-z\d_-]{16,}\b|\bxox[abposr]-[A-Za-z\d-]{10,}/],
  ["jwt", /\beyJ[A-Za-z\d_-]{8,}\.[A-Za-z\d_-]{8,}\.[A-Za-z\d_-]{8,}/],
  ["env_secret", /\b[A-Z\d_]*(?:KEY|SECRET|TOKEN|PASSWORD)\s*[=:]/],
  ["url_query", /\bhttps?:\/\/[^\s"]*\?/i],
  ["email", /[A-Za-z\d._%+-]+@[A-Za-z\d.-]+\.[A-Za-z]{2,}/],
  ["phone", /(?:\+|00)\d[\d ()-]{7,}\d|\b05\d{8}\b/],
  ["national_id", /\b[12]\d{9}\b/],
  ["arabic_text", /[؀-ۿݐ-ݿࢠ-ࣿﭐ-﷿ﹰ-﻿]{2,}/],
];

function luhnCard(text) {
  for (const match of text.matchAll(/\b(?:\d[ -]?){13,19}\b/g)) {
    const digits = match[0].replace(/\D/g, "");
    let sum = 0;
    for (let index = 0; index < digits.length; index += 1) {
      let digit = Number(digits[digits.length - 1 - index]);
      if (index % 2 === 1) digit = digit * 2 > 9 ? digit * 2 - 9 : digit * 2;
      sum += digit;
    }
    if (sum % 10 === 0) return true;
  }
  return false;
}

// The rules hash covers the scanner rules, the field allowlist and the policy
// vocabulary, so a change to any of them is a new input.
export function rulesHashFor(vocabulary) {
  return sha256(canonicalJson({
    scanner: SCANNER,
    version: SCANNER_VERSION,
    rules: RULES.map(([name, pattern]) => [name, pattern.source, pattern.flags]),
    luhn: true,
    alias: ALIAS.source,
    allowlist: Object.fromEntries(Object.entries(allowlist(vocabulary)).map(([type, fields]) => [type, Object.keys(fields).sort()])),
    vocabulary: { suiteIds: vocabulary?.suiteIds ?? [], caseNames: vocabulary?.caseNames ?? [] },
  }));
}

// Returns the projected artifact, or null when any field is outside the
// allowlist or fails its predicate.
export function projectArtifact(artifact, vocabulary) {
  const fields = allowlist(vocabulary)[artifact?.type];
  if (!fields || typeof artifact !== "object" || Array.isArray(artifact)) return null;
  const keys = Object.keys(artifact);
  if (keys.some((key) => !Object.hasOwn(fields, key))) return null;
  if (Object.keys(fields).some((key) => !keys.includes(key) || !fields[key](artifact[key]))) return null;
  return JSON.parse(JSON.stringify(artifact));
}

// Returns the names of the rules that matched. Whole 40-hex SHA values are
// masked first so their digit runs do not read as IDs or card numbers.
export function scanText(text) {
  const masked = text.replace(/"[a-f\d]{40}"/g, '"sha"');
  const findings = RULES.filter(([, pattern]) => pattern.test(masked)).map(([name]) => name);
  if (luhnCard(masked)) findings.push("card_number");
  return findings;
}

// Collect -> project -> scan -> hash -> bind. Rejected artifacts are never
// returned; only their reason codes are kept.
export function sanitizeEvidence(artifacts, vocabulary) {
  const accepted = [];
  const rejected = [];
  for (const artifact of Array.isArray(artifacts) ? artifacts : []) {
    let projected;
    let bytes;
    let findings;
    try {
      projected = projectArtifact(artifact, vocabulary);
      bytes = projected && canonicalJson(projected);
      findings = projected ? scanText(bytes) : null;
    } catch {
      rejected.push("scanner_error");
      continue;
    }
    if (!projected) rejected.push("field_not_allowlisted");
    else if (findings.length) rejected.push(...findings.map((name) => `finding:${name}`));
    else accepted.push({ artifact: projected, sha256: sha256(bytes) });
  }
  return {
    artifacts: accepted.map((entry) => entry.artifact),
    rejected,
    receipt: {
      scanner: SCANNER,
      version: SCANNER_VERSION,
      rulesHash: rulesHashFor(vocabulary),
      inputSha256: accepted.map((entry) => entry.sha256).sort(),
      findings: rejected.length,
    },
  };
}

// Re-runs the pipeline over the artifacts in a bundle and checks that the
// bundle's scan receipt is bound to exactly those sanitized bytes.
export function verifySanitization(artifacts, receipt, vocabulary) {
  if (!Array.isArray(artifacts) || artifacts.length === 0 || !receipt) return false;
  const rerun = sanitizeEvidence(artifacts, vocabulary);
  const declared = Array.isArray(receipt.inputSha256) ? [...receipt.inputSha256].sort() : null;
  return rerun.rejected.length === 0 && rerun.artifacts.length === artifacts.length
    && receipt.scanner === SCANNER && receipt.version === SCANNER_VERSION
    && receipt.rulesHash === rerun.receipt.rulesHash && receipt.findings === 0 && declared !== null
    && canonicalJson(declared) === canonicalJson(rerun.receipt.inputSha256);
}
