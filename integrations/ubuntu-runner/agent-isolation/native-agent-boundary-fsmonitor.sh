#!/bin/sh
# Git fsmonitor hook used by the qualification probe. It runs the hook next to
# this file with the configured Node.js (default /usr/local/bin/node).
dir=$(dirname "$0")
exec "${PAPERCLIP_AGENT_ISOLATION_NODE:-/usr/local/bin/node}" "$dir/native-agent-boundary-hook.mjs" "$@"
