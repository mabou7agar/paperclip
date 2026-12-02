# Adapter plugins (installed outside the sealed release)

These adapters are not part of the sealed server build. The live server loads them at start from its data directory, so the source here is the record of what runs. It is not built or bundled with the server.

## agy-local (`agy_local`, Antigravity)

- Runs Google's Antigravity CLI (`agy`) inside the Paperclip container, using the CLI's own Google sign-in on that host. Every `agy_local` agent shares that one account. To change the account, sign the CLI in again on the host. Paperclip has no setting for it.
- Live copy: `/opt/paperclip/data/adapter-plugins-src/agy-local-0.1.1`. Inside the container it is `/paperclip/adapter-plugins-src/agy-local-0.1.1`.
- It is registered in `/opt/paperclip/data/adapter-plugins.json` (`type: "agy_local"`, version 0.1.1, installed 11 Nov 2026). The older `agy-local` folder next to it is not registered.
- The model comes from the agent's `adapterConfig.model` and is passed to `agy --model`. The default is in `src/constants.js`.
- To deploy a change, copy this folder over the live copy, bump the version in `package.json` and in the registry entry, then restart the app container (a sealed cutover start also reloads it). The seal does not cover this folder.
- Tests: `node --test packages/adapter-plugins/agy-local/tests/`.
