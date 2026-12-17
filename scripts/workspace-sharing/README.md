# Project-local copy-on-write workspaces

This Linux operator uses a dedicated Btrfs filesystem per trusted project. Each task keeps its normal path, permissions, working files, local settings, Git indexes and package paths. It never substitutes symlinks into an agent's directory. This is write isolation for independent copies. Existing Paperclip permissions still control which paths a worker can open. It does not sandbox agents with the same Unix identity.

## Initial migration

Use a new root-owned backing directory outside every application mount. Reserve enough physical space for staging plus growth. Keep the loop image private, sparse, bounded below host capacity and on a filesystem supporting holes. Format **only a newly allocated empty image**. Mount at the backing directory's mount child with compression, max_inline=0, nosuid, nodev and noatime. Create tasks under that mount with the original directory owner and mode. Keep this staging area private from agents.

Work from a read-only mount of the original workspace tree as the application UID. Copy an initial checkout of each common layout with rsync -aHAX. For similar checkouts copy an already staged seed with cp -a --reflink=always to a distinct new directory. Reconcile each disposable destination with rsync -aHAXc --modify-window=-1 --delete --numeric-ids from the actual workspace including ignored and untracked files. Never use --inplace, shared writable hardlinks or the live tree as a destination. Never use the cold archive as a live donor.

Record one line per directory containing its basename, a space and ok only after rsync -aHAXcni --checksum-choice=sha1 --delete --numeric-ids returns success with empty output on read-only trees. This operator expects whitespace-free task directory names and regular workspace trees without nested mounts. Preserve any internal aliases with -H. Check inventories and verify every file, including local settings, task evidence and dependency files. Keep the staging tree under exclusive operator control.

Drain all workspace writers and keep them stopped until activation. Run gate.py SOURCE STAGED RECEIPT with absolute paths as the application UID in a private read-only mount namespace. It compares the inventory, hardlink groups in both directions and fresh offline checksums and metadata regardless of timestamps. External links into the destination are rejected. External source links become independent copies. Stop the application before switching mounts. Hold on any change and reconcile affected paths offline before continuing.

## Activation and rollback

Generate units in an empty private directory with python3 units.py BACKING_DIRECTORY ORIGINAL_WORKTREE_ROOT UID. Use a dedicated service account with matching UID and GID. Install share.py and the generated units root-owned. Use one configured instance on a host. Keep the original directory on the same filesystem outside application mounts for rollback. Put a root-owned empty immutable directory at the old path to prevent silent writes there if the bind mount fails. Enable the generated project mount before Docker, confirm both mounts and filesystem identity, then restart Paperclip. Confirm the nested mount inside the application container, check the native health endpoint, Git linkage, receipts and sessions. Only release verified old copies after successful cutover. Before writes resume, rollback by stopping the bind mount, clearing the empty mountpoint's immutable bit and restoring the original directory. Once new work exists, preserve it and reconcile both sides before any reversal.

Never remove the backing image, format an existing image, or prune the Git object stores to free disk. Monitor both filesystem and host free space. Resize only with host headroom. Preserve the existing separate cold-store policy and include the new mount in future backup strategies.

## New tasks

Enable workspace-share.timer after activation. Every six hours the service scans task directories. It pairs regular files by relative path and size, checks for recently changed pairs and asks the kernel to compare the bytes atomically and share equal extents. This includes code, installed dependencies and Git packs. Changes and deletions stay local to their inode. A different file, symlink, existing hardlink or unreadable path is never replaced. The operation is incremental and best effort. Unmatched paths, different layouts and additional variants may remain unique. The checkpoint advances only after a successful sweep. Matched bytes can include already shared extents and are not a disk savings figure. Measure physical usage on the host.

Run test_share.py as an unprivileged account with COW_TEST_ROOT set to a disposable Btrfs directory, and test_gate.py in a local temporary directory.
