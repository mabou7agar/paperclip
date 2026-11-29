import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { describeError } from "@/api/errors";
import { agentsApi } from "@/api/agents";
import {
  databaseConnectionsApi,
  databaseServersApi,
  osarhApiConnectionApi,
  type DatabaseConnection,
  type DatabaseConnectionTestResult,
  type DatabaseServer,
  type DatabaseServerTestResult,
  type OsarhApiConnection,
  type OsarhApiConnectionTestResult,
  type SaveDatabaseConnectionInput,
  type SaveDatabaseServerInput,
} from "@/api/databaseConnections";
import { queryKeys } from "@/lib/queryKeys";
import { useToast } from "@/context/ToastContext";

const DEFAULT_PATTERN = "^(?:osarh_[a-f0-9]{20,32}|[a-f0-9]{32})$";
const SELECT = "block w-full rounded-md border border-border bg-background px-2 py-1.5 text-sm";

function Field({ label, children, hint }: { label: string; children: React.ReactNode; hint?: string }) {
  return (
    <label className="block space-y-1 text-xs">
      <span className="font-medium">{label}</span>
      {children}
      {hint && <span className="block text-muted-foreground">{hint}</span>}
    </label>
  );
}

function StatusLine({ status, message }: { status: string; message: string | null }) {
  return (
    <span className="text-xs text-muted-foreground">
      <span className={status === "ready" ? "font-medium text-foreground" : status === "error" ? "font-medium text-destructive" : "font-medium"}>{status}</span>
      {message && ` · ${message}`}
    </span>
  );
}

function useInvalidate(companyId: string) {
  const queryClient = useQueryClient();
  return () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.databaseConnections.servers(companyId) });
    void queryClient.invalidateQueries({ queryKey: queryKeys.databaseConnections.list(companyId) });
  };
}

function useErrorToast() {
  const { pushToast } = useToast();
  return (title: string) => (error: unknown) => pushToast({ title, body: describeError(error).body, tone: "error" });
}

// ---------------------------------------------------------------- Servers

type ServerForm = { name: string; host: string; port: string; username: string; viaServerId: string; notes: string; enabled: boolean };

function serverForm(server: DatabaseServer | null): ServerForm {
  return {
    name: server?.name ?? "",
    host: server?.host ?? "",
    port: String(server?.port ?? 22),
    username: server?.username ?? "",
    viaServerId: server?.viaServerId ?? "",
    notes: server?.notes ?? "",
    enabled: server?.enabled ?? true,
  };
}

function serverInput(form: ServerForm): SaveDatabaseServerInput {
  return {
    name: form.name.trim() || undefined,
    host: form.host.trim(),
    port: Number(form.port),
    username: form.username.trim(),
    viaServerId: form.viaServerId || null,
    notes: form.notes.trim() || null,
    enabled: form.enabled,
  };
}

