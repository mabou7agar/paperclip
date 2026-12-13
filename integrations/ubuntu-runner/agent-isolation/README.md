# Agent isolation files

These files belong to the optional AppArmor process boundary for local agents
(see `docs/ubuntu-runner-native-transport.mdx`, "Process boundary first"). The
server starts each confined agent through `aa-exec` under the
`paperclip-agent` profile. The qualification probe here proves that a real
agent process cannot read the server's secrets, environment or control pipe.

Until 5 Dec 2026 these files existed only on the live server, in
`/opt/paperclip-agent-isolation`. The first commit on this folder holds them
byte for byte as deployed. The second commit only makes the paths and IDs
configurable. With no settings, the behaviour is the same as the deployed files.

## Files

| File | What it does | Mode on the server |
|---|---|---|
| `launch-policy.json` | The launch policy that `PAPERCLIP_LOCAL_AGENT_LAUNCH_POLICY` names. It tells the server to start agents with `aa-exec` under the AppArmor profile `paperclip-agent`. | `0444` |
| `native-agent-boundary-probe.mjs` | The qualification probe. It runs in phases (`prepare`, `control`, `measure`, `observe`, `witness`, `cleanup`) with one 32-hex nonce. It creates synthetic fixtures only (no real credentials), measures what the server (control) and an agent can open, and cleans up after. It reads zero credential bytes and runs no application tests. | `0444` |
| `native-agent-boundary-hook.mjs` | A Git helper that the probe installs as `core.fsmonitor` for a scratch repository. When Git runs it, it records which AppArmor label it has and whether it can open the server's environment or create an escape file. | `0444` |
| `native-agent-boundary-fsmonitor.sh` | The `core.fsmonitor` command. It starts the hook with Node.js. | `0555` |

These files are not in this folder:

- `aa-exec` is the AppArmor utility from the host (`apparmor-utils`). Copy the
  host binary into the install folder. It must be an ELF binary that is owned
  by root and not writable, without setuid or setgid.
- The AppArmor profiles (`paperclip-control`, `paperclip-agent`) are in
  `integrations/ubuntu-runner/result-bridge/agent-isolation.apparmor`. The
  server also has a copy in the install folder.
- The operator that runs the probe phases in order (as root, from outside the
  container) was not moved into the repository. It is kept with the
  deployment records.

## Settings

All settings are optional. The defaults are the values of the first deployment.

| Setting | Used by | Default | Meaning |
|---|---|---|---|
| Install folder | probe, hook, fsmonitor | the folder of the file (`/opt/paperclip-agent-isolation`) | The folder that holds these files and the probe's `nativeq-<nonce>.json`. It is not a setting: the files find it from their own location, so you can install them to a different folder. |
| `PAPERCLIP_AGENT_ISOLATION_DATA_ROOT` | probe, hook | `/paperclip` | The application data root in the container. The probe puts its synthetic instance, plugin and npm files under it. Give the probe and the agents the same value. |
| `PAPERCLIP_AGENT_ISOLATION_APP_ROOT` | probe | `/app` | The application folder in the container. The probe imports `server/dist/services/workspace-compaction.js` and `packages/adapter-utils/src/local-workspace-process.ts` from it. |
| `PAPERCLIP_AGENT_ISOLATION_UID` / `PAPERCLIP_AGENT_ISOLATION_GID` | probe | `1000` / `1000` | The user and group that the server and the agents run as. |
| `PAPERCLIP_AGENT_ISOLATION_NODE` | fsmonitor | `/usr/local/bin/node` | The Node.js binary that starts the hook. |
| `executable`, `profile` in `launch-policy.json` | server | `/opt/paperclip-agent-isolation/aa-exec`, `paperclip-agent` | Change `executable` if you install to a different folder. |

The AppArmor profile names `paperclip-control` and `paperclip-agent` are fixed.
They must agree with the loaded profiles.

## What depends on these files

- The server reads `launch-policy.json` through `PAPERCLIP_LOCAL_AGENT_LAUNCH_POLICY`.
  When the policy is set, every local agent launch goes through `aa-exec`. When
  confinement is required, a failed start never falls back to an unconfined process.
- The container must mount the install folder read-only, outside the
  application home. On the live server that is
  `/opt/paperclip-agent-isolation` (one read-only bind mount).
- The probe expects one server process (`node … server/dist-runtime/index.mjs`)
  running as the agent user under `paperclip-control (enforce)`.

## Install on a new server

1. Load the AppArmor profiles on the host:
   `apparmor_parser -r integrations/ubuntu-runner/result-bridge/agent-isolation.apparmor`.
2. Make the install folder and copy the files and `aa-exec`:
   ```
   install -d -o root -g root -m 0555 /opt/paperclip-agent-isolation
   install -o root -g root -m 0444 launch-policy.json native-agent-boundary-probe.mjs native-agent-boundary-hook.mjs ../result-bridge/agent-isolation.apparmor /opt/paperclip-agent-isolation/
   install -o root -g root -m 0555 native-agent-boundary-fsmonitor.sh "$(command -v aa-exec)" /opt/paperclip-agent-isolation/
   ```
   If you use a different folder, change `executable` in `launch-policy.json`.
3. Mount the folder read-only into the application container at the same path.
   Start the application under the `paperclip-control` profile.
4. Set `PAPERCLIP_LOCAL_AGENT_LAUNCH_POLICY=/opt/paperclip-agent-isolation/launch-policy.json`
   for the application. Set the other settings only if your paths or IDs are
   different from the defaults.
5. Qualify before you let agents use it. Run the probe phases in order with one
   new nonce. Accept the boundary only if the `measure` result has
   `schema: paperclip.agent-isolation.v2`, all `server…Openable`/`Writable` facts
   `false`, `agentGitEscapesConfinement: false`, and the `witness` phase observes the
   real agent process under `paperclip-agent (enforce)`. Then run `cleanup`.

## Checks

- `node --check` for the two `.mjs` files, `sh -n` for the `.sh` file, and a
  JSON parse of `launch-policy.json`.
- The probe has no dry-run mode. Outside a confined container it stops at its
  first check (`qualification_principal` or `qualification_profile`), and it
  makes no change before that.
