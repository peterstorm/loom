# Loom deltas — guidance the vendored lenses must not carry

The other lens files in this directory are byte-identical to upstream and pinned
by `MANIFEST.json` (ADR-0066 D5). Anything Loom needs a hunter to know that
upstream does not say goes **here**, never into a vendored file. Keep it short:
each entry names the fact and the code that owns it, so this file never becomes a
second authority.

## Owner ids

`assign --agent` names a catalog agent; the ledger mints the owner id the hunter
settles under — the bare catalog name for a unit's first attempt,
`<agent>--<n>` (`security-hunter-agent--2`) after a critic reassignment. The
hunter's `agentId`, every check's `agent_id`, and its scratch and artifact paths
(`agents/<owner-id>/...`) use exactly that id. Owner: `engine/src/core/security-coverage.ts`
(`catalogAgentOfOwner`).

## Receipt nonces are engine-issued

A hunter cannot compute the nonce its sandbox receipt is bound to. The parent
runs
`bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper security-audit nonce --out <run> --artifact agents/<owner-id>/artifacts/<file>`
(`LOOM_DIR` is the Loom plugin root; `assign` prints the line filled in) —
issued only for an owner with a unit in flight, never for an artifact an
archived attempt cited — and the hunter runs the printed command verbatim,
redirecting stdout into exactly that artifact. The printed command names the
sandbox script by its absolute path in the plugin.
Owners: `admitArtifactNonce` in `engine/src/core/security-coverage.ts`,
`bindSandboxRun` in `engine/src/core/security-sandbox.ts`; the nonce line and
the script's absolute path are spelled by `loomCommands` (`auditNonce`,
`sandboxScript`) in `engine/src/core/loom-cli-command.ts`.

## The hunter files its own envelope

A hunter returns `{ "schemaVersion": 1, "kind": "security-hunter-result",
"units", "findings" }` — not a reviewer payload. A fingerprint the run already
holds, re-filed with different content, is refused, and so is a fingerprint with
no record or a record with no unit (ADR-0203). Owners:
`parseHunterResult` in `engine/src/core/security-coverage.ts`,
`fileCandidates` in `engine/src/core/security-findings.ts`,
`admitSubmission` in `engine/src/core/security-submission.ts`.

## Attack classes and blocks have one spelling

A unit's attack class is a bold entry of `ATTACK-CLASSES.md` or a class section
of a companion lens. Its name is the heading without the `subagent_type` note,
lowercased and hyphenated; a block is `<LENS.md>#<that name>`
(`CLIENT-SIDE.md#dom-and-object-state-attack-classes`). `start` and
`merge-critic` refuse any other text. When a vendored lens gains or renames a
heading, its table changes with it. Owner: `LENS_CLASSES` in
`engine/src/core/security-lens-index.ts`, held equal to these files by
`engine/tests/security/security-lens-index.test.ts`.

## Home is attested by observation

A sandbox receipt's `homeReadOnly` is true only when a write to the operator's
home actually failed inside the sandbox; an unknown home reads as open, and a
receipt with an open home does not count as an observed result. Owners:
`scripts/security-sandbox.sh`, `sandboxWithinLimits` in
`engine/src/core/security-sandbox.ts`.

## The sandbox needs `unshare`

Upstream's "bounded local fixtures" are, in Loom, one script that runs under
Linux `unshare`. On a host without it the script exits before running anything
and prints no receipt, so a claim there is `needs_validation` naming the
missing capability. Owner: `scripts/security-sandbox.sh`.

## Lens paths are absolute

The lenses live in the Loom plugin, never in the audited repository, so `start`
prints each selected lens by its absolute path
(`<plugin>/references/security-lenses/<LENS>.md`) and the parent hands a hunter
those paths as printed. Upstream's "Phase 1" (reconnaissance)
is not vendored; the `security-audit` skill's "Enumerating units" replaces it.
Owners: `loomCommands(…).securityLens` in `engine/src/core/loom-cli-command.ts`
spells the path; `renderLensSelection` in `engine/src/core/security-lens-select.ts`
prints it.

## The profile caps lens breadth

Upstream lets the orchestrator pick "relevant" lenses. Loom derives the
selection from stack signals and caps it by the run's profile — `quick` 2,
`standard` 4, `deep` 8 documents in total, `ATTACK-CLASSES.md` always among
them. A trimmed lens is listed in `excluded` with its rank. Owner:
`engine/src/core/security-lens-select.ts`.
