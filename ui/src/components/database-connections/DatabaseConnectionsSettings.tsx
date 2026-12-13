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
  platformApiConnectionApi,
  type DatabaseConnection,
  type DatabaseConnectionTestResult,
  type DatabaseServer,
  type DatabaseServerTestResult,
  type InfoTopic,
  type PlatformAction,
  type PlatformApiConnection,
  type PlatformApiConnectionTestResult,
  type SaveDatabaseConnectionInput,
  type SaveDatabaseServerInput,
} from "@/api/databaseConnections";
import { queryKeys } from "@/lib/queryKeys";
import { useToast } from "@/context/ToastContext";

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
  centralDatabase: string; tenantDatabasePattern: string; tenantLookupSql: string; statementTimeoutMs: string; maxRows: string;
  staffAgentIds: string[]; enabled: boolean;
};

function databaseForm(database: DatabaseConnection | null, defaultServerId: string): DatabaseForm {
  return {
    name: database?.name ?? "Customer database",
    serverId: database ? database.serverId ?? "" : defaultServerId,
    host: database?.host ?? "",
    port: String(database?.port ?? 3306),
    user: database?.user ?? "",
    centralDatabase: database?.centralDatabase ?? "",
    tenantDatabasePattern: database?.tenantDatabasePattern ?? "",
    tenantLookupSql: database?.tenantLookupSql ?? "",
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
    tenantLookupSql: form.tenantLookupSql.trim(),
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
        <Field label="Central database" hint="The shared database that lists the accounts."><Input value={form.centralDatabase} onChange={set("centralDatabase")} /></Field>
        <Field label="Tenant database pattern" hint="Optional. An anchored pattern (^...$) every tenant database name must match.">
          <Input value={form.tenantDatabasePattern} onChange={set("tenantDatabasePattern")} placeholder="^tenant_[a-f0-9]{32}$" />
        </Field>
        <Field label="Statement timeout (ms)" hint="At most 5000."><Input inputMode="numeric" value={form.statementTimeoutMs} onChange={set("statementTimeoutMs")} /></Field>
        <Field label="Row cap" hint="At most 50."><Input inputMode="numeric" value={form.maxRows} onChange={set("maxRows")} /></Field>
        <label className="flex items-center gap-2 text-xs">
          <input type="checkbox" checked={form.enabled} onChange={(event) => setForm((current) => ({ ...current, enabled: event.target.checked }))} />
          <span>Enabled</span>
        </label>
      </div>

      <Field label="Tenant lookup SQL" hint="Optional. One read-only SELECT on the central database; ? is the account id. It returns the account's tenant database name (a column named tenant, or the first column). Without it, questions about an account's own database are refused.">
        <Textarea rows={3} className="font-mono text-[11px]" value={form.tenantLookupSql} spellCheck={false}
          onChange={(event) => setForm((current) => ({ ...current, tenantLookupSql: event.target.value }))}
          placeholder="SELECT tenant_database AS tenant FROM accounts WHERE id = ?" />
      </Field>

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
                  {database.academyDataSource && <span className="text-muted-foreground"> · customer data source</span>}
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
                title={database.academyDataSource ? "Choose another customer data source first" : undefined}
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

function CustomerDataSourcePicker({ companyId, databases, value }: { companyId: string; databases: DatabaseConnection[]; value: string | null }) {
  const invalidate = useInvalidate(companyId);
  const onError = useErrorToast();
  const choose = useMutation({
    mutationFn: (databaseId: string | null) => databaseConnectionsApi.setAcademyDataSource(companyId, databaseId),
    onSuccess: () => invalidate(),
    onError: onError("Couldn’t change the customer data source"),
  });
  return (
    <div className="max-w-sm">
      <Field label="Customer data source" hint="The database customer tools read account facts from. With none, they answer “unknown”.">
        <select aria-label="Customer data source" className={SELECT} value={value ?? ""} disabled={choose.isPending}
          onChange={(event) => choose.mutate(event.target.value || null)}>
          <option value="">None</option>
          {databases.map((database) => <option key={database.id} value={database.id}>{database.name}</option>)}
        </select>
      </Field>
    </div>
  );
}

type ActionRow = { id: string; labelEn: string; labelAr: string; onEn: string; onAr: string; offEn: string; offAr: string };
type TopicQueryRow = { name: string; scope: "central" | "tenant"; sql: string };
type TopicRow = { id: string; description: string; queries: TopicQueryRow[] };

function actionRows(actions: PlatformAction[]): ActionRow[] {
  return actions.map((action) => ({
    id: action.id,
    labelEn: action.label.en,
    labelAr: action.label.ar,
    onEn: action.warnings?.on?.en ?? "",
    onAr: action.warnings?.on?.ar ?? "",
    offEn: action.warnings?.off?.en ?? "",
    offAr: action.warnings?.off?.ar ?? "",
  }));
}

function actionsInput(rows: ActionRow[]): PlatformAction[] {
  return rows.map((row) => {
    const on = row.onEn.trim() || row.onAr.trim() ? { en: row.onEn.trim(), ar: row.onAr.trim() } : undefined;
    const off = row.offEn.trim() || row.offAr.trim() ? { en: row.offEn.trim(), ar: row.offAr.trim() } : undefined;
    return {
      id: row.id.trim(),
      label: { en: row.labelEn.trim(), ar: row.labelAr.trim() },
      ...(on || off ? { warnings: { ...(on ? { on } : {}), ...(off ? { off } : {}) } } : {}),
    };
  });
}

function topicRows(topics: InfoTopic[]): TopicRow[] {
  return topics.map((topic) => ({ id: topic.id, description: topic.description, queries: topic.queries.map((query) => ({ ...query })) }));
}

function topicsInput(rows: TopicRow[]): InfoTopic[] {
  return rows.map((row) => ({
    id: row.id.trim(),
    description: row.description.trim(),
    queries: row.queries.map((query) => ({ name: query.name.trim(), scope: query.scope, sql: query.sql.trim() })),
  }));
}

/** Allowed settings an account owner may change from chat: id, labels and optional warnings. */
function ActionsEditor({ rows, onChange }: { rows: ActionRow[]; onChange: (rows: ActionRow[]) => void }) {
  const update = (index: number, key: keyof ActionRow, value: string) =>
    onChange(rows.map((row, i) => (i === index ? { ...row, [key]: value } : row)));
  return (
    <div className="space-y-2 rounded-md border border-border p-3">
      <div className="flex items-center gap-2">
        <div className="min-w-0 flex-1">
          <div className="text-xs font-medium">Settings an owner may change</div>
          <p className="text-xs text-muted-foreground">Only these setting ids are sent to the platform, after the verified owner confirms. With none, changes from chat are off.</p>
        </div>
        <Button size="sm" variant="outline" disabled={rows.length >= 30}
          onClick={() => onChange([...rows, { id: "", labelEn: "", labelAr: "", onEn: "", onAr: "", offEn: "", offAr: "" }])}>
          Add setting
        </Button>
      </div>
      {rows.map((row, index) => (
        <div key={index} className="space-y-2 rounded-md border border-border p-2">
          <div className="grid gap-2 sm:grid-cols-3">
            <Field label="Setting id"><Input value={row.id} onChange={(event) => update(index, "id", event.target.value)} placeholder="renewal_reminder_email" /></Field>
            <Field label="Label (English)"><Input value={row.labelEn} onChange={(event) => update(index, "labelEn", event.target.value)} /></Field>
            <Field label="Label (Arabic)"><Input dir="rtl" value={row.labelAr} onChange={(event) => update(index, "labelAr", event.target.value)} /></Field>
          </div>
          <div className="grid gap-2 sm:grid-cols-2">
            <Field label="Warning when turning on (English, optional)"><Input value={row.onEn} onChange={(event) => update(index, "onEn", event.target.value)} /></Field>
            <Field label="Warning when turning on (Arabic, optional)"><Input dir="rtl" value={row.onAr} onChange={(event) => update(index, "onAr", event.target.value)} /></Field>
            <Field label="Warning when turning off (English, optional)"><Input value={row.offEn} onChange={(event) => update(index, "offEn", event.target.value)} /></Field>
            <Field label="Warning when turning off (Arabic, optional)"><Input dir="rtl" value={row.offAr} onChange={(event) => update(index, "offAr", event.target.value)} /></Field>
          </div>
          <Button size="sm" variant="ghost" onClick={() => onChange(rows.filter((_, i) => i !== index))}>Remove setting</Button>
        </div>
      ))}
    </div>
  );
}

/** Fixed questions the customer tools may answer, each with up to four read-only queries. */
function InfoTopicsEditor({ rows, onChange }: { rows: TopicRow[]; onChange: (rows: TopicRow[]) => void }) {
  const updateTopic = (index: number, patch: Partial<TopicRow>) => onChange(rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  const updateQuery = (index: number, queryIndex: number, patch: Partial<TopicQueryRow>) =>
    updateTopic(index, { queries: rows[index]!.queries.map((query, i) => (i === queryIndex ? { ...query, ...patch } : query)) });
  return (
    <div className="space-y-2 rounded-md border border-border p-3">
      <div className="flex items-center gap-2">
        <div className="min-w-0 flex-1">
          <div className="text-xs font-medium">Account facts the customer tools may read</div>
          <p className="text-xs text-muted-foreground">
            Each question runs its queries on the customer data source: one read-only SELECT each, with at most one ? (the account id). Personal data in the rows is masked.
          </p>
        </div>
        <Button size="sm" variant="outline" disabled={rows.length >= 12}
          onClick={() => onChange([...rows, { id: "", description: "", queries: [{ name: "", scope: "central", sql: "" }] }])}>
          Add question
        </Button>
      </div>
      {rows.map((row, index) => (
        <div key={index} className="space-y-2 rounded-md border border-border p-2">
          <div className="grid gap-2 sm:grid-cols-3">
            <Field label="Question id"><Input value={row.id} onChange={(event) => updateTopic(index, { id: event.target.value })} placeholder="subscription" /></Field>
            <div className="sm:col-span-2">
              <Field label="Description (shown to the agent, at most 200 characters)">
                <Input value={row.description} maxLength={200} onChange={(event) => updateTopic(index, { description: event.target.value })} />
              </Field>
            </div>
          </div>
          {row.queries.map((query, queryIndex) => (
            <div key={queryIndex} className="grid gap-2 sm:grid-cols-4">
              <Field label="Query name"><Input value={query.name} onChange={(event) => updateQuery(index, queryIndex, { name: event.target.value })} /></Field>
              <Field label="Database">
                <select aria-label="Query database" className={SELECT} value={query.scope}
                  onChange={(event) => updateQuery(index, queryIndex, { scope: event.target.value === "tenant" ? "tenant" : "central" })}>
                  <option value="central">Central</option>
                  <option value="tenant">The account's own</option>
                </select>
              </Field>
              <div className="sm:col-span-2">
                <Field label="SQL">
                  <Textarea rows={2} className="font-mono text-[11px]" spellCheck={false} value={query.sql}
                    onChange={(event) => updateQuery(index, queryIndex, { sql: event.target.value })} />
                </Field>
              </div>
              <div className="sm:col-span-4">
                <Button size="sm" variant="ghost" disabled={row.queries.length <= 1}
                  onClick={() => updateTopic(index, { queries: row.queries.filter((_, i) => i !== queryIndex) })}>
                  Remove query
                </Button>
              </div>
            </div>
          ))}
          <div className="flex gap-2">
            <Button size="sm" variant="outline" disabled={row.queries.length >= 4}
              onClick={() => updateTopic(index, { queries: [...row.queries, { name: "", scope: "central", sql: "" }] })}>
              Add query
            </Button>
            <Button size="sm" variant="ghost" onClick={() => onChange(rows.filter((_, i) => i !== index))}>Remove question</Button>
          </div>
        </div>
      ))}
    </div>
  );
}

/**
 * Platform API: the customer platform's internal endpoint used for
 * owner-confirmed account setting changes from chat, plus the platform profile
 * (how requests are addressed and signed, what an account is called, which
 * settings may change, how the owner is looked up and which facts the
 * customer tools may read). The service token and signing secret are write-only.
 */
function PlatformApiSection({ companyId }: { companyId: string }) {
  const queryClient = useQueryClient();
  const onError = useErrorToast();
  const connection = useQuery({ queryKey: queryKeys.databaseConnections.platformApi(companyId), queryFn: () => platformApiConnectionApi.get(companyId) });
  const [baseUrl, setBaseUrl] = useState("");
  const [testAccountId, setTestAccountId] = useState("");
  const [token, setToken] = useState("");
  const [replacingToken, setReplacingToken] = useState(false);
  const [signingSecret, setSigningSecret] = useState("");
  const [replacingSigningSecret, setReplacingSigningSecret] = useState(false);
  const [countryCode, setCountryCode] = useState("966");
  const [settingsPath, setSettingsPath] = useState("");
  const [timestampHeader, setTimestampHeader] = useState("");
  const [signatureHeader, setSignatureHeader] = useState("");
  const [actorSource, setActorSource] = useState("");
  const [nounEn, setNounEn] = useState("");
  const [nounAr, setNounAr] = useState("");
  const [ownerLookupSql, setOwnerLookupSql] = useState("");
  const [accountLookupSql, setAccountLookupSql] = useState("");
  const [staffEnabled, setStaffEnabled] = useState(false);
  const [staffRoles, setStaffRoles] = useState("owner");
  const [actions, setActions] = useState<ActionRow[]>([]);
  const [topics, setTopics] = useState<TopicRow[]>([]);
  const [test, setTest] = useState<PlatformApiConnectionTestResult | null>(null);
  const current: PlatformApiConnection | undefined = connection.data;

  useEffect(() => {
    const profile = current?.profile;
    setBaseUrl(current?.baseUrl ?? "");
    setTestAccountId(current?.testAccountId ?? "");
    setCountryCode(current?.defaultCountryCode ?? "966");
    setSettingsPath(profile?.settingsPath ?? "");
    setTimestampHeader(profile?.timestampHeader ?? "");
    setSignatureHeader(profile?.signatureHeader ?? "");
    setActorSource(profile?.actorSource ?? "");
    setNounEn(profile?.accountNoun.en ?? "");
    setNounAr(profile?.accountNoun.ar ?? "");
    setOwnerLookupSql(profile?.ownerLookupSql ?? "");
    setAccountLookupSql(profile?.accountLookupSql ?? "");
    setStaffEnabled(profile?.staffApproval?.enabled ?? false);
    setStaffRoles((profile?.staffApproval?.roles ?? ["owner"]).join(", "));
    setActions(actionRows(profile?.actions ?? []));
    setTopics(topicRows(profile?.infoTopics ?? []));
  }, [current?.updatedAt, current?.baseUrl]);

  const refresh = () => void queryClient.invalidateQueries({ queryKey: queryKeys.databaseConnections.platformApi(companyId) });
  const save = useMutation({
    mutationFn: (input: Parameters<typeof platformApiConnectionApi.save>[1]) => platformApiConnectionApi.save(companyId, input),
    onSuccess: () => { setToken(""); setReplacingToken(false); setSigningSecret(""); setReplacingSigningSecret(false); refresh(); },
    onError: onError("Couldn’t save the platform API connection"),
  });
  const runTest = useMutation({
    mutationFn: () => platformApiConnectionApi.test(companyId),
    onSuccess: (result) => { setTest(result); refresh(); },
    onError: onError("Couldn’t test the platform API connection"),
  });
  const remove = useMutation({
    mutationFn: () => platformApiConnectionApi.remove(companyId),
    onSuccess: () => { setTest(null); refresh(); },
    onError: onError("Couldn’t remove the platform API connection"),
  });
  const busy = save.isPending || runTest.isPending || remove.isPending;
  const exists = Boolean(current?.baseUrl);
  const originOf = (value: string | null | undefined) => { try { return value ? new URL(value.trim()).origin : null; } catch { return null; } };
  const originChanged = exists && originOf(baseUrl) !== originOf(current?.baseUrl);
  const noun = nounEn.trim() || "account";

  return (
    <div className="space-y-3">
      <div>
        <h3 className="text-sm font-semibold">Platform API</h3>
        <p className="text-xs text-muted-foreground">
          Your platform’s internal endpoint. Customer support uses it to change an account’s allowed settings after the account owner confirms. The service token and the signing secret are stored encrypted and never shown again.
        </p>
      </div>
      <div className="space-y-3 rounded-md border border-border p-3">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Base URL" hint="For example https://platform.example.com">
            <Input value={baseUrl} onChange={(event) => setBaseUrl(event.target.value)} placeholder="https://" />
          </Field>
          <Field label="Settings path" hint="Starts with /; {accountId} is replaced by the account id.">
            <Input value={settingsPath} onChange={(event) => setSettingsPath(event.target.value)} placeholder="/api/accounts/{accountId}/settings" />
          </Field>
          <Field label="Timestamp header" hint="Header carrying the request time.">
            <Input value={timestampHeader} onChange={(event) => setTimestampHeader(event.target.value)} placeholder="X-Signature-Timestamp" />
          </Field>
          <Field label="Signature header" hint="Header carrying the HMAC-SHA256 signature.">
            <Input value={signatureHeader} onChange={(event) => setSignatureHeader(event.target.value)} placeholder="X-Signature" />
          </Field>
          <Field label="Actor source" hint="Sent with each change so the platform knows where it came from.">
            <Input value={actorSource} onChange={(event) => setActorSource(event.target.value)} placeholder="paperclip-chat" />
          </Field>
          <Field label={`Test ${noun} id`} hint={`The Test button reads this ${noun}'s settings.`}>
            <Input inputMode="numeric" value={testAccountId} onChange={(event) => setTestAccountId(event.target.value)} />
          </Field>
          <Field label="Default country code" hint="Country of owner phone numbers saved without a country code.">
            <Input inputMode="numeric" value={countryCode} onChange={(event) => setCountryCode(event.target.value)} />
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Account noun (English)" hint="What customers call an account.">
              <Input value={nounEn} onChange={(event) => setNounEn(event.target.value)} placeholder="account" />
            </Field>
            <Field label="Account noun (Arabic)">
              <Input dir="rtl" value={nounAr} onChange={(event) => setNounAr(event.target.value)} placeholder="الحساب" />
            </Field>
          </div>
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
              <Input type="password" autoComplete="new-password" aria-label="Platform API service token" value={token} onChange={(event) => setToken(event.target.value)} />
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
              <Input type="password" autoComplete="new-password" aria-label="Platform API signing secret" value={signingSecret} onChange={(event) => setSigningSecret(event.target.value)} />
              {replacingSigningSecret && <Button size="sm" variant="ghost" onClick={() => { setReplacingSigningSecret(false); setSigningSecret(""); }}>Cancel</Button>}
            </div>
          )}
        </div>
        <ActionsEditor rows={actions} onChange={setActions} />
        <Field label="Owner lookup SQL"
          hint="One read-only SELECT on the central database; ? is the account id. It must return the columns id, phone, active and verified. Without it, nobody can change settings from chat.">
          <Textarea rows={3} className="font-mono text-[11px]" spellCheck={false} value={ownerLookupSql} onChange={(event) => setOwnerLookupSql(event.target.value)}
            placeholder="SELECT id, phone, is_active AS active, phone_verified AS verified FROM account_owners WHERE account_id = ?" />
        </Field>
        <Field label="Account lookup SQL"
          hint="Staff only: find accounts by name or domain. One read-only SELECT on the central database; every ? is the search text (matched with LIKE %text%). Return the id and a name column, at most 10 rows.">
          <Textarea rows={3} className="font-mono text-[11px]" spellCheck={false} value={accountLookupSql} onChange={(event) => setAccountLookupSql(event.target.value)}
            placeholder="SELECT id, name FROM accounts WHERE deleted_at IS NULL AND name LIKE ? ORDER BY id LIMIT 10" />
        </Field>
        <Field label="Staff approval"
          hint="Team members whose chat account is linked to Paperclip and who have one of these company roles can also approve changes, with the same confirmation question. The platform must accept staff approval too.">
          <div className="flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-2 text-xs">
              <input type="checkbox" aria-label="Allow staff approval" checked={staffEnabled} onChange={(event) => setStaffEnabled(event.target.checked)} />
              Allow linked staff to approve
            </label>
            <Input className="max-w-xs" aria-label="Staff approval roles" value={staffRoles} onChange={(event) => setStaffRoles(event.target.value)} placeholder="owner, operator" />
          </div>
        </Field>
        <InfoTopicsEditor rows={topics} onChange={setTopics} />
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" disabled={busy} onClick={() => save.mutate({
            baseUrl: baseUrl.trim(),
            settingsPath: settingsPath.trim(),
            timestampHeader: timestampHeader.trim() || null,
            signatureHeader: signatureHeader.trim() || null,
            actorSource: actorSource.trim() || null,
            accountNoun: nounEn.trim() || nounAr.trim() ? { en: nounEn.trim(), ar: nounAr.trim() } : null,
            actions: actionsInput(actions),
            ownerLookupSql: ownerLookupSql.trim() || null,
            accountLookupSql: accountLookupSql.trim() || null,
            infoTopics: topicsInput(topics),
            staffApproval: { enabled: staffEnabled, roles: staffRoles.split(",").map((role) => role.trim()).filter(Boolean) },
            testAccountId: testAccountId.trim() || null,
            defaultCountryCode: countryCode.trim() || null,
            ...(token ? { token } : {}),
            ...(signingSecret ? { signingSecret } : {}),
          })}>
            Save
          </Button>
          {exists && <Button size="sm" variant="outline" disabled={busy} onClick={() => runTest.mutate()}>Test</Button>}
          {exists && (
            <Button size="sm" variant="ghost" disabled={busy}
              onClick={() => { if (window.confirm("Remove the platform API connection and its saved secrets?")) remove.mutate(); }}>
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
      <CustomerDataSourcePicker companyId={companyId} databases={databaseList} value={databases.data?.academyDataSourceId ?? null} />
      <PlatformApiSection companyId={companyId} />
    </section>
  );
}
