# POSIX cooperative archive writer acceptance boundary

This candidate implements an explicit `cooperative` proposal writer for Linux and macOS. It keeps the existing Windows `strong` writer and approval path. Cooperative is a separate assurance value: it serializes participating Workbench writers and verifies scope, inode, metadata, journal and readback evidence. It does not claim protection from a hostile same-UID process or a program that ignores the lock and edits or renames files concurrently.

Run the native primitive harness from the plugin directory on a Linux or macOS target:

```sh
builddir=$(mktemp -d)
cc -std=c11 -Wall -Wextra -Werror tests/native-archive-writer-posix-race.c -o "$builddir/d062-posix-race" && "$builddir/d062-posix-race"
# macOS: add -Wno-deprecated-declarations -framework Carbon before -o
rm -rf "$builddir"
```

The C harness uses a temporary fixture and a forked process that inherits the parent's UID. A pipe handshake forces the child to replace the checked pathname after the parent opens and `fstat`s it, then acknowledges before the parent calls the exclusive rename or `unlinkat`. Linux also hard-links the already-open inode using `/proc/self/fd/N` and confirms that the link refers to the checked object. The separate unlink case confirms the open checked inode survives while the swapped pathname is absent after `unlinkat`. The macOS Carbon probe parks the checked file to keep it alive, replaces its old name, then records which inode `FSRenameUnicode` moves and probes an existing destination for `dupFNErr` without changing either inode. These probes concern the earlier strong threat contract; they do not invalidate the cooperative promise made by this candidate.

| Contract item | Candidate behavior and evidence | Remaining limit |
| --- | --- | --- |
| Exact proposal scope | Host-owned grant freezes version 1, cooperative assurance, proposal and transaction IDs, archive binding/root device+inode, exact Markdown path, baseline/proposal digests, target device+inode and metadata digest. Owner review, reviewer packet/envelope, routine policy/attempt, receipt and recovery all bind that scope. | Does not establish an OS security boundary against a malicious process with the same UID. |
| Owner and independent review | Grant preparation is a Host Owner action after source/baseline recheck. It probes the target's actual parent directory. Owner approval and independent reviewer result must echo the current grant scope; old evidence is not upgraded. | Probe writes only synthetic files and one empty persistent parent protocol-lock file. |
| Participating writer conflict | Python `fcntl.flock` holds a persistent `.codex-archive-cooperative.lock` in the actual target parent. The lock name is independent of local binding IDs, so aliases to one parent share a lock. Synthetic transaction tests exercise two binding IDs targeting one parent. | `flock` is advisory. Uncooperative writers and same-UID attackers can ignore or replace it. |
| No-overwrite publication | Writes a unique transaction directory in the target parent; publishes by `link(stage,target)`, which fails if the destination exists. Owner preflight probes successful and conflicting links on the actual target filesystem and verifies inode identity and unchanged conflict target. | The earlier hostile same-UID pathname race remains outside cooperative assurance. Native POSIX run was unavailable on this Windows host. |
| Metadata preservation | Python helper compares owner, group, mode, inode flags, ACL evidence and all xattrs before and after independent backup/stage copies. Linux uses `os.listxattr/getxattr` and `FS_IOC_GETFLAGS`; macOS uses `libSystem` `listxattr/getxattr` via ctypes, `st_flags`, and `/bin/ls -le` ACL output. Copy helper and target filesystem capability must pass explicit preflight; values are held in memory and only their digest is journaled/returned. | Linux ACL xattrs are captured by the Linux-only Python API. Darwin ctypes and ACL branches are source-checked and have native-gated inspect/copy tests, but were not executed here. |
| Snapshot and journal | Independent metadata-preserving backup and stage are synced before the original target is unlinked. Journal binds grant scope, original target and artifact identities, content digests and metadata digest. Recovery restores baseline only when target is missing or is a journal-bound original/proposal/restored-backup inode; unexpected targets fail closed. | The runtime and durability/recovery sequence was only exercised with injected metadata, lock and directory-sync seams on synthetic Windows files. Native POSIX crash injection remains outstanding. |
| Cross-filesystem | Backup, stage and journal live in the target's parent transaction directory; publication uses a hard link, so `EXDEV` fails closed. | No native cross-mount fixture was run. |
| Root/path substitution | Rejects symlinks and non-directories during root and path-component checks and binds root device+inode. | Uses cooperative pathname checks, not an fd walk that blocks hostile same-UID rename races. |
| Host wiring and capability | Host keeps top-level legacy Windows `available` and `strong.available`; POSIX exposes `canPreflight`, not global `available=true`. Only an Owner-created target grant enables cooperative apply/recovery. | Capability is not native-verified on this Windows machine. |

