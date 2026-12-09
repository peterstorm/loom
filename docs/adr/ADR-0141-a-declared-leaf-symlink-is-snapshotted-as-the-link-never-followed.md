# ADR-0141: A declared leaf symlink is snapshotted as the link, never followed

## Status
Accepted (2026-12-09).

## Context
A Task's `file_list` may name a path that Git tracks as a symlink (mode 120000). In a live run, a Task whose job
was to delete such a link, one pointing at a skill directory outside the repository, could not be dispatched:

```
BLOCKED: Cannot snapshot declared artifacts for T9: declared artifact must not traverse a symlink: <the link>
```

The declared-artifact snapshot asked `inspectRepositoryPath` to refuse every symlink component, the last one
included. The rule exists to stop a read escaping the repository through a symlinked directory. It also refused
the one thing the Task had to change. The same refusal had already reached population: one Task declaring the link
made the capture throw, so every Task's population proof boundary was left absent. Population treats an unreadable
capture source as a reason to degrade, not to fail.

Several other readers of declared paths had the same gap. The review packet and the reviewed-workspace observation
refused a declared link. Wave lint refused a written link. The Task mutation and owner check records read the
declared files with `readFileSync`, which follows a link, including one that points outside the repository. The
revision capture hashed a mode-120000 blob as if it were a file holding the link text, so even a working worktree
capture could not have agreed with it on kind.

## Options Considered

1. **Give `ArtifactSnapshot` a `symlink` kind (chosen).**
   - Pros: a link differs from a file holding the same bytes by type, not by a preimage convention. The worktree's
     `readlink` bytes and the revision's mode-120000 blob are the same bytes, so the two captures agree. Records
     persisted before this change keep their shape, kinds and digests.
   - Cons: every exhaustive reader of the snapshot gains an arm, and a persisted shape gains a variant.
2. **Keep `{kind:"sha256"}` and hash a tagged preimage (`symlink\0<target>`), as the repository-change scheme does.**
   - Pros: no new persisted variant.
   - Cons: declared-artifact files hash their raw bytes, so a file whose content is `symlink\0<target>` would
     collide with the link. The kind would live only in a preimage convention that the type does not show.
3. **Follow the link and snapshot its target.**
   - Cons: it reads outside the repository, and deleting the link would look like deleting the target. Rejected.

## Decision
**A declared artifact whose last component is a symlink is snapshotted as the link itself:
`{kind:"symlink", digest}`, where `digest` is the SHA-256 of its target text. The link is never followed. A symlink
in any parent component is still refused.**

- **The snapshot rule** (`engine/src/core/artifact-snapshot.ts`). `ArtifactSnapshot` is `missing`, `sha256` (a
  file's bytes or a directory's tree digest) or `symlink`. `parseArtifactSnapshot` accepts the new kind only with a
  64-hex digest. `snapshotEquals` never equates two different kinds, so deleting a link (`missing`), retargeting it,
  or replacing it with a file all count as declared-artifact changes. A change to the bytes of the link's target is
  not a change to the link.
- **Capture** (`engine/src/utils/declared-artifact-snapshot.ts`). The worktree capture inspects with
  `allowLeafSymlink` and calls `readlink`. A dangling link, or one that points outside the repository, therefore
  snapshots like any other link. The revision capture maps a lone mode-120000 leaf to the same kind. Symlinks inside
  a declared directory keep their existing tree-digest entries.
- **Per-scheme strictness** (`engine/src/core/artifact-baseline.ts`). The repository-change scheme already encodes
  the kind in its preimage (`file\0<mode>\0<bytes>` or `symlink\0<target>`). It keeps doing so, so retained attempt
  boundaries of runs in flight still compare equal. Its entry points refuse a `symlink` snapshot as a record no
  capture made. The declared-artifact scheme, and a digest-only read of unknown scheme, admit all three kinds. The
  exact parser for implementation authority baselines (`parseCanonicalArtifactBaseline`) delegates to the same
  snapshot rule after checking the key set.
- **Other readers of a declared path never follow a leaf link.**
  - The review packet takes a scoped link's target text as its postimage, as it already did for a link inside a
    scoped directory.
  - The reviewed-workspace observation reads a declared link as its target text, as it already did for a link
    inside a directory.
  - Wave lint skips a written link, which holds no source to lint.
  - The Task mutation and owner check records digest a link as a tagged `{symlink: <target digest>}` entry. A file
    or an absent path keeps its old entry, so existing records keep their digests.
- **Unchanged.** Frozen paths are still read without following links, so a link there is unreadable. Regular files
  and directories keep their snapshots byte for byte.

## Consequences

**Positive:**
- A Task can delete or retarget a tracked symlink. Dispatch snapshots it, the Proof sees the change, and population
  no longer degrades every Task's proof boundary because of one link.
- No declared-path reader dereferences a leaf link, so a link that points outside the repository is never read.
- State Files, receipts and authority digests written before this change still parse and compare unchanged.

**Negative:**
- The reviewed-workspace identity and the review packet keep the convention they already used for links inside a
  directory: a link is its target bytes. They do not tell a link from a file that holds the same text. The
  declared-artifact snapshot and the packet's Git diff, which shows the mode change, do.
- An older engine reading a State File that holds a `symlink` snapshot refuses it as malformed. A run that starts
  under this engine must finish under it or a later one.
