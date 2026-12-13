import { sign } from "node:crypto";

const permissionNames = ["checks", "contents", "metadata", "pull_requests", "statuses"];
const readPermissions = Object.fromEntries(permissionNames.map((name) => [name, "read"]));

function isReadOnly(permissions) {
  return permissions && permissionNames.every((name) => permissions[name] === "read")
    && Object.entries(permissions).every(([name, access]) =>
      permissionNames.includes(name) && access === "read");
}

function asId(value) {
  if (!/^[1-9]\d*$/.test(value ?? "") || !Number.isSafeInteger(Number(value))) {
    throw new Error("Invalid GitHub App, installation, or repository ID.");
  }
  return Number(value);
}

function createAppJwt(appId, key) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const payload = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iss: appId, iat: now - 60, exp: now + 480 })}`;
  return `${payload}.${sign("RSA-SHA256", Buffer.from(payload), key).toString("base64url")}`;
}

async function githubApi(path, token, body, method = body === undefined ? "GET" : "POST") {
  const response = await fetch(`https://api.github.com${path}`, {
    method,
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "content-type": "application/json",
      "x-github-api-version": "2022-11-28",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`GitHub App API returned HTTP ${response.status}.`);
  return response.status === 204 ? undefined : response.json();
}

export async function revokeInstallationToken(token, api = githubApi) {
  await api("/installation/token", token, undefined, "DELETE").catch(() => {});
}

function assertOnlyRepository(listed, repoId, repository) {
  if (listed.total_count !== 1 || listed.repositories?.length !== 1 || listed.repositories[0].id !== repoId
      || listed.repositories[0].full_name?.toLowerCase() !== repository.toLowerCase()) {
    throw new Error("The GitHub App installation must expose exactly the configured repository.");
  }
}

async function verifySingleRepositoryInstallation(api, tokenPath, jwt, repoId, repository) {
  const metadata = await api(tokenPath, jwt, { permissions: { metadata: "read" } });
  if (typeof metadata.token !== "string" || !metadata.token) {
    throw new Error("GitHub did not issue a metadata token to verify the installation scope.");
  }
  try {
    if (Object.keys(metadata.permissions ?? {}).length !== 1 || metadata.permissions.metadata !== "read") {
      throw new Error("The installation scope must be verified with metadata-only access.");
    }
    assertOnlyRepository(await api("/installation/repositories?per_page=2", metadata.token), repoId, repository);
  } finally {
    await revokeInstallationToken(metadata.token, api);
  }
}

export async function authorizeReadOnlyApp({
  appId, installationId, repositoryId, repository, key, repositorySelection = "selected",
}, api = githubApi) {
  if (repositorySelection !== "selected" && repositorySelection !== "all") {
    throw new Error("Invalid GitHub App repository selection.");
  }
  const app = asId(appId);
  const installation = asId(installationId);
  const repoId = asId(repositoryId);
  const owner = repository.split("/")[0].toLowerCase();
  const jwt = createAppJwt(app, key);
  const installationPath = `/app/installations/${installation}`;
  const [registration, selected] = await Promise.all([api("/app", jwt), api(installationPath, jwt)]);
  if (registration.id !== app || registration.installations_count !== 1
      || registration.owner?.login?.toLowerCase() !== owner
      || !Array.isArray(registration.events) || registration.events.length !== 0 || !isReadOnly(registration.permissions)) {
    throw new Error("The GitHub App must be repository-owner managed, read-only and installed once without event subscriptions.");
  }
  if (selected.id !== installation || selected.app_id !== app || selected.repository_selection !== repositorySelection
      || selected.suspended_at !== null || selected.account?.login?.toLowerCase() !== owner
      || !isReadOnly(selected.permissions)) {
    throw new Error("The GitHub App installation must match the configured repository selection and use read-only permissions.");
  }
  const tokenPath = `${installationPath}/access_tokens`;
  if (repositorySelection === "selected") {
    await verifySingleRepositoryInstallation(api, tokenPath, jwt, repoId, repository);
  }
  const issued = await api(tokenPath, jwt, {
    repository_ids: [repoId],
    permissions: readPermissions,
  });
  if (typeof issued.token !== "string" || !issued.token) {
    throw new Error("GitHub did not issue a verified read-only installation token.");
  }
  try {
    if (!isReadOnly(issued.permissions)) throw new Error("GitHub did not issue a verified read-only installation token.");
    assertOnlyRepository(await api("/installation/repositories?per_page=2", issued.token), repoId, repository);
    return issued.token;
  } catch (error) {
    await revokeInstallationToken(issued.token, api);
    throw error;
  }
}
