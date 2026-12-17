import { isPath } from "./policy.mjs";

// v1 change classifier for the staging approval gate (OSA-783 synthesis C-6).
// Only two categories are eligible. Everything else is refused.
export const ELIGIBLE_CATEGORIES = ["docs", "i18n_literal"];

// Application paths live under source/. High-risk rules match the path with
// that prefix removed, so `source/database/x` and `database/x` are both caught.
const HIGH_RISK = [
  ["deployment_ci", /^(?:\.github\/|devops\/|compose\/|k8s\/|helm\/|infra\/|scripts\/deployment\/|deploy[^/]*\.sh$)|(?:^|\/)(?:docker[^/]*|dockerfile[^/]*|\.dockerignore|makefile|procfile)$/i],
  ["credentials_env", /(?:^|\/)\.env(?:\.|$)|(?:^|\/)config\/|(?:^|[^a-z\d])(?:secrets?|credentials?|keys?|certs?|\.pem|\.key)(?:[^a-z\d]|$)/i],
  ["dependencies", /(?:^|\/)(?:composer\.(?:json|lock)|package(?:-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|pubspec\.(?:yaml|lock)|go\.(?:mod|sum)|requirements[^/]*\.txt|gemfile(?:\.lock)?)$/i],
  ["db_migration", /(?:^|\/)database\/|(?:^|[^a-z\d])(?:migrat\w*|seeders?|schemas?|ddl)(?:[^a-z\d]|$)/i],
  ["auth_permissions", /(?:^|[^a-z\d])(?:auth\w*|oauth\d*|login|logout|sessions?|jwt|sso|saml|mfa|otp|passwords?|tokens?|security|permissions?|polic(?:y|ies)|gates?|middleware|roles?|guards?)(?:[^a-z\d]|$)/i],
  ["billing_payments", /(?:^|[^a-z\d])(?:billing|payments?|checkout|gateways?|invoices?|subscriptions?|wallets?|charges?|refunds?|urway|tamara|orders?|carts?|packages?)(?:[^a-z\d]|$)/i],
  ["tenant_isolation_data", /(?:^|[^a-z\d])(?:tenants?|tenancy|scopes?|exports?|deletions?|gdpr|personal[-_]?data)(?:[^a-z\d]|$)/i],
];

const DOCUMENT = /\.(?:md|rst|txt)$/i;
const RUNTIME_DIRS = /^source\/(?:app|bootstrap|config|database|lang|modules|public|resources|routes|storage|vendor|node_modules)\//i;
const LANG_JSON = /^source\/lang\/(?:[a-z\d_.-]+\/)*[a-z\d_.-]+\.json$/i;
const LANG_PHP = /^source\/lang\/(?:[a-z\d_.-]+\/)*[a-z\d_.-]+\.php$/i;
const ACTIVE = /\.(?:m?js|cjs|ts|tsx|jsx|vue|svelte|php|phtml|html?|svg|css|scss|less|sh|py|rb|ya?ml|xml|twig)$/i;
const CHANGE_STATUSES = new Set(["added", "modified", "renamed"]);

function splitWords(path) {
  return path.replace(/([A-Z])([A-Z][a-z])/g, "$1 $2").replace(/([a-z\d])([A-Z])/g, "$1 $2");
}

export function normalizePath(path) {
  return path.replace(/^source\//i, "");
}

function highRiskCategories(path) {
  const normalized = splitWords(normalizePath(path));
  return HIGH_RISK.filter(([, pattern]) => pattern.test(normalized)).map(([category]) => category);
}

// A literal translation file is exactly `<?php return [ 'key' => 'literal', ... ];`
// with nested arrays allowed. Calls, constants, variables, interpolation,
// concatenation and closing tags are refused.
export function isLiteralPhpArray(source) {
  if (typeof source !== "string") return false;
  let i = 0;
  const fail = () => { throw new Error("not literal"); };
  const skip = () => {
    for (;;) {
      const rest = source.slice(i);
      const space = /^\s+/.exec(rest);
      if (space) { i += space[0].length; continue; }
      if (rest.startsWith("//") || rest.startsWith("#")) {
        if (rest.startsWith("#[")) fail();
        const end = rest.indexOf("\n");
        const comment = end === -1 ? rest : rest.slice(0, end);
        if (comment.includes("?>")) fail();
        i += comment.length;
        continue;
      }
      if (rest.startsWith("/*")) {
        const end = rest.indexOf("*/", 2);
        if (end === -1) fail();
        i += end + 2;
        continue;
      }
      return;
    }
  };
  const literal = () => {
    skip();
    const rest = source.slice(i);
    const single = /^'(?:[^'\\]|\\.)*'/s.exec(rest);
    if (single) { i += single[0].length; return; }
    const double = /^"(?:[^"\\$]|\\[^$])*"/s.exec(rest);
    if (double) { i += double[0].length; return; }
    const number = /^-?\d+(?![\w.])/.exec(rest);
    if (number) { i += number[0].length; return; }
    fail();
  };
  const array = () => {
    skip();
    if (source[i] !== "[") fail();
    i += 1;
    for (;;) {
      skip();
      if (source[i] === "]") { i += 1; return; }
      literal();
      skip();
      if (!source.startsWith("=>", i)) fail();
      i += 2;
      skip();
      if (source[i] === "[") array();
      else literal();
      skip();
      if (source[i] === ",") { i += 1; continue; }
      skip();
      if (source[i] !== "]") fail();
    }
  };
  try {
    if (!source.startsWith("<?php")) return false;
    i = 5;
    if (!/^\s/.test(source[i] ?? "")) return false;
    skip();
    if (!/^return\b/.test(source.slice(i))) return false;
    i += "return".length;
    array();
    skip();
    if (source[i] !== ";") return false;
    i += 1;
    skip();
    return i === source.length;
  } catch {
    return false;
  }
}