/** Add or edit one server: address, jump server, SSH key and host key pin. */
function ServerEditor({ companyId, server, servers, onDone, onCreated }: {
  companyId: string;
  server: DatabaseServer | null;
  servers: DatabaseServer[];
  onDone: () => void;
  onCreated: (server: DatabaseServer) => void;
}) {
  const invalidate = useInvalidate(companyId);
  const onError = useErrorToast();
  const [form, setForm] = useState<ServerForm>(() => serverForm(server));
  const [privateKey, setPrivateKey] = useState("");
  const [replacingKey, setReplacingKey] = useState(false);
  const [test, setTest] = useState<DatabaseServerTestResult | null>(null);

  useEffect(() => { setForm(serverForm(server)); }, [server?.id, server?.revision]);

  const save = useMutation({
    mutationFn: (input: SaveDatabaseServerInput) => server ? databaseServersApi.update(companyId, server.id, input) : databaseServersApi.create(companyId, input),
    onSuccess: (next) => {
      setPrivateKey("");
      setReplacingKey(false);
      invalidate();
      if (!server) onCreated(next);
    },
    onError: onError("Couldn’t save the server"),
  });
  const generate = useMutation({
    mutationFn: () => databaseServersApi.generateKey(companyId, server!.id),
    onSuccess: () => { setReplacingKey(false); invalidate(); },
    onError: onError("Couldn’t generate a key"),
  });
  const runTest = useMutation({
    mutationFn: () => databaseServersApi.test(companyId, server!.id),
    onSuccess: (result) => { setTest(result); invalidate(); },
    onError: onError("Couldn’t test the server"),
  });
  const pin = useMutation({
    mutationFn: (fingerprint: string) => databaseServersApi.pinHostKey(companyId, server!.id, fingerprint),
    onSuccess: () => { setTest(null); invalidate(); },
    onError: onError("Couldn’t pin the host key"),
  });
  const unpin = useMutation({
    mutationFn: () => databaseServersApi.unpinHostKey(companyId, server!.id),
    onSuccess: () => invalidate(),
    onError: onError("Couldn’t remove the host key"),
  });

  const set = (key: keyof ServerForm) => (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) =>
    setForm((current) => ({ ...current, [key]: event.target.value }));
  const busy = save.isPending || generate.isPending || runTest.isPending || pin.isPending || unpin.isPending;
  // One jump: only servers reached directly can be a jump server, and a server others jump through stays direct.
  const jumpChoices = servers.filter((other) => other.id !== server?.id && !other.viaServerId);
  const isJumpServer = Boolean(server && server.usedBy.servers > 0);
  const observed = test?.needsPin ? test.hostKeyFingerprint : server?.hostKey.observedFingerprint ?? null;

  return (
    <div className="space-y-3 rounded-md border border-border p-3">
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Name"><Input value={form.name} onChange={set("name")} placeholder="Bastion" /></Field>
        <Field label="Reach through" hint={isJumpServer ? "Other servers are reached through this one, so it is reached directly." : "One jump at most."}>
          <select aria-label="Reach through" className={SELECT} value={form.viaServerId} disabled={isJumpServer} onChange={set("viaServerId")}>
            <option value="">Directly</option>
            {jumpChoices.map((other) => <option key={other.id} value={other.id}>{other.name}</option>)}
          </select>
        </Field>
        <Field label="Host"><Input value={form.host} onChange={set("host")} placeholder="jump.example.com" /></Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="SSH port"><Input inputMode="numeric" value={form.port} onChange={set("port")} /></Field>
          <Field label="SSH user"><Input value={form.username} onChange={set("username")} /></Field>
        </div>
        <Field label="Notes"><Textarea rows={2} value={form.notes} onChange={set("notes")} /></Field>
        <label className="flex items-center gap-2 self-end text-xs">
          <input type="checkbox" checked={form.enabled} onChange={(event) => setForm((current) => ({ ...current, enabled: event.target.checked }))} />
          <span>Enabled</span>
        </label>
      </div>

      <div className="space-y-2 rounded-md border border-border p-3">
        <div className="text-xs font-medium">SSH private key</div>
        {server?.privateKey.saved && !replacingKey ? (
          <div className="space-y-2 text-xs">
            <p>Saved{server.privateKey.fingerprint ? ` (${server.privateKey.fingerprint})` : ""}.</p>
            {server.privateKey.publicKey && (
              <Field label="Public key: add this line to the SSH user's authorized_keys">
                <Textarea readOnly rows={3} className="font-mono text-[11px]" value={server.privateKey.publicKey} />
              </Field>
            )}
            <div className="flex gap-2">
              <Button size="sm" variant="outline" disabled={busy} onClick={() => setReplacingKey(true)}>Replace</Button>
              <Button size="sm" variant="outline" disabled={busy} onClick={() => save.mutate({ removePrivateKey: true })}>Remove</Button>
            </div>
          </div>
        ) : (
          <div className="space-y-2 text-xs">
            <Button size="sm" variant="outline" disabled={busy || !server} onClick={() => generate.mutate()}>Generate a key pair</Button>
            {!server && <p className="text-muted-foreground">Save the server first to generate a key, or paste one below.</p>}
            <Field label="Or paste an existing private key (unencrypted, OpenSSH or PEM)">
              <Textarea rows={4} className="font-mono text-[11px]" value={privateKey} onChange={(event) => setPrivateKey(event.target.value)} autoComplete="off" spellCheck={false} />
            </Field>
            {replacingKey && <Button size="sm" variant="ghost" onClick={() => { setReplacingKey(false); setPrivateKey(""); }}>Cancel</Button>}
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" disabled={busy} onClick={() => save.mutate({ ...serverInput(form), ...(privateKey.trim() ? { privateKey } : {}) })}>
          {server ? "Save" : "Add server"}
        </Button>
        {server && <Button size="sm" variant="outline" disabled={busy} onClick={() => runTest.mutate()}>Test</Button>}
        <Button size="sm" variant="ghost" disabled={busy} onClick={onDone}>Close</Button>
      </div>

      {server && (
        <div className="space-y-2 text-xs">
          <StatusLine status={server.status} message={server.lastTest.message} />
          {server.hostKey.pinnedFingerprint ? (
            <div className="flex flex-wrap items-center gap-2">
              <span>Host key pinned: <code>{server.hostKey.pinnedFingerprint}</code></span>
              <Button size="sm" variant="outline" disabled={busy} onClick={() => unpin.mutate()}>Re-pin</Button>
            </div>
          ) : observed ? (
            <div className="space-y-1 rounded-md border border-border p-3">
              <p>The server presented this key. Confirm it matches the server (ssh-keyscan or the host's own fingerprint) before allowing databases behind it:</p>
              <code className="block">{observed}</code>
              <Button size="sm" disabled={busy} onClick={() => pin.mutate(observed)}>Confirm and pin</Button>
            </div>
          ) : (
            <p className="text-muted-foreground">Test the server to see its key.</p>
          )}
          {test && !test.ok && <p className="text-destructive">{test.message}</p>}
        </div>
      )}
    </div>
  );
}

function ServersSection({ companyId, servers }: { companyId: string; servers: DatabaseServer[] }) {
  const invalidate = useInvalidate(companyId);
  const onError = useErrorToast();
  const [editing, setEditing] = useState<string | "new" | null>(null);
  const [tests, setTests] = useState<Record<string, DatabaseServerTestResult>>({});
  const runTest = useMutation({
    mutationFn: (id: string) => databaseServersApi.test(companyId, id),
    onSuccess: (result, id) => { setTests((current) => ({ ...current, [id]: result })); invalidate(); },
    onError: onError("Couldn’t test the server"),
  });
  const remove = useMutation({
    mutationFn: (id: string) => databaseServersApi.remove(companyId, id),
    onSuccess: () => { setEditing(null); invalidate(); },
    onError: onError("Couldn’t remove the server"),
  });
  const nameOf = (id: string | null) => servers.find((server) => server.id === id)?.name ?? null;

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <h3 className="text-sm font-semibold">Servers</h3>
          <p className="text-xs text-muted-foreground">SSH servers databases are reached through. A server can itself be reached through one other server.</p>
        </div>
        <Button size="sm" variant="outline" disabled={editing === "new"} onClick={() => setEditing("new")}>Add server</Button>
      </div>
      {servers.length === 0 && editing !== "new" && <p className="text-xs text-muted-foreground">No servers yet.</p>}
      <ul className="space-y-2">
        {servers.map((server) => (
          <li key={server.id} className="space-y-2">
            <div className="flex flex-wrap items-center gap-2 rounded-md border border-border px-3 py-2 text-xs">
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="font-medium">{server.name}{!server.enabled && <span className="text-muted-foreground"> (disabled)</span>}</div>
                <div className="text-muted-foreground">
                  {server.username}@{server.host}:{server.port}
                  {server.viaServerId && ` · through ${nameOf(server.viaServerId) ?? "another server"}`}
                  {` · key ${server.hostKey.pinnedFingerprint ? "pinned" : "not pinned"}`}
                </div>
                <StatusLine status={server.status} message={tests[server.id]?.message ?? server.lastTest.message} />
              </div>
              <Button size="sm" variant="outline" onClick={() => setEditing(editing === server.id ? null : server.id)}>Edit</Button>
              <Button size="sm" variant="outline" disabled={runTest.isPending} onClick={() => runTest.mutate(server.id)}>Test</Button>
              <Button size="sm" variant="ghost" disabled={remove.isPending || server.usedBy.databases > 0 || server.usedBy.servers > 0}
                title={server.usedBy.databases > 0 || server.usedBy.servers > 0 ? "Databases or servers are still reached through this server" : undefined}
                onClick={() => { if (window.confirm(`Remove ${server.name} and its saved key?`)) remove.mutate(server.id); }}>
                Remove
              </Button>
            </div>
            {editing === server.id && (
              <ServerEditor companyId={companyId} server={server} servers={servers} onDone={() => setEditing(null)} onCreated={() => undefined} />
            )}
          </li>
        ))}
      </ul>
      {editing === "new" && (
        <ServerEditor companyId={companyId} server={null} servers={servers} onDone={() => setEditing(null)} onCreated={(created) => setEditing(created.id)} />
      )}
    </div>
  );
}

// ---------------------------------------------------------------- Databases

type DatabaseForm = {
  name: string; serverId: string; host: string; port: string; user: string;
  centralDatabase: string; tenantDatabasePattern: string; statementTimeoutMs: string; maxRows: string;
  staffAgentIds: string[]; enabled: boolean;
};

function databaseForm(database: DatabaseConnection | null, defaultServerId: string): DatabaseForm {
  return {
    name: database?.name ?? "OSARH database",
    serverId: database ? database.serverId ?? "" : defaultServerId,
    host: database?.host ?? "",
    port: String(database?.port ?? 3306),
    user: database?.user ?? "",
    centralDatabase: database?.centralDatabase ?? "osarh_platform",
    tenantDatabasePattern: database?.tenantDatabasePattern ?? DEFAULT_PATTERN,
    statementTimeoutMs: String(database?.statementTimeoutMs ?? 5000),
    maxRows: String(database?.maxRows ?? 50),
    staffAgentIds: database?.staffAgentIds ?? [],
    enabled: database?.enabled ?? true,
  };
}

function databaseInput(form: DatabaseForm): SaveDatabaseConnectionInput {
  return {
    name: form.name.trim(),
    engine: "mysql",
    serverId: form.serverId || null,
    host: form.host.trim(),
    port: Number(form.port),
    user: form.user.trim(),
    centralDatabase: form.centralDatabase.trim(),
    tenantDatabasePattern: form.tenantDatabasePattern.trim(),
    statementTimeoutMs: Number(form.statementTimeoutMs),
    maxRows: Number(form.maxRows),
    staffAgentIds: form.staffAgentIds,
    enabled: form.enabled,
  };
}

/** Add or edit one database: where it is reached, its login, limits and which staff agents may query it. */
function DatabaseEditor({ companyId, database, servers, onDone, onCreated }: {
  companyId: string;
  database: DatabaseConnection | null;
  servers: DatabaseServer[];
  onDone: () => void;
  onCreated: (database: DatabaseConnection) => void;
}) {
  const invalidate = useInvalidate(companyId);
  const onError = useErrorToast();
  const agents = useQuery({ queryKey: queryKeys.agents.list(companyId), queryFn: () => agentsApi.list(companyId) });
  const [form, setForm] = useState<DatabaseForm>(() => databaseForm(database, servers[0]?.id ?? ""));
  const [password, setPassword] = useState("");
  const [replacingPassword, setReplacingPassword] = useState(false);
  const [test, setTest] = useState<DatabaseConnectionTestResult | null>(null);

  useEffect(() => { setForm(databaseForm(database, servers[0]?.id ?? "")); }, [database?.id, database?.revision]);

  const save = useMutation({
    mutationFn: (input: SaveDatabaseConnectionInput) => database ? databaseConnectionsApi.update(companyId, database.id, input) : databaseConnectionsApi.create(companyId, input),
    onSuccess: (next) => {
      setPassword("");
      setReplacingPassword(false);
      invalidate();
      if (!database) onCreated(next);
    },
    onError: onError("Couldn’t save the database"),
  });
  const runTest = useMutation({
    mutationFn: () => databaseConnectionsApi.test(companyId, database!.id),
    onSuccess: (result) => { setTest(result); invalidate(); },
    onError: onError("Couldn’t test the database"),
  });

  const set = (key: keyof DatabaseForm) => (event: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
    setForm((current) => ({ ...current, [key]: event.target.value }));
  const busy = save.isPending || runTest.isPending;
  const staffChoices = (agents.data ?? []).filter((agent) => !(agent.adapterConfig as { restrictedTools?: unknown } | undefined)?.restrictedTools);

  return (
    <div className="space-y-3 rounded-md border border-border p-3">
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Name"><Input value={form.name} onChange={set("name")} /></Field>
        <Field label="Engine"><Input value="MySQL" readOnly disabled /></Field>
        <Field label="Reach through" hint="The server the database is reached from, or directly from this instance.">
          <select aria-label="Reach database through" className={SELECT} value={form.serverId} onChange={set("serverId")}>
            <option value="">Directly</option>
            {servers.map((server) => <option key={server.id} value={server.id}>{server.name}{server.enabled ? "" : " (disabled)"}</option>)}
          </select>
        </Field>
        <div />
        <Field label="Host" hint="As the chosen server sees it."><Input value={form.host} onChange={set("host")} /></Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Port"><Input inputMode="numeric" value={form.port} onChange={set("port")} /></Field>
          <Field label="User"><Input value={form.user} onChange={set("user")} /></Field>
        </div>
        <Field label="Central database"><Input value={form.centralDatabase} onChange={set("centralDatabase")} /></Field>
        <Field label="Tenant database pattern"><Input value={form.tenantDatabasePattern} onChange={set("tenantDatabasePattern")} /></Field>
        <Field label="Statement timeout (ms)" hint="At most 5000."><Input inputMode="numeric" value={form.statementTimeoutMs} onChange={set("statementTimeoutMs")} /></Field>
        <Field label="Row cap" hint="At most 50."><Input inputMode="numeric" value={form.maxRows} onChange={set("maxRows")} /></Field>
        <label className="flex items-center gap-2 text-xs">
          <input type="checkbox" checked={form.enabled} onChange={(event) => setForm((current) => ({ ...current, enabled: event.target.checked }))} />
          <span>Enabled</span>
        </label>
      </div>

      <div className="space-y-2 rounded-md border border-border p-3">
        <div className="text-xs font-medium">Password</div>
        {database?.password.saved && !replacingPassword ? (
          <div className="flex items-center gap-2 text-xs">
            <span>Saved.</span>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => setReplacingPassword(true)}>Replace</Button>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => save.mutate({ removePassword: true })}>Remove</Button>
          </div>
        ) : (
          <div className="flex items-center gap-2">
            <Input type="password" autoComplete="new-password" value={password} onChange={(event) => setPassword(event.target.value)} />
            {replacingPassword && <Button size="sm" variant="ghost" onClick={() => { setReplacingPassword(false); setPassword(""); }}>Cancel</Button>}
          </div>
        )}
      </div>

      <Field label="Staff agents that may query this database" hint="Customer-facing (restricted) agents never get database queries.">
        <div className="flex flex-wrap gap-2">
          {staffChoices.map((agent) => {
            const on = form.staffAgentIds.includes(agent.id);
            return (
              <Button key={agent.id} size="sm" variant={on ? "default" : "outline"} onClick={() => setForm((current) => ({
                ...current,
                staffAgentIds: on ? current.staffAgentIds.filter((id) => id !== agent.id) : [...current.staffAgentIds, agent.id],
              }))}>
                {agent.name}
              </Button>
            );
          })}
        </div>
      </Field>

      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" disabled={busy} onClick={() => save.mutate({ ...databaseInput(form), ...(password ? { password } : {}) })}>
          {database ? "Save" : "Add database"}
        </Button>
        {database && <Button size="sm" variant="outline" disabled={busy} onClick={() => runTest.mutate()}>Test</Button>}
        <Button size="sm" variant="ghost" disabled={busy} onClick={onDone}>Close</Button>
      </div>
      {database && <StatusLine status={database.status} message={test?.message ?? database.lastTest.message} />}
      {test && !test.ok && <p className="text-xs text-destructive">{test.message}</p>}
    </div>
  );
}

function DatabasesSection({ companyId, databases, servers }: { companyId: string; databases: DatabaseConnection[]; servers: DatabaseServer[] }) {
  const invalidate = useInvalidate(companyId);
  const onError = useErrorToast();
  const [editing, setEditing] = useState<string | "new" | null>(null);
  const [tests, setTests] = useState<Record<string, DatabaseConnectionTestResult>>({});
  const runTest = useMutation({
    mutationFn: (id: string) => databaseConnectionsApi.test(companyId, id),
    onSuccess: (result, id) => { setTests((current) => ({ ...current, [id]: result })); invalidate(); },
    onError: onError("Couldn’t test the database"),
  });
  const remove = useMutation({
    mutationFn: (id: string) => databaseConnectionsApi.remove(companyId, id),
    onSuccess: () => { setEditing(null); invalidate(); },
    onError: onError("Couldn’t remove the database"),
  });
  const nameOf = (id: string | null) => servers.find((server) => server.id === id)?.name ?? null;

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <h3 className="text-sm font-semibold">Databases</h3>
          <p className="text-xs text-muted-foreground">Read-only databases, each reached through one of the servers above or directly.</p>
        </div>
        <Button size="sm" variant="outline" disabled={editing === "new"} onClick={() => setEditing("new")}>Add database</Button>
      </div>
      {databases.length === 0 && editing !== "new" && <p className="text-xs text-muted-foreground">No databases yet.</p>}
      <ul className="space-y-2">
        {databases.map((database) => (
          <li key={database.id} className="space-y-2">
            <div className="flex flex-wrap items-center gap-2 rounded-md border border-border px-3 py-2 text-xs">
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="font-medium">
                  {database.name}
                  {database.academyDataSource && <span className="text-muted-foreground"> · academy data source</span>}
                  {!database.enabled && <span className="text-muted-foreground"> (disabled)</span>}
                </div>
                <div className="text-muted-foreground">
                  MySQL · {database.user}@{database.host}:{database.port} · {database.serverId ? `through ${nameOf(database.serverId) ?? "a server"}` : "direct"}
                  {` · ${database.staffAgentIds.length} staff agent${database.staffAgentIds.length === 1 ? "" : "s"}`}
                </div>
                <StatusLine status={database.status} message={tests[database.id]?.message ?? database.lastTest.message} />
              </div>
              <Button size="sm" variant="outline" onClick={() => setEditing(editing === database.id ? null : database.id)}>Edit</Button>
              <Button size="sm" variant="outline" disabled={runTest.isPending} onClick={() => runTest.mutate(database.id)}>Test</Button>
              <Button size="sm" variant="ghost" disabled={remove.isPending || database.academyDataSource}
                title={database.academyDataSource ? "Choose another academy data source first" : undefined}
                onClick={() => { if (window.confirm(`Remove ${database.name} and its saved password?`)) remove.mutate(database.id); }}>
                Remove
              </Button>
            </div>
            {editing === database.id && (
              <DatabaseEditor companyId={companyId} database={database} servers={servers} onDone={() => setEditing(null)} onCreated={() => undefined} />
            )}
          </li>
        ))}
      </ul>
      {editing === "new" && (
        <DatabaseEditor companyId={companyId} database={null} servers={servers} onDone={() => setEditing(null)} onCreated={(created) => setEditing(created.id)} />
      )}
    </div>
  );
}

