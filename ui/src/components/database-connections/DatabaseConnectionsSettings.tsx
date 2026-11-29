import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { describeError } from "@/api/errors";
import { agentsApi } from "@/api/agents";
import {
  databaseConnectionsApi,
  type DatabaseConnection,
  type DatabaseConnectionTestResult,
  type SaveDatabaseConnectionInput,
} from "@/api/databaseConnections";
import { queryKeys } from "@/lib/queryKeys";
import { useToast } from "@/context/ToastContext";

type Form = {
  name: string;
  sshHost: string;
  sshPort: string;
  sshUser: string;
  mysqlHost: string;
  mysqlPort: string;
  mysqlUser: string;
  centralDatabase: string;
  tenantDatabasePattern: string;
  statementTimeoutMs: string;
  maxRows: string;
  staffAgentIds: string[];
};

const DEFAULT_PATTERN = "^(?:osarh_[a-f0-9]{20,32}|[a-f0-9]{32})$";

function formFrom(connection: DatabaseConnection | null): Form {
  return {
    name: connection?.name ?? "OSARH database",
    sshHost: connection?.ssh.host ?? "",
    sshPort: String(connection?.ssh.port ?? 22),
    sshUser: connection?.ssh.username ?? "",
    mysqlHost: connection?.mysql.host ?? "",
    mysqlPort: String(connection?.mysql.port ?? 3306),
    mysqlUser: connection?.mysql.user ?? "",
    centralDatabase: connection?.centralDatabase ?? "osarh_platform",
    tenantDatabasePattern: connection?.tenantDatabasePattern ?? DEFAULT_PATTERN,
    statementTimeoutMs: String(connection?.statementTimeoutMs ?? 5000),
    maxRows: String(connection?.maxRows ?? 50),
    staffAgentIds: connection?.staffAgentIds ?? [],
  };
}

function settingsInput(form: Form): SaveDatabaseConnectionInput {
  return {
    name: form.name.trim(),
    ssh: { host: form.sshHost.trim(), port: Number(form.sshPort), username: form.sshUser.trim() },
    mysql: { host: form.mysqlHost.trim(), port: Number(form.mysqlPort), user: form.mysqlUser.trim() },
    centralDatabase: form.centralDatabase.trim(),
    tenantDatabasePattern: form.tenantDatabasePattern.trim(),
    statementTimeoutMs: Number(form.statementTimeoutMs),
    maxRows: Number(form.maxRows),
    staffAgentIds: form.staffAgentIds,
  };
}

function Field({ label, children, hint }: { label: string; children: React.ReactNode; hint?: string }) {
  return (
    <label className="block space-y-1 text-xs">
      <span className="font-medium">{label}</span>
      {children}
      {hint && <span className="block text-muted-foreground">{hint}</span>}
    </label>
  );
}

/**
 * Company settings > Connections > Database connections. The SSH private key
 * and the MySQL password are stored encrypted and never shown again; a
 * generated key shows only its public half.
 */
