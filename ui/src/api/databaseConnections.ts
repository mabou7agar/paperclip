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

/** The company's OSARH platform API connection. The service token and signing secret are never returned. */
export interface OsarhApiConnection {
  configured: boolean;
  baseUrl: string | null;
  token: { saved: boolean };
  signingSecret: { saved: boolean };
  testAcademyId: string | null;
  defaultCountryCode: string;
  lastTest: LastTest;
  updatedAt: string | null;
}

export interface SaveOsarhApiConnectionInput {
  baseUrl?: string;
  token?: string;
  removeToken?: boolean;
  signingSecret?: string;
  removeSigningSecret?: boolean;
  testAcademyId?: string | null;
  defaultCountryCode?: string | null;
}

export interface OsarhApiConnectionTestResult {
  ok: boolean;
  code: string;
  message: string;
  settingsCount: number | null;
}

const osarhApi = (companyId: string) => `/companies/${companyId}/osarh-api-connection`;

export const osarhApiConnectionApi = {
  get: (companyId: string) => api.get<OsarhApiConnection>(osarhApi(companyId)),
  save: (companyId: string, input: SaveOsarhApiConnectionInput) => api.put<OsarhApiConnection>(osarhApi(companyId), input),
  remove: (companyId: string) => api.delete<{ removed: boolean }>(osarhApi(companyId)),
  test: (companyId: string) => api.post<OsarhApiConnectionTestResult>(`${osarhApi(companyId)}/test`, {}),
};
