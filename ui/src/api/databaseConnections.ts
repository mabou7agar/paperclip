import { api } from "./client";

/** A company's read-only database connection. Secret values are never returned. */
export interface DatabaseConnection {
  id: string;
  companyId: string;
  provider: "osarh_mysql";
  name: string;
  ssh: { host: string; port: number; username: string };
  mysql: { host: string; port: number; user: string };
  centralDatabase: string;
  tenantDatabasePattern: string;
  statementTimeoutMs: number;
  maxRows: number;
  staffAgentIds: string[];
  sshPrivateKey: { saved: boolean; publicKey: string | null; fingerprint: string | null };
  mysqlPassword: { saved: boolean };
  hostKey: { pinnedFingerprint: string | null; pinnedAt: string | null; observedFingerprint: string | null; needsConfirmation: boolean };
  status: "draft" | "ready" | "error";
  revision: number;
  lastTest: { at: string | null; status: string | null; message: string | null };
  updatedAt: string;
}

export interface SaveDatabaseConnectionInput {
  name?: string;
  ssh?: { host?: string; port?: number; username?: string };
  mysql?: { host?: string; port?: number; user?: string };
  centralDatabase?: string;
  tenantDatabasePattern?: string;
  statementTimeoutMs?: number;
  maxRows?: number;
  staffAgentIds?: string[];
  sshPrivateKey?: string;
  generateSshKey?: boolean;
  removeSshPrivateKey?: boolean;
  mysqlPassword?: string;
  removeMysqlPassword?: boolean;
}

export interface DatabaseConnectionTestResult {
  ok: boolean;
  code: string;
  message: string;
  hostKeyFingerprint: string | null;
  needsPin: boolean;
  serverVersion: string | null;
}

export const databaseConnectionsApi = {
  list: (companyId: string) =>
    api.get<{ connections: DatabaseConnection[]; sidecarConfigured: boolean }>(`/companies/${companyId}/database-connections`),
  save: (companyId: string, input: SaveDatabaseConnectionInput) =>
    api.put<DatabaseConnection>(`/companies/${companyId}/database-connections/osarh`, input),
  test: (companyId: string) =>
    api.post<DatabaseConnectionTestResult>(`/companies/${companyId}/database-connections/osarh/test`, {}),
  pinHostKey: (companyId: string, fingerprint: string) =>
    api.post<DatabaseConnection>(`/companies/${companyId}/database-connections/osarh/pin-host-key`, { fingerprint }),
  unpinHostKey: (companyId: string) =>
    api.delete<DatabaseConnection>(`/companies/${companyId}/database-connections/osarh/pin-host-key`),
  remove: (companyId: string) =>
    api.delete<{ removed: boolean }>(`/companies/${companyId}/database-connections/osarh`),
};
