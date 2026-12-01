import { api } from "./client";

type LastTest = { at: string | null; status: string | null; message: string | null };

/** A server the company reaches its databases through. Secret values are never returned. */
export interface DatabaseServer {
  id: string;
  companyId: string;
  name: string;
  host: string;
  port: number;
  username: string;
  viaServerId: string | null;
  notes: string | null;
  enabled: boolean;
  privateKey: { saved: boolean; publicKey: string | null; fingerprint: string | null };
  hostKey: { pinnedFingerprint: string | null; pinnedAt: string | null; observedFingerprint: string | null; needsConfirmation: boolean };
  status: "draft" | "ready" | "error";
  revision: number;
  lastTest: LastTest;
  usedBy: { databases: number; servers: number };
  updatedAt: string;
}

export interface SaveDatabaseServerInput {
  name?: string;
  host?: string;
  port?: number;
  username?: string;
  viaServerId?: string | null;
  notes?: string | null;
  enabled?: boolean;
  privateKey?: string;
  generateKey?: boolean;
  removePrivateKey?: boolean;
}

export interface DatabaseServerTestResult {
  ok: boolean;
  code: string;
  message: string;
  hostKeyFingerprint: string | null;
  needsPin: boolean;
  failedServerId: string | null;
}

/** One of the company's read-only databases. The password is never returned. */
export interface DatabaseConnection {
  id: string;
  companyId: string;
  provider: "osarh_mysql";
  engine: "mysql";
  name: string;
  serverId: string | null;
  host: string;
  port: number;
  user: string;
  centralDatabase: string;
  tenantDatabasePattern: string;
  tenantLookupSql: string;
  statementTimeoutMs: number;
  maxRows: number;
  staffAgentIds: string[];
  password: { saved: boolean };
  enabled: boolean;
  academyDataSource: boolean;
  status: "draft" | "ready" | "error";
  revision: number;
  lastTest: LastTest;
  updatedAt: string;
}

export interface SaveDatabaseConnectionInput {
  name?: string;
  engine?: "mysql";
  serverId?: string | null;
  host?: string;
  port?: number;
  user?: string;
  centralDatabase?: string;
  tenantDatabasePattern?: string;
  tenantLookupSql?: string;
  statementTimeoutMs?: number;
  maxRows?: number;
  staffAgentIds?: string[];
  enabled?: boolean;
  password?: string;
  removePassword?: boolean;
}

export interface DatabaseConnectionTestResult {
  ok: boolean;
  code: string;
  message: string;
  serverVersion: string | null;
  databaseCount: number | null;
  failedServerId: string | null;
}

const servers = (companyId: string) => `/companies/${companyId}/database-servers`;
const databases = (companyId: string) => `/companies/${companyId}/database-connections`;

export const databaseServersApi = {
  list: (companyId: string) => api.get<{ servers: DatabaseServer[]; sidecarConfigured: boolean }>(servers(companyId)),
  create: (companyId: string, input: SaveDatabaseServerInput) => api.post<DatabaseServer>(servers(companyId), input),
  update: (companyId: string, id: string, input: SaveDatabaseServerInput) => api.patch<DatabaseServer>(`${servers(companyId)}/${id}`, input),
  remove: (companyId: string, id: string) => api.delete<{ removed: boolean }>(`${servers(companyId)}/${id}`),
  test: (companyId: string, id: string) => api.post<DatabaseServerTestResult>(`${servers(companyId)}/${id}/test`, {}),
  generateKey: (companyId: string, id: string) => api.post<DatabaseServer>(`${servers(companyId)}/${id}/generate-key`, {}),
  pinHostKey: (companyId: string, id: string, fingerprint: string) => api.post<DatabaseServer>(`${servers(companyId)}/${id}/pin-host-key`, { fingerprint }),
  unpinHostKey: (companyId: string, id: string) => api.delete<DatabaseServer>(`${servers(companyId)}/${id}/pin-host-key`),
};