function AcademyDataSourcePicker({ companyId, databases, value }: { companyId: string; databases: DatabaseConnection[]; value: string | null }) {
  const invalidate = useInvalidate(companyId);
  const onError = useErrorToast();
  const choose = useMutation({
    mutationFn: (databaseId: string | null) => databaseConnectionsApi.setAcademyDataSource(companyId, databaseId),
    onSuccess: () => invalidate(),
    onError: onError("Couldn’t change the academy data source"),
  });
  return (
    <div className="max-w-sm">
      <Field label="Academy data source" hint="The database customer tools read academy facts from. With none, they answer “unknown”.">
        <select aria-label="Academy data source" className={SELECT} value={value ?? ""} disabled={choose.isPending}
          onChange={(event) => choose.mutate(event.target.value || null)}>
          <option value="">None</option>
          {databases.map((database) => <option key={database.id} value={database.id}>{database.name}</option>)}
        </select>
      </Field>
    </div>
  );
}

/**
 * OSARH API: the platform's internal endpoint used for owner-confirmed academy
 * setting changes from chat. The service token is write-only.
 */
function OsarhApiSection({ companyId }: { companyId: string }) {
  const queryClient = useQueryClient();
  const onError = useErrorToast();
  const connection = useQuery({ queryKey: queryKeys.databaseConnections.osarhApi(companyId), queryFn: () => osarhApiConnectionApi.get(companyId) });
  const [baseUrl, setBaseUrl] = useState("");
  const [testAcademyId, setTestAcademyId] = useState("");
  const [token, setToken] = useState("");
  const [replacingToken, setReplacingToken] = useState(false);
  const [signingSecret, setSigningSecret] = useState("");
  const [replacingSigningSecret, setReplacingSigningSecret] = useState(false);
  const [countryCode, setCountryCode] = useState("966");
  const [test, setTest] = useState<OsarhApiConnectionTestResult | null>(null);
  const current: OsarhApiConnection | undefined = connection.data;

  useEffect(() => {
    setBaseUrl(current?.baseUrl ?? "");
    setTestAcademyId(current?.testAcademyId ?? "");
    setCountryCode(current?.defaultCountryCode ?? "966");
  }, [current?.baseUrl, current?.testAcademyId, current?.defaultCountryCode]);

  const refresh = () => void queryClient.invalidateQueries({ queryKey: queryKeys.databaseConnections.osarhApi(companyId) });
  const save = useMutation({
    mutationFn: (input: Parameters<typeof osarhApiConnectionApi.save>[1]) => osarhApiConnectionApi.save(companyId, input),
    onSuccess: () => { setToken(""); setReplacingToken(false); setSigningSecret(""); setReplacingSigningSecret(false); refresh(); },
    onError: onError("Couldn’t save the OSARH API connection"),
  });
  const runTest = useMutation({
    mutationFn: () => osarhApiConnectionApi.test(companyId),
    onSuccess: (result) => { setTest(result); refresh(); },
    onError: onError("Couldn’t test the OSARH API connection"),
  });
  const remove = useMutation({
    mutationFn: () => osarhApiConnectionApi.remove(companyId),
    onSuccess: () => { setTest(null); refresh(); },
    onError: onError("Couldn’t remove the OSARH API connection"),
  });
  const busy = save.isPending || runTest.isPending || remove.isPending;
  const exists = Boolean(current?.baseUrl);
  const originOf = (value: string | null | undefined) => { try { return value ? new URL(value.trim()).origin : null; } catch { return null; } };
  const originChanged = exists && originOf(baseUrl) !== originOf(current?.baseUrl);

  return (
    <div className="space-y-3">
      <div>
        <h3 className="text-sm font-semibold">OSARH API</h3>
        <p className="text-xs text-muted-foreground">
          The platform’s internal endpoint. Customer support uses it to change an academy’s allowed settings after the academy owner confirms. The service token and the signing secret are stored encrypted and never shown again.
        </p>
      </div>
      <div className="space-y-3 rounded-md border border-border p-3">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Base URL" hint="For example https://osarh.example.com">
            <Input value={baseUrl} onChange={(event) => setBaseUrl(event.target.value)} placeholder="https://" />
          </Field>
          <Field label="Test academy id" hint="An academy the Test button reads.">
            <Input inputMode="numeric" value={testAcademyId} onChange={(event) => setTestAcademyId(event.target.value)} />
          </Field>
          <Field label="Default country code" hint="Country of owner phone numbers saved without a country code.">
            <Input inputMode="numeric" value={countryCode} onChange={(event) => setCountryCode(event.target.value)} />
          </Field>
        </div>
        {originChanged && (
          <p className="text-xs text-muted-foreground">The base URL points to a new server: enter a new service token and signing secret before saving.</p>
        )}
        <div className="space-y-2 rounded-md border border-border p-3">
          <div className="text-xs font-medium">Service token</div>
          {current?.token.saved && !replacingToken && !originChanged ? (
            <div className="flex items-center gap-2 text-xs">
              <span>Saved.</span>
              <Button size="sm" variant="outline" disabled={busy} onClick={() => setReplacingToken(true)}>Replace</Button>
              <Button size="sm" variant="outline" disabled={busy} onClick={() => save.mutate({ removeToken: true })}>Remove</Button>
            </div>
          ) : (
            <div className="flex items-center gap-2">
              <Input type="password" autoComplete="new-password" aria-label="OSARH API service token" value={token} onChange={(event) => setToken(event.target.value)} />
              {replacingToken && <Button size="sm" variant="ghost" onClick={() => { setReplacingToken(false); setToken(""); }}>Cancel</Button>}
            </div>
          )}
        </div>
        <div className="space-y-2 rounded-md border border-border p-3">
          <div className="text-xs font-medium">Signing secret</div>
          {current?.signingSecret.saved && !replacingSigningSecret && !originChanged ? (
            <div className="flex items-center gap-2 text-xs">
              <span>Saved.</span>
              <Button size="sm" variant="outline" disabled={busy} onClick={() => setReplacingSigningSecret(true)}>Replace</Button>
              <Button size="sm" variant="outline" disabled={busy} onClick={() => save.mutate({ removeSigningSecret: true })}>Remove</Button>
            </div>
          ) : (
            <div className="flex items-center gap-2">
              <Input type="password" autoComplete="new-password" aria-label="OSARH API signing secret" value={signingSecret} onChange={(event) => setSigningSecret(event.target.value)} />
              {replacingSigningSecret && <Button size="sm" variant="ghost" onClick={() => { setReplacingSigningSecret(false); setSigningSecret(""); }}>Cancel</Button>}
            </div>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" disabled={busy} onClick={() => save.mutate({
            baseUrl: baseUrl.trim(),
            testAcademyId: testAcademyId.trim() || null,
            defaultCountryCode: countryCode.trim() || null,
            ...(token ? { token } : {}),
            ...(signingSecret ? { signingSecret } : {}),
          })}>
            Save
          </Button>
          {exists && <Button size="sm" variant="outline" disabled={busy} onClick={() => runTest.mutate()}>Test</Button>}
          {exists && (
            <Button size="sm" variant="ghost" disabled={busy}
              onClick={() => { if (window.confirm("Remove the OSARH API connection and its saved token?")) remove.mutate(); }}>
              Remove
            </Button>
          )}
        </div>
        {exists && <StatusLine status={current?.configured ? (current.lastTest.status === "error" ? "error" : "ready") : "draft"} message={test?.message ?? current?.lastTest.message ?? null} />}
        {test && !test.ok && <p className="text-xs text-destructive">{test.message}</p>}
      </div>
    </div>
  );
}