export function DatabaseConnectionsSettingsSection({ companyId }: { companyId: string }) {
  const queryClient = useQueryClient();
  const { pushToast } = useToast();
  const query = useQuery({ queryKey: queryKeys.databaseConnections.list(companyId), queryFn: () => databaseConnectionsApi.list(companyId) });
  const agents = useQuery({ queryKey: queryKeys.agents.list(companyId), queryFn: () => agentsApi.list(companyId) });
  const connection = query.data?.connections[0] ?? null;
  const [form, setForm] = useState<Form>(() => formFrom(null));
  const [privateKey, setPrivateKey] = useState("");
  const [password, setPassword] = useState("");
  const [replacingKey, setReplacingKey] = useState(false);
  const [replacingPassword, setReplacingPassword] = useState(false);
  const [test, setTest] = useState<DatabaseConnectionTestResult | null>(null);

  useEffect(() => {
    setForm(formFrom(connection));
  }, [connection?.id, connection?.revision]);

  const refresh = (next?: DatabaseConnection) => {
    if (next) queryClient.setQueryData(queryKeys.databaseConnections.list(companyId), (old: typeof query.data) => ({ sidecarConfigured: old?.sidecarConfigured ?? false, connections: [next] }));
    void queryClient.invalidateQueries({ queryKey: queryKeys.databaseConnections.list(companyId) });
  };
  const onError = (title: string) => (error: unknown) => pushToast({ title, body: describeError(error).body, tone: "error" });

  const save = useMutation({
    mutationFn: (input: SaveDatabaseConnectionInput) => databaseConnectionsApi.save(companyId, input),
    onSuccess: (next) => {
      setPrivateKey("");
      setPassword("");
      setReplacingKey(false);
      setReplacingPassword(false);
      refresh(next);
    },
    onError: onError("Couldn’t save the database connection"),
  });
  const runTest = useMutation({
    mutationFn: () => databaseConnectionsApi.test(companyId),
    onSuccess: (result) => { setTest(result); refresh(); },
    onError: onError("Couldn’t test the database connection"),
  });
  const pin = useMutation({
    mutationFn: (fingerprint: string) => databaseConnectionsApi.pinHostKey(companyId, fingerprint),
    onSuccess: (next) => { setTest(null); refresh(next); },
    onError: onError("Couldn’t pin the host key"),
  });
  const unpin = useMutation({
    mutationFn: () => databaseConnectionsApi.unpinHostKey(companyId),
    onSuccess: (next) => refresh(next),
    onError: onError("Couldn’t remove the host key"),
  });
  const remove = useMutation({
    mutationFn: () => databaseConnectionsApi.remove(companyId),
    onSuccess: () => { setTest(null); refresh(); },
    onError: onError("Couldn’t remove the database connection"),
  });

  const set = (key: keyof Form) => (event: React.ChangeEvent<HTMLInputElement>) => setForm((current) => ({ ...current, [key]: event.target.value }));
  const busy = save.isPending || runTest.isPending || pin.isPending || unpin.isPending || remove.isPending;
  const observed = test?.needsPin ? test.hostKeyFingerprint : connection?.hostKey.observedFingerprint ?? null;
  const staffChoices = (agents.data ?? []).filter((agent) => !(agent.adapterConfig as { restrictedTools?: unknown } | undefined)?.restrictedTools);

  return (
    <section className="max-w-2xl space-y-4 border-t border-border pt-8" aria-labelledby="database-connections">
      <div>
        <h2 id="database-connections" className="text-sm font-semibold">Database connections</h2>
        <p className="text-xs text-muted-foreground">
          Read-only access to the OSARH database through an SSH jump host. The private key and the password are stored encrypted and are never shown again.
          {query.data && !query.data.sidecarConfigured && " The database service is not set up on this instance yet, so tests will fail until it is."}
        </p>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Name"><Input value={form.name} onChange={set("name")} /></Field>
        <div />
        <Field label="SSH jump host"><Input value={form.sshHost} onChange={set("sshHost")} placeholder="jump.example.com" /></Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="SSH port"><Input inputMode="numeric" value={form.sshPort} onChange={set("sshPort")} /></Field>
          <Field label="SSH user"><Input value={form.sshUser} onChange={set("sshUser")} /></Field>
        </div>
        <Field label="MySQL host" hint="As the jump host sees it."><Input value={form.mysqlHost} onChange={set("mysqlHost")} /></Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="MySQL port"><Input inputMode="numeric" value={form.mysqlPort} onChange={set("mysqlPort")} /></Field>
          <Field label="MySQL user"><Input value={form.mysqlUser} onChange={set("mysqlUser")} /></Field>
        </div>
        <Field label="Central database"><Input value={form.centralDatabase} onChange={set("centralDatabase")} /></Field>
        <Field label="Tenant database pattern"><Input value={form.tenantDatabasePattern} onChange={set("tenantDatabasePattern")} /></Field>
        <Field label="Statement timeout (ms)" hint="At most 5000."><Input inputMode="numeric" value={form.statementTimeoutMs} onChange={set("statementTimeoutMs")} /></Field>
        <Field label="Row cap" hint="At most 50."><Input inputMode="numeric" value={form.maxRows} onChange={set("maxRows")} /></Field>
      </div>

      <div className="space-y-2 rounded-md border border-border p-3">
        <div className="text-xs font-medium">SSH private key</div>
        {connection?.sshPrivateKey.saved && !replacingKey ? (
          <div className="space-y-2 text-xs">
            <p>Saved{connection.sshPrivateKey.fingerprint ? ` (${connection.sshPrivateKey.fingerprint})` : ""}.</p>
            {connection.sshPrivateKey.publicKey && (
              <Field label="Public key: add this line to the jump user's authorized_keys">
                <Textarea readOnly rows={3} className="font-mono text-[11px]" value={connection.sshPrivateKey.publicKey} />
              </Field>
            )}
            <div className="flex gap-2">
              <Button size="sm" variant="outline" disabled={busy} onClick={() => setReplacingKey(true)}>Replace</Button>
              <Button size="sm" variant="outline" disabled={busy} onClick={() => save.mutate({ removeSshPrivateKey: true })}>Remove</Button>
            </div>
          </div>
        ) : (
          <div className="space-y-2 text-xs">
            <Button size="sm" variant="outline" disabled={busy || !connection} onClick={() => save.mutate({ generateSshKey: true })}>
              Generate a key pair
            </Button>
            {!connection && <p className="text-muted-foreground">Save the connection first, then generate or paste a key.</p>}
            <Field label="Or paste an existing private key (unencrypted, OpenSSH or PEM)">
              <Textarea rows={4} className="font-mono text-[11px]" value={privateKey} onChange={(event) => setPrivateKey(event.target.value)} autoComplete="off" spellCheck={false} />
            </Field>
            <div className="flex gap-2">
              <Button size="sm" disabled={busy || !privateKey.trim()} onClick={() => save.mutate({ ...settingsInput(form), sshPrivateKey: privateKey })}>Save key</Button>
              {replacingKey && <Button size="sm" variant="ghost" onClick={() => { setReplacingKey(false); setPrivateKey(""); }}>Cancel</Button>}
            </div>
          </div>
        )}
      </div>

      <div className="space-y-2 rounded-md border border-border p-3">
        <div className="text-xs font-medium">MySQL password</div>
        {connection?.mysqlPassword.saved && !replacingPassword ? (
          <div className="flex items-center gap-2 text-xs">
            <span>Saved.</span>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => setReplacingPassword(true)}>Replace</Button>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => save.mutate({ removeMysqlPassword: true })}>Remove</Button>
          </div>
        ) : (
          <div className="flex items-center gap-2">
            <Input type="password" autoComplete="new-password" value={password} onChange={(event) => setPassword(event.target.value)} />
            <Button size="sm" disabled={busy || !password} onClick={() => save.mutate({ ...settingsInput(form), mysqlPassword: password })}>Save password</Button>
            {replacingPassword && <Button size="sm" variant="ghost" onClick={() => { setReplacingPassword(false); setPassword(""); }}>Cancel</Button>}
          </div>
        )}
      </div>

      <Field label="Staff agents that may query the database" hint="Customer-facing (restricted) agents never get database queries.">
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
        <Button size="sm" disabled={busy} onClick={() => save.mutate(settingsInput(form))}>Save</Button>
        <Button size="sm" variant="outline" disabled={busy || !connection} onClick={() => runTest.mutate()}>Test connection</Button>
        {connection && <Button size="sm" variant="ghost" disabled={busy} onClick={() => { if (window.confirm("Remove the database connection and its saved key and password?")) remove.mutate(); }}>Remove connection</Button>}
      </div>

      {connection && (
        <div className="space-y-2 text-xs">
          <p>
            Status: <span className="font-medium">{connection.status}</span>
            {connection.lastTest.message && ` · ${connection.lastTest.message}`}
          </p>
          {connection.hostKey.pinnedFingerprint ? (
            <div className="flex flex-wrap items-center gap-2">
              <span>Jump host key pinned: <code>{connection.hostKey.pinnedFingerprint}</code></span>
              <Button size="sm" variant="outline" disabled={busy} onClick={() => unpin.mutate()}>Re-pin</Button>
            </div>
          ) : observed ? (
            <div className="space-y-1 rounded-md border border-border p-3">
              <p>The jump host presented this key. Confirm it matches the server (ssh-keyscan or the host's own fingerprint) before allowing queries:</p>
              <code className="block">{observed}</code>
              <Button size="sm" disabled={busy} onClick={() => pin.mutate(observed)}>Confirm and pin</Button>
            </div>
          ) : (
            <p className="text-muted-foreground">Run a test to see the jump host's key.</p>
          )}
          {test && !test.ok && <p className="text-destructive">{test.message}</p>}
        </div>
      )}
    </section>
  );
}
