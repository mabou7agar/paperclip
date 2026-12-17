# Offline Codex sandbox qualification

This fixture checks Linux filesystem setup for the pinned x86-64 Codex 0.178.0 helper. It has no task transport, network uplink, credentials, application files, host shares or session storage. Never install this policy on the Paperclip server container or use it to run agent input.

After security approval, a trusted operator can invoke `bash qualify.sh CONTAINER_NAME` from a root-owned, reviewed directory on the qualified host. The container supplies two hash-checked executables and identifies the pinned engine filter. A baseline change requires review. The shell builds a disposable root filesystem with no setuid, setgid or file capabilities. The trusted launch stage needs the AppArmor transition to the helper. Docker's outer no-new-privileges option would prevent this transition. The isolated test command must report NoNewPrivs, zero effective and bounding capabilities, seccomp and both enforcing profiles. Never remove no-new-privileges from a shared service.

The helper uses private propagation and read-only bind remounts. Its child stacks a profile denying namespace creation, mounts and process environment and memory access. Scratch storage is ephemeral. A passing result qualifies only the synthetic command. A failed check needs evidence and a reviewed correction before any further attempt. Inspect remaining containers, profiles and image IDs after interruption.

A live worker requires a separately reviewed broker, immutable executable paths, bounded workspace transfer and verified cancellation, cleanup and session continuity. This probe cannot authorize live deployment.

The offline command profile deliberately blocks every basename `mem` and `environ`, including ordinary project files. Do not use this fixture for repository work. The launcher seeds an outside control file before entry and checks for two filters. An unknown result is a failure. If Docker creation or removal is ambiguous, keep the reported private directory and policy. Use the recorded container and image IDs for investigation. Never delete a container by name.