export const databaseConnectionsApi = {
  list: (companyId: string) =>
    api.get<{ databases: DatabaseConnection[]; academyDataSourceId: string | null; sidecarConfigured: boolean }>(databases(companyId)),
  create: (companyId: string, input: SaveDatabaseConnectionInput) => api.post<DatabaseConnection>(databases(companyId), input),
  update: (companyId: string, id: string, input: SaveDatabaseConnectionInput) => api.patch<DatabaseConnection>(`${databases(companyId)}/${id}`, input),
  remove: (companyId: string, id: string) => api.delete<{ removed: boolean }>(`${databases(companyId)}/${id}`),
  test: (companyId: string, id: string) => api.post<DatabaseConnectionTestResult>(`${databases(companyId)}/${id}/test`, {}),
  setAcademyDataSource: (companyId: string, databaseId: string | null) =>
    api.put<{ academyDataSourceId: string | null }>(`/companies/${companyId}/academy-data-source`, { databaseId }),
};

export interface LocalizedText {
  en: string;
  ar: string;
}

/** A setting an account owner may change from chat. */
export interface PlatformAction {
  id: string;
  label: LocalizedText;
  warnings?: { on?: LocalizedText; off?: LocalizedText };
}

export interface InfoTopicQuery {
  name: string;
  scope: "central" | "tenant";
  sql: string;
}

/** A fixed question the customer tools may answer about an account. */
export interface InfoTopic {
  id: string;
  description: string;
  queries: InfoTopicQuery[];
}

/** Non-secret description of the company's customer platform. */
export interface PlatformProfile {
  settingsPath: string | null;
  timestampHeader: string;
  signatureHeader: string;
  actorSource: string;
  accountNoun: LocalizedText;
  actions: PlatformAction[];
  ownerLookupSql: string | null;
  accountLookupSql?: string | null;
  infoTopics: InfoTopic[];
  staffApproval: { enabled: boolean; roles: string[] };
  planChanges?: { enabled: boolean; basePath: string | null };
}

/** The company's customer platform API connection. The service token and signing secret are never returned. */
export interface PlatformApiConnection {
  configured: boolean;
  baseUrl: string | null;
  token: { saved: boolean };
  signingSecret: { saved: boolean };
  testAccountId: string | null;
  defaultCountryCode: string;
  profile: PlatformProfile;
  lastTest: LastTest;
  updatedAt: string | null;
}

export interface SavePlatformApiConnectionInput {
  baseUrl?: string;
  token?: string;
  removeToken?: boolean;
  signingSecret?: string;
  removeSigningSecret?: boolean;
  testAccountId?: string | null;
  defaultCountryCode?: string | null;
  settingsPath?: string;
  timestampHeader?: string | null;
  signatureHeader?: string | null;
  actorSource?: string | null;
  accountNoun?: LocalizedText | null;
  actions?: PlatformAction[] | null;
  ownerLookupSql?: string | null;
  accountLookupSql?: string | null;
  infoTopics?: InfoTopic[] | null;
  staffApproval?: { enabled: boolean; roles: string[] } | null;
  planChanges?: { enabled: boolean; basePath?: string | null } | null;
}

export interface PlatformApiConnectionTestResult {
  ok: boolean;
  code: string;
  message: string;
  settingsCount: number | null;
}

const platformApi = (companyId: string) => `/companies/${companyId}/platform-api-connection`;

export const platformApiConnectionApi = {
  get: (companyId: string) => api.get<PlatformApiConnection>(platformApi(companyId)),
  save: (companyId: string, input: SavePlatformApiConnectionInput) => api.put<PlatformApiConnection>(platformApi(companyId), input),
  remove: (companyId: string) => api.delete<{ removed: boolean }>(platformApi(companyId)),
  test: (companyId: string) => api.post<PlatformApiConnectionTestResult>(`${platformApi(companyId)}/test`, {}),
};