function isLiteralJson(text) {
  if (typeof text !== "string") return false;
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return false;
  }
  const literal = (node) => typeof node === "string"
    || (node !== null && typeof node === "object" && !Array.isArray(node) && Object.values(node).every(literal));
  return value !== null && typeof value === "object" && !Array.isArray(value) && literal(value);
}

function classifyPath(path, file) {
  const risks = highRiskCategories(path);
  if (risks.length) return { refusals: risks.map((category) => `high_risk:${category}`) };
  if (LANG_JSON.test(path)) {
    return path === file.path && !isLiteralJson(file.headText)
      ? { refusals: [typeof file.headText === "string" ? "high_risk:active_content" : "unknown_category"] }
      : { category: "i18n_literal" };
  }
  if (LANG_PHP.test(path)) {
    if (path !== file.path) return { category: "i18n_literal" };
    if (typeof file.headText !== "string") return { refusals: ["unknown_category"] };
    return isLiteralPhpArray(file.headText) ? { category: "i18n_literal" } : { refusals: ["high_risk:active_content"] };
  }
  if (DOCUMENT.test(path) && !RUNTIME_DIRS.test(path)) {
    return file.documentPatchSafe === true ? { category: "docs" } : { refusals: ["high_risk:active_content"] };
  }
  if (ACTIVE.test(path) || /\.blade\.php$/i.test(path)) return { refusals: ["high_risk:active_content"] };
  return { refusals: ["unknown_category"] };
}

// Returns { categories, refusals } for a pull request snapshot. Refusals are
// stable reason codes; an empty refusal list means every file is eligible.
export function classifyStagingChange(pr) {
  const refusals = new Set();
  const categories = new Set();
  if (pr?.filesComplete !== true || !Array.isArray(pr.files) || pr.files.length === 0) {
    return { categories: [], refusals: ["unknown_category"] };
  }
  for (const file of pr.files) {
    const paths = [file?.path, file?.previousPath].filter((path) => path !== undefined);
    if (!paths.every(isPath) || !CHANGE_STATUSES.has(file.status) || file.binary !== false
        || (file.status === "renamed") !== (file.previousPath !== undefined)) {
      refusals.add("unknown_category");
      continue;
    }
    // A rename must be eligible on both sides, so moving a file into or out of
    // a high-risk path is refused.
    for (const path of paths) {
      const outcome = classifyPath(path, file);
      if (outcome.refusals) outcome.refusals.forEach((reason) => refusals.add(reason));
      else categories.add(outcome.category);
    }
  }
  return { categories: [...categories].sort(), refusals: [...refusals].sort() };
}