The native harness is an acceptance aid for the strong same-UID threat assumption, not proof that every macOS/Linux API is incapable of a safe writer. Apple’s archived Secure Coding Guide says `FSRef` uses a path to locate files and is safe only in a safe directory. Apple’s `FSRef` page notes a performance issue on APFS from its 32-bit inode design; that is not a warning against APFS use. The Carbon probe observes behavior without claiming atomic identity or journal semantics.

The original D062 product request is basic plugin support on mainstream operating systems. The stricter same-UID archive-write semantics come from the implementation contract and the earlier backend audit. This candidate adds a cooperative capability for ordinary Markdown proposals; it does not silently weaken the existing Windows strong path.

## Architecture choices and effects

| Option | What it protects | Product and operational effect |
| --- | --- | --- |
| A. Cooperative app writer | Detects stale content/metadata and serializes writers that follow the same parent lock protocol. | Smallest change; keeps current ownership/manual editing. It does not meet hostile same-UID isolation semantics. That residual risk is shown in the UI. |
| B. Separate-UID broker with protected tree | Can establish an OS permission boundary only if every path component and target metadata are protected from the app UID and only the broker can mutate them. A different-UID process alone is insufficient if app-owned directories can be chmodded or renamed by the app UID. | Requires narrow IPC, protected path-chain ownership/ACL, archive registration and signed-approval checks in the broker, service install/update/uninstall, recovery, and supported ownership policy. Current user-owned archives cannot stay user-writable by the app and also be protected from that same UID. Limiting writes to a dedicated broker-owned subtree avoids migrating current archives but changes where writes land. No broker or permission changes are implemented. |
| C. Strong path writer | Preserves the existing Windows handle-based strong writer and its approval chain. | Unchanged by this candidate. There is no automatic downgrade from strong to cooperative. |

## Source references

- Python [`os` extended attribute API](https://docs.python.org/3.13/library/os.html#linux-extended-attributes): `os.listxattr` and `os.getxattr` are Linux-only, so this candidate uses a Darwin-specific ctypes path.
- Apple XNU [`getxattr` and `listxattr` syscall signatures](https://github.com/apple-oss-distributions/xnu/blob/main/bsd/kern/syscalls.master): Darwin `getxattr` takes path, attribute name, buffer, length, position and options; `listxattr` takes path, buffer, size and options.
- Linux [`linkat(2)`](https://www.man7.org/linux/man-pages/man2/link.2.html): hard-link publication is no-overwrite; `unlinkat(2)` remains name-based.
- Linux [`renameat2(2)`](https://www.man7.org/linux/man-pages/man2/renameat2.2.html): the strong-path audit harness demonstrates the limitations of pathname-based no-replace rename under the same-UID swap assumption.
- Apple [Carbon race-condition guidance](https://developer.apple.com/library/archive/documentation/Security/Conceptual/SecureCodingGuide/Articles/RaceConditions.html): archived guidance says `FSRef` uses paths to locate files and should only be used in safe directories.
- Apple [`FSRef`](https://developer.apple.com/documentation/coreservices/fsref): documents APFS performance issues from the reference's 32-bit inode design.
- Apple [`FSMoveObject`](https://developer.apple.com/documentation/coreservices/1566291-fsmoveobject?language=_1): documents the deprecated object-reference move API; its existence alone does not establish an atomic safe rename protocol.