/**
 * Company settings > Connections > Servers and databases. SSH keys and
 * database passwords are stored encrypted and never shown again; a generated
 * key shows only its public half.
 */
export function DatabaseConnectionsSettingsSection({ companyId }: { companyId: string }) {
  const servers = useQuery({ queryKey: queryKeys.databaseConnections.servers(companyId), queryFn: () => databaseServersApi.list(companyId) });
  const databases = useQuery({ queryKey: queryKeys.databaseConnections.list(companyId), queryFn: () => databaseConnectionsApi.list(companyId) });
  const serverList = servers.data?.servers ?? [];
  const databaseList = databases.data?.databases ?? [];
  const sidecarConfigured = databases.data?.sidecarConfigured ?? servers.data?.sidecarConfigured ?? true;

  return (
    <section className="max-w-2xl space-y-6 border-t border-border pt-8" aria-labelledby="database-connections">
      <div>
        <h2 id="database-connections" className="text-sm font-semibold">Servers and databases</h2>
        <p className="text-xs text-muted-foreground">
          Read-only database access for staff agents and the customer tools. Keys and passwords are stored encrypted and are never shown again.
          {!sidecarConfigured && " The database service is not set up on this instance yet, so tests will fail until it is."}
        </p>
      </div>
      <ServersSection companyId={companyId} servers={serverList} />
      <DatabasesSection companyId={companyId} databases={databaseList} servers={serverList} />
      <AcademyDataSourcePicker companyId={companyId} databases={databaseList} value={databases.data?.academyDataSourceId ?? null} />
      <OsarhApiSection companyId={companyId} />
    </section>
  );
}
