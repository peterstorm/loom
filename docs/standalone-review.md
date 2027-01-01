# Standalone review and the reviewer protocol

This guide covers what a reviewer returns and how the engine admits it, read coverage, standalone lineage (advisory disposition and successor review), the plan design review gate, and remediation. The parent runbooks are `/review-pr`, `/review-and-fix` and `/wave-gate`; they carry only what a parent acts on. The Run Directory commands (`start`, `resume`, `decide`, `inspect`) are in [Operations](operations.md#run-directory-operations).

## Reviewer Protocol

Fresh standalone reviews, fresh Wave Gate reviews, and the restart and orphan-recovery replacements of a Wave Gate issue Reviewer Protocol v6 ([ADR-0182](adr/ADR-0182-a-reviewers-citation-is-typed-and-checked-at-admission.md)). It adds typed citations to v2 ([ADR-0009](adr/ADR-0009-versioned-reviewer-protocol.md)) and to the Wave's v5 ([ADR-0128](adr/ADR-0128-an-issued-prior-closes-only-on-an-admitted-answer-and-exhaustion-blocks.md), building on v4's [ADR-0084](adr/ADR-0084-wave-reviewer-payloads-carry-no-packet-identity.md)). A review registered under an earlier version keeps it until it ends: v2 for a standalone review, and v5, v4 or v2 for a Wave Gate. A Wave Gate's replacement issues v6. There is no protocol flag: the registration kind selects the descriptor, and only an explicit [successor review](#explicit-successor-review) input selects v3. An operator never writes a reviewer payload. This section says what the engine admits, so that a refusal can be read.

**What a reviewer returns.** Every reviewer reads its issued Context Packet first. The packet's independent registration and publication joins, and its exact `reviewer-payload-schema` and `reviewer-impact-rubric` bytes, select admission; the engine never sniffs the output. The reviewer emits exactly one JSON object with `findings`: no fences, narrative, Machine Summary, tallies, new IDs or second lifecycle object. A Wave reviewer also gives each issued prior ID exactly one verdict of its own. Since v5 `prior_findings` is an object keyed by the issued IDs, which the request's schema requires, and the task prints the skeleton; an omitted, unissued or repeated prior ID is refused on every attempt ([ADR-0128](adr/ADR-0128-an-issued-prior-closes-only-on-an-admitted-answer-and-exhaustion-blocks.md)). Since Reviewer Protocol v4 it copies no packet identity: the engine binds the Review Packet ID and Review Generation from the issued request ([ADR-0084](adr/ADR-0084-wave-reviewer-payloads-carry-no-packet-identity.md)); a Wave Gate registered under v2 still echoes `packetId` and `generation`. Empty `findings` reports no new finding and retires nothing by itself: a prior Finding retires only on a `resolved_by_remediation` vote under the retirement rule ([remediation-aware reviews](workflows.md#remediation-aware-reviews)), never on an omitted one, nor on a `not_assessed` vote that evidence stored before ADR-0128 may hold. Its owner's vote retires it unless another reviewer's `still_present` counts: an admitted v6 one always does, one stored under an earlier version only when its reason cites `file.ext:line`. A Finding whose owner is off the roster needs `resolved_by_remediation` from every reviewer of a complete, un-narrowed roster.

**What a citation is.** Under v6 `evidence.reference`, `violatedContract.reference`, `fixedAt` and `counterEvidence` hold typed citations, and the engine checks each one against what the review was issued ([ADR-0182](adr/ADR-0182-a-reviewers-citation-is-typed-and-checked-at-admission.md) has the table):

- `line` names a file of the frozen scope and a line that exists in it.
- `absent-file` names a file of the scope that the frozen snapshot found missing. A verdict or a finding's evidence may use it.
- `removed-code`, only in `fixedAt`, quotes code the fix deleted. It is refused while the file still contains that text. That shows the text is not there now, not that it ever was.
- `outside-scope` names a file the scope does not hold. The engine has no bytes of it, so only its form is checked. A verdict may use it only for the file the prior Finding itself names, and only when the frozen source has no entry for that file.
- `document`, `requirement` and `unanchored` name the violated contract: a Markdown heading, a specification ID, or a rule that has neither. The heading is checked in a file of the frozen scope, and the ID against the list a Wave review is issued. A document outside the scope, an ID in a review without a list (every standalone review) and an `unanchored` source are checked by form only.

One citation that does not hold refuses the whole payload with the code `invalid-citation`. The refusal counts the wrong ones and names as many as fit 2,048 bytes, for example `prior Finding <id> fixedAt[0] cites src/x.ts:40: src/x.ts has 1 line(s) in the frozen snapshot, so it has no line 40`, and the retry shows it to the reviewer. A second failure exhausts the slot; no citation is ever admitted with less weight.

**What a finding carries.**

- A critical has six fields: the claim, basis evidence, `violatedContract`, `consequence`, `truthConfidence` and `severityRationale`. Evidence may be a reproduction or a concrete execution trace; executing a repro is not universally required.
- An advisory needs a concise reason. Its basis is optional, and must be complete when given. A null basis on an advisory is read as no basis; on a critical it is refused.
- Blocking needs a concrete consequence to supported behavior, to safety or authority, to explicit acceptance or verification obligations, or to safe operator use. A factual error, confidence, style, shallowness or a missing test alone is insufficient.
- Reviewer execution claims are not engine receipts. Filled fields prove neither truth, impact, reachability, execution nor semantic test adequacy.

**When a response is refused.** Admission rejects the whole response on malformed JSON, duplicate keys, a missing critical basis, a foreign location, a wrong binding, or an unissued or repeated prior ID. A refused response creates no synthetic Finding and no remediation obligation, and it records none of its findings. A current refusal names each of them, so the retry is told to re-emit the ones that still hold and the operator sees them in the rejection. That includes an answer that is not valid JSON: its findings are read without the missing comma or bracket, and the start of the answer is quoted beside them, because such a reading is a guess. The `done` action reports as `unansweredFindings` what a refused attempt reported and its own accepted retry does not account for: neither the same claim nor the same line of the same file, where only a critical accounts for a finding that is not known to be an advisory. `kind: "open"` gives each attempt's findings and its transcript; an attempt whose `open.kind` is `unread`, or whose `open.unreadable` is above zero, has to be read there. `kind: "not-read"` says why the run could not be checked. Without the field, the engine found nothing open in this run; a Wave Gate slot that `orchestration restart` carried over is not looked at, and an answer that was not JSON may hold a finding no reading could tell. `orchestration inspect` writes the same in words after the summary of a finished run, and not with `--json`. A missing or ambiguous final output gets the one retry, and attempt 2 failing terminal-blocks the slot. A Wave response that omits an issued prior ID is refused on every attempt; the first attempt's retry names the omitted IDs, as does a first attempt refused for any other defect. A final attempt that omits one again fails the slot as `prior-unassessed`, and the Wave Gate stays blocked until `orchestration restart` re-issues it ([ADR-0128](adr/ADR-0128-an-issued-prior-closes-only-on-an-admitted-answer-and-exhaustion-blocks.md)). Standalone review has no such default to remove: a successor (v3) roster that leaves an origin out is refused on every attempt, `not-assessable` is a verdict the reviewer writes, and an exhausted standalone slot stays blocked until an operator restarts it (below). The retry's words are the rejection's own durable record — the run journal's `standalone-result-rejected` event, written before the retry was published, or the capture runtime's tombstone in a run that predates it — re-read on every resume; the machine checkpoint carries the slot's expected attempt and no prose, because a checkpoint authenticates nothing it holds. A transcript locator or read failure is infrastructure: the result stays unavailable, with no semantic rejection tombstone. A missing or corrupt current registration never becomes a legacy one.

### Restarting an exhausted review

A reviewer or a verifier whose attempt 2 is refused blocks the run. The blocked action prints the command that goes on ([ADR-0204](adr/ADR-0204-an-exhausted-standalone-review-is-restarted-in-its-own-run.md)):

```bash
bun --cwd=/ ${LOOM_DIR}/engine/src/cli.ts helper orchestration restart --runs-root '<runs-root>' --run '<exhausted-run-id>'
```

- Each exhausted slot gets a fresh one with two attempts of its own, in the same run. Answers already accepted are kept and not asked for again. There is no `--new-run`; one is refused.
- The fresh slot reviews the same frozen bytes. When the files have changed since, start a new review instead.
- A fresh reviewer is told why the earlier attempts were refused and what they reported. A fresh verifier gets only the findings to judge.
- The command is refused when nothing is exhausted. It can be given again when the fresh slot is exhausted too, at most 16 times for one slot and 32 times for one run.
- The result names every restarted slot and how often in `restarted_slots`, and the summary says the same. What a refused attempt reported and nobody answered for stays in `unansweredFindings`.

This works for a first review, a Fix Review and a successor. Branch review, dispositions and remediation read the finished run as any other.

### Bounds and adjudication

**Limits.** A response is at most 1,048,576 final UTF-8 bytes, 32 nested containers, 128 new findings and 4,096 priors. These are semantic admission bounds, not pre-capture transcript limits. Separately, the shared orchestration `submit` CLI refuses raw stdin above 16 MiB before handler invocation, chunk concatenation, byte-array expansion or durable capture. Accepted strings, order and duplicates remain exact; the engine attributes IDs and derives counts. Stored, refuted, resolved, panel and remediation records retain the full basis.

**Refutation.** The default three-lens panel, complete critical-ID coverage and a strict majority decide each critical. The panel assesses an assertion with its stated preconditions, contract and consequence. A true assertion is not refuted merely because repair seems unimportant, and a surviving critical stays blocking. There is no automatic severity downgrade and no standalone severity-dispute authority.

**The Wave operator override.** `helper store-review-findings` (including `--dismiss-all`) is the explicit Wave operator override. It is separately audited. It is never an automatic fallback for failed reviewer evidence, and an override does not prove an assertion false. Modern corrected findings are stored first and then the exact registered Wave Gate is resumed (or `/wave-gate` is started when no registration exists), so no direct helper can bypass suite execution or invent current-workspace/Run Directory authority.

**Capture.** On Claude Code the reviewer's stop captures the exact final bytes and returns; the registered `resume` owns Wave semantic settlement. Pi keeps its native tool-call/index/agent and session-run capture binding and its run-bound short-circuit. Neither routes current reviewers into legacy concatenation or `CRITICAL_COUNT` polling.

### What a refutation verifier is issued

A verifier's task carries `LOOM_CONTEXT_PATH`, and for a schema-3 successor panel `LOOM_CONTEXT_VIEW_PATH`. The packet's `outputContract` names the lens; its one authority section (`refutation-authority` for a standalone review, `wave-refutation-authority` for a Wave Gate) carries the lens name and the findings. A Wave Gate's packet also carries `settled-types` when types files have replaced the plan's text ([ADR-0169](adr/ADR-0169-a-settled-types-file-replaces-the-plans-sketch-of-it.md)). The lens definition is not in the packet: the verifier agent carries every lens's section, stamped from `references/review-lenses.md` by `scripts/stamp-wire-contract.ts`, and applies the one it was issued. Nothing substitutes lens text into a task. On Pi's qualified route the task also names `loom_emit_refutation_verdict`, and the verifier answers by calling it ([ADR-0212](adr/ADR-0212-refutation-verifiers-answer-through-the-emission-tool.md)).

### Read coverage

See [ADR-0022](adr/ADR-0022-engine-observed-standalone-read-coverage.md). Every
fresh standalone review registers `readCoverage: loom-standalone-read-coverage v1`
beside the payload descriptor, v6 for a fresh review. A reviewer's result is admitted only
after the engine itself observed that the reviewer was shown every unit of the
scope's frozen diff. Issued v2 registrations without the policy, successor v3 and
Wave Gate keep their exact admission.

- **What must be read.** Each request's packet carries `standalone-frozen-diff`:
  one unified diff per scoped file, from the review baseline (the merge base, or
  HEAD) to the exact frozen bytes. Unchanged and binary files oblige nothing. The
  issued task lists every obligated file with its unit and page counts under
  `LOOM_READ_COVERAGE: every-frozen-diff-unit`.
- **How to read it.** Append `--diff EXACT_SOURCE_PATH` to the task's
  `LOOM_CONTEXT_READ_COMMAND`, then repeat with `--offset <nextOffset>` until
  `nextOffset` is null. Pages are up to 12,000 units; other selections keep 4,096.
  Run each reader call as its own command. A piped, filtered or truncated page
  earns no credit.
- **How it is verified.** At capture, the harness transcript's tool results are
  checked line by line. Only exact reader pages whose text equals the frozen diff
  at their range count. The verified ranges are written before the transcript to
  `artifacts/read-coverage/<requestId>.json`, and the first observation of an
  attempt is kept.
- **When it refuses.** Resume and checkpoint-independent replay refuse a result
  with any unread unit through the ordinary bounded retry, and the attempt-2 task
  names every unread file and range. A capture without observed tool outputs also
  refuses ("read coverage was not observed"). Attempt 2 failing terminal-blocks the
  slot as before. Unreadable coverage evidence is infrastructure failure and
  consumes no attempt.
- **Budget.** A scope whose frozen diff exceeds 240,000 units is refused at
  `start`, before anything is registered. `helper branch-review` cuts a branch's
  change into parts that fit and prints the start input of each
  ([how it cuts](#the-parts-of-a-large-change)). A scope that is not the branch's change is
  cut by hand into explicit `--files` runs; as a rule of thumb, keep the `git diff`
  of each under about 230 KB. A derived scope (no `--files`) already leaves out the
  run's Orchestration Records, its specs, plans and retros
  ([ADR-0135](adr/ADR-0135-a-derived-review-scope-leaves-out-orchestration-records.md)),
  so cut only the paths a derived scope would review. When it leaves records
  out of a scope that still holds code, `start` names them on stderr in one
  `standalone-review-records-left-out` JSON line.
- **Non-capturing harnesses.** `submit` accepts `--tool-outputs PATH`, a JSON array
  of the delivered tool-output strings in order. It is verified exactly like a
  native capture, and is refused for a Run without the policy. Claude Code and Pi
  capture natively, so a parent on either harness never needs it.

### Reading a Context Packet

All seven reviewer tasks carry a concrete `LOOM_CONTEXT_READ_COMMAND`: a shell-quoted `bun` invocation of the admitted package's `scripts/read-context-packet.ts`, with the actual immutable `LOOM_CONTEXT_PATH`. The packet's file name is its digest, which covers its request, role and Skill, so the command names nothing else (ADR-0187); a command issued before that names all four, and each must agree. A failed read says whether the command was mistyped, the appended selection was wrong, or the packet cannot be read. The context is unavailable only when it says the last, or when an exact copy of the command still fails. The reviewer runs it with Claude `Bash` or Pi `bash`; no `readContextPacket` harness tool exists. Schema 1 and schema 2 both use this reader without changing their frozen context bytes.

- **Paging.** The command first returns a bounded section index. Append `--section LABEL` to browse decoded sections or `--file EXACT_SOURCE_PATH` for frozen source text, then `--offset N --limit 4096` to continue. Text offsets count UTF-16 units; index offsets count section entries, at most 32 per page. A `--file` page also says in `firstLine` which line of the file its first character is on, so a reviewer can cite a line from any page.
- **What a section shows.** Section browsing omits source contents and binary/base64 fields, and keeps binary/absent path, digest and length metadata.
- **Wave packets.** Fresh Wave Task-reviewer packets carry one `wave-frozen-source` section built from the same dirty/untracked/absent artifact snapshot as `workspaceHeadSha`. Each Task packet contains only that Task's declared/modified review scope. Spec-check packets receive no source, and already-issued Wave packets stay byte-immutable.
- **Binary files.** Wave and standalone v1/v2 binary-file selection, and any invalid UTF-8, fail. Standalone v3 frozen source uses a binary representation for byte fidelity, and an explicit `--file` selection returns it when fatal UTF-8 decoding succeeds.
- **Bounds.** The 128 MiB input limit is a legacy v1/v2-selection ceiling; successor Context Packets are bounded smaller by the protocol. The 48 KiB output limit is a helper resource bound, not a change to protocol admission.
- **Safety.** The reader uses no-follow regular-file reads, fatal UTF-8, the packet parser and expected-identity checks. Missing tools or paths, unsafe filesystem entries, invalid digests or identity, and invalid page bounds fail visibly. References remain data: no execution, network, frozen-file writes, Run/state/index mutation or authority minting. Supplied expected IDs are not independent publication proof; that proof belongs to engine delivery.

### Issued schema-1 runs

Completed and unfinished issued reviewer v1 runs keep their original protocol, normalization, synthetic-shortfall behavior, IDs, retries and result bytes. Packet-first bootstrap delivers the archived role and shared fragment from `references/reviewer-protocol-v1/` at all four prefixes: initial publication, outstanding attempt-1 reissue, newly issued attempt 2, and already-published attempt-2 recovery, for standalone and registered Wave runs. A missing archive or authority fails visibly. The archives preserve baseline implementation instructions. Old packets did not freeze a full rubric or persona, so the archives are not invented original Agent inputs, and nothing is appended to or rehashed into a frozen old packet.

Remediation differs deliberately (ADR-0008): an unfinished remediation v1 run remains refused. Remediation can consume an opaque published review result v1 or v2, and a v3 source that retains the full exact source JSON and complete lineage. It preserves original IDs, the full basis and the original canonical result digest. Its selected operator checks, report freshness, accounting and installation authority are unchanged.

## Standalone lineage

A completed standalone review can be followed by a published advisory disposition, and by an explicit successor review that carries every earlier Finding forward ([ADR-0010](adr/ADR-0010-standalone-finding-lineage.md)). Use these commands only when the loaded package's admitted Runtime Revision implements schema-v3 standalone lineage. Every mutating CLI must match that loaded revision: after installing or updating Loom, reload Pi or restart the host before mutating ([runtime version skew](operations.md#pi-reports-runtime-version-skew)). A revision mismatch fails closed. It is never permission to unset admission, to switch a live session to unrelated checkout bytes, or to retrofit an issued source review.

### Immediate advisory publication

A completed standalone review has no advisory `await-user` stage. The parent
triages autonomously under operator instructions and immediately publishes its
complete decisions, even if no fix, remediation or successor will follow.
This is a separate no-agent program; it does not adjudicate criticals or prove repairs.

First obtain exact source identity and the **complete ordered** advisory inventory:

```bash
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper orchestration inspect \
  --runs-root "<review-root>" --run "<completed-review-id>" --lineage
```

This emits JSON `kind: "standalone-lineage-source"`, `source`, `inventory`,
`advisoryInventory`, `snapshot`, `reviewers`, `counts` and explicit `disposition`.
Copy `source` unchanged. Each `advisoryInventory` row supplies `origin` and
`findingId`; publication entries use the **origin digest**, not the local Finding ID.
Copy every advisory in that order, including previously resolved or policy-retired
advisories. Never derive origins or counts from prose, similarity or bare IDs.

Prepare ordinary input JSON, not a registration/receipt/artifact, then invoke:

```bash
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper orchestration start standalone-disposition \
  --runs-root "<policy-root>" --run "<fresh-policy-id>" < /path/to/declared-policy.json
```

Exact initial input shape (replace placeholders from inspection; expand entries to
cover the entire inventory, or use `[]` only for an actually empty inventory):

<!-- wire-example: standalone-disposition-start -->
```json
{
  "source": {"locator":"/absolute/review-root/run.review","runId":"run.review","resultDigest":"<exact-result-sha256>"},
  "record": {
    "schemaVersion": 2,
    "source": {"locator":"/absolute/review-root/run.review","runId":"run.review","resultDigest":"<exact-result-sha256>"},
    "provenance": "DECLARED",
    "revision": {"kind":"initial"},
    "round": {"kind":"first"},
    "entries": [{"origin":"<inspection-origin-sha256>","decision":"accepted","reason":"Concrete evidence-based policy reason.","instruction":null}]
  },
  "previous": null
}
```

`decision` is `accepted`, `deferred` or `dismissed`, with a non-empty reason.

**The Fix Round (ADR-0160).** A new record is `schemaVersion: 2`; v1 records are still
read, but `start` refuses one. `round` names the Fix Round this disposition closes:
`{"kind":"first"}` for the first `/review-and-fix` pass on a branch, or
`{"kind":"later","previous":{"locator":…,"runId":…,"dispositionDigest":…}}`, naming the
previous round's published disposition (its `outcome.publication`). Every entry's
`instruction` quotes the operator's explicit word that the decision carries out, or is
`null` when the decision is the parent's own. Do not declare `convergence`: the engine
adds it when it publishes. It is `rounds`, every round's review source oldest first
(the previous disposition's recorded rounds, or only its source when it is a v1 record,
then this source), and `report`, the `inspect --convergence` report over them, computed
with Git in the repository `--repo <repository>` names on `start standalone-disposition`,
by default the directory the command runs from. The closed round is looked up and recorded
there too. That must be the repository the rounds reviewed: a round whose reviewed head it does not hold is refused, and the refusal names
the repository. The exception is a first round over a review the ledger already has, whose
amended head Git pruned ([The first round](#the-fix-review)). When that report's `advisoryDefault` is
`deferred` (every later round), an `accepted` entry with a
`null` instruction is refused, and the refusal names it. The round and the instruction
are declared: the engine records them and checks them against each other, but cannot
see the conversation. A malformed declaration is refused naming the first field at
fault, and a broken Fix Round rule is refused in the rule's own words.
Source, full advisory coverage and selected revision authenticate before destination
Run creation. The program checkpoints registered state, publishes `artifacts/disposition.json`,
checkpoints artifact-published state, records its receipt, then writes the receipt-backed
done checkpoint. `done.outcome.kind` is `standalone-disposition-published`;
read `outcome.publication` (`locator`, `runId`, `dispositionDigest`), `record` and
`receipt`. Exact repeat/resume is idempotent; conflicting bytes refuse. If interrupted,
use ordinary `resume` on that Run: exact artifact/receipt facts reconstruct progress;
a checkpoint cannot invent it. No Agent submission or user-decision action is needed.

**Correcting a disposition.** Corrections use a **fresh policy Run**, the same source and complete entries:
`record.revision = {"kind":"correction","previousDigest":"<prior-disposition-sha256>"}`
and `previous = {"locator":"/absolute/policy-root/run.prior","runId":"run.prior","dispositionDigest":"<same-prior-sha256>"}`.
The prior record must already be published for that exact source. A correction of a v2
record keeps its `round`, and the engine copies its `convergence`. No in-place edit,
automatic latest revision or branch join; explicit forks remain distinct.

**Importing a historical decision.** A present-day historical attestation uses `previous: null` and
`record.revision = {"kind":"historical-import","proseReference":"<exact-retained-reference>","prose":"<exact retained prose text>"}`.
Keep the original prose bytes/reference and explicitly map the complete advisory
inventory; the engine does not infer IDs or decisions from prose. The resulting
record is **DECLARED now**, not evidence that a historical decision was recorded then.
Missing historical policy is `historical-decision-unavailable`, not a native empty
record. An expected current record that is missing/corrupt is an error, never that
historical-absence arm. Unselected inspection does not search for policy or prove
that no published revision exists.

Inspect one exact revision together with its source:

```bash
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper orchestration inspect \
  --runs-root "<review-root>" --run "<completed-review-id>" --lineage \
  --disposition "/absolute/policy-root/run.policy" \
  --disposition-run "run.policy" --disposition-digest "<exact-disposition-sha256>"
```

All three policy flags are required together. The projection retains every selected
revision/reason and Finding decision reference; it is not new authority.

### Fix Round convergence

Each `/review-and-fix` pass on a branch is one **Fix Round**. Before triaging a
later round, ask the engine whether the rounds still converge, naming every
round's completed review Run oldest first, this one last ([ADR-0157](adr/ADR-0157-fix-rounds-stop-at-the-noise-floor.md)):

```bash
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper orchestration inspect \
  --runs-root "<review-root>" --convergence \
  --round "<first-review-id>" --round "<second-review-id>" [--repo "<repository>"]
```

Each `--round` names a Run the way `--run` does: its bare run id, or the full
path of that direct child of `--runs-root`. Git runs in the repository `--repo`
names, resolved against the working directory, or in the working directory when
it is left out ([ADR-0161](adr/ADR-0161-the-convergence-report-carries-its-weak-evidence.md)).

The read-only report (`kind: "fix-round-convergence"`) gives one row per round:
its reviewed head, its active critical count and the advisories its own roster
emitted. A later round also gets the attribution of each advisory and, unless it is
a Fix Review, its trend (`falling`, `flat` or `rising`) against the latest earlier
round that was not one. The engine blames an
advisory's line at the round's head only when the review read the head's bytes:
the sha256 the review recorded for the file equals that of the head's blob. A
line last written by a first-parent commit after the head the round is measured
from is **self-inflicted**. A Fix Review is measured from the round before it, any
other round from the latest earlier one that was no Fix Review. Any other blamed line is **earlier**. An advisory with no
line or no canonical repository path, on a file whose reviewed bytes the head
does not hold (an edit staged, unstaged or untracked at review), on a file
absent at the head, or past the file's end, is **untraceable**. `selfInflictedShare` is self-inflicted over
traceable, `null` when nothing was traceable. `criticalAttribution` counts the
surviving criticals the same way, with `inherited` for those a successor carries
on from an earlier review ([ADR-0173](adr/ADR-0173-a-later-fix-round-keeps-its-change-small.md)).
A Fix Review is a round of kind `fix-review`. It asks for criticals alone, so it
has no trend. The summary names a round's
untraceable advisories, and calls its share `mostly unmeasured` when they
outnumber the traceable ones.

`recommendation` judges the latest round. `stop-noise-floor` means no critical
survives and either its advisories did not fall (`advisories-not-falling`) or
more than half of its traceable advisories are self-inflicted
(`mostly-self-inflicted`). Every reason that held is named. A later round that
found nothing stops with `no-advisories`. `stop-fix-reviewed` means the latest
round is a Fix Review and no critical survives. Otherwise it is
`continue`, with the reason `surviving-criticals`, `first-round` or
`converging`; `converging-mostly-unmeasured` when it is converging but more of
its advisories are untraceable than traceable, so its share is mostly
unmeasured; or `falling-untraced` when the advisories fell but none could be
traced. `advisoryDefault` is `triage-on-merit` in a first round and `deferred` in
every later one, also while a critical survives. `summary` is the whole report in
one line. New reports are `schemaVersion: 2`. A `schemaVersion: 1` report in a
published disposition is still read, by the rules it was written with.

The rounds must be one branch's history: each reviewed head must descend from
the one before, and no round may be named twice. A Run that is not a completed,
authenticated Standalone Review refuses the report, as does Git output the
engine cannot read exactly. So does a broken review: a Finding on a file the
review recorded no bytes for, or a head that holds a directory or submodule
where the review read a file.

### The Fix Review

A Fix Round changes code after its review read it. A **Fix Review** reads that
change and nothing else, before the branch counts as reviewed (ADR-0166).

```bash
bun --cwd=/ "<loom>/engine/src/cli.ts" helper branch-review
```

It takes no arguments and answers for the branch as it stands, uncommitted work
included. The branch is **reviewed** (exit 0) when, for each changed file, the
latest completed review of kind `all`, `code` or `fix` that read it read exactly
its present bytes, and every critical left standing was answered. A critical is answered per file:

- by a Fix Review that names its review and had the critical's file in scope;
- by a successor that names its review, whatever its scope, because a successor
  assesses every critical it inherits;
- by an `all` or `code` review of a later head that read the critical's file
  again, or of the same head, recorded later, when a file both reviews read had
  different bytes, whether or not that file has to do with the critical.

Undoing a repair makes its files unreviewed again, although an earlier review read
those very bytes: only the latest reading of a file counts. That holds too when a
file goes back to the main branch's version, when a merge takes main's version
over the branch's, and when a reviewed repair was never committed and is discarded. Amending, resetting or rebasing does
not answer a critical either. While a file the branch changes is exactly as the
review that found it read it, the critical stands until a full review recorded
later reads those bytes and leaves none there. A second review of the same work at
the same commit answers nothing: it is a second opinion, not a repair.

A critical that names no file is answered by any Fix Review or successor that
names its review, or by later full reviews that together read again every file
its review read that is still changed.

Otherwise it exits 2 and names what is owed. A Fix Review is asked for only when
it would read every owed file; otherwise a full review is. A Fix Review reads the Runs it
names, so when one of them is gone, or more than 16 would have to be named, the
answer asks for a full review too. An owed file the branch does not change is
named in that review's `files`: a named file the change left alone is
shown whole, so its reviewers must read it. A finished review that read an unread
file but is of a kind that does not count is named, with the kinds that do.

The answer prints the start input of every review it asks for, ready to paste. It
takes a Fix Review through the preflight `start` runs, and measures every review's
files as `start` does ([read coverage](#read-coverage)). When a
Fix Review would be refused, for its size or its foundation, the answer says why
and asks for a full review instead. A change too
large for one full review is split into full reviews of the owed files, one input
per line, each for a run of its own ([how it is cut](#the-parts-of-a-large-change));
parts already read are not asked for again.
A file whose own diff is over the budget, a symlink and a submodule can be read by
no review: the answer names it and why. A file whose place a directory took is a
deleted file, and so is each file of a directory whose place a file took. Such a branch reads as reviewed only once
the change to that file is smaller or gone; merging it unread is the operator's
decision. A Fix Review's input looks like this:

<!-- wire-example: standalone-review-start -->
```json
{
  "kind": "fix",
  "files": null,
  "dryRun": false,
  "since": [{"locator":"/absolute/review-root/run.review","runId":"run.review","resultDigest":"<exact-result-sha256>"}]
}
```

- **Scope.** Everything changed since the head the reviews in `since` read. They
  must all have read one head, which must be in HEAD's history. Files that only a
  merge of the default branch brought in are left out. Each critical's file is in
  scope too, even when the change left it alone; such a file is shown whole, as
  if added, because its diff is empty. The engine derives the scope; the input
  cannot name files. The read-coverage budget is the only size limit: a large
  feature that still fits it is read by these two reviewers alone, so run a full
  review instead.
- **Reviewers.** `code-reviewer` and `silent-failure-hunter`, whatever the fix
  touches. Their packets carry a `fix-review-lens` section: the criticals the
  change had to repair, and the instruction to report criticals only.
- **Foundation.** A Fix Review vouches for the whole present file, so `start`
  refuses when the branch had already changed one of the changed files before the
  reviewed head and no recorded `all`, `code` or `fix` review, named or not, read
  it as it was there. It also refuses a named review of the branch point when the
  branch holds nothing as that review read it: it may be a review of other work.
- **Records.** Each completed review leaves one record per repository in
  `LOOM_BRANCH_REVIEW_DIR`, outside every worktree, so removing a worktree does
  not lose what was reviewed. A Fix Review still needs the Run Directories it
  names, so a review removed with its worktree owes a full review instead. When a record cannot be written the review still completes and
  stderr says `branch-review-not-recorded`; `resume` on the finished run writes it.
  A disposition started with `--repo` is recorded for that repository, and its `resume`
  takes the same `--repo`.
  A record that cannot be read makes the answer undecided (exit 1).
- **The first round.** A disposition that declares `round: {"kind":"first"}` is
  refused when this branch already closed a round before the reviewed head. The
  refusal names that round's publication. A round whose Run Directory is gone
  cannot be named, so it does not count. When the reviewed head was amended and Git
  pruned it, the branch checked out now is asked instead; if that has an earlier
  round, the refusal names its run and asks for a new review.

What it does not see: a Wave Gate's review, so a branch built by `/loom` reads as
unreviewed. A review whose head is the branch point read uncommitted work, perhaps
of another branch cut there, so it counts only while the change still holds bytes
it read. A review refuses to start on a symlink or a submodule, so a branch that
adds or changes one never reads as reviewed. Without a main branch to compare with, as in a
shallow clone, the answer is undecided (exit 1). After history is rewritten, a
critical is forgotten once its file's bytes change at all, or when it is in a file
the branch does not change; the review of the new bytes is not told of it. Records
are ordered by when they were kept, so an old review that `resume` records late
counts as a late one. Nothing outside the skill enforces the answer: neither CI nor
a merge asks for it.

### The parts of a large change

`helper branch-review` cuts a change over the budget into parts, each read in a run
of its own. It starts from path order, then moves or trades files between parts while
that brings more files together with the files they import and every part still fits
([ADR-0217](adr/ADR-0217-parts-of-a-split-review-are-cut-along-imports.md)). The cut
never makes more parts than path order, and the same change is always cut the same
way. An import between two sources counts ten times one that a test is an end of: a
`.test` or `.spec` file of TypeScript or JavaScript, or a file under src/test/java.
Test suffixes a project declares itself are not taken into account. The cut makes at
most 200 moves and trades; the answer says when it stopped there. A cut that ended
before that has no single move or trade left that helps. Several together still might, so
two files that would fit in one part can be apart.

It reads the imports of TypeScript, JavaScript, and Java under a Maven source root
(src/main/java or src/test/java). The answer says of how many files Loom may not know
every import. Files Loom reads no imports of (another language, a `.d.ts` file, or
Java outside a source root) are counted. A file is named with the reason when it does
not parse, when its tsconfig.json or jsconfig.json does not resolve, or when it
imports a name Loom cannot place. That is a relative name no file answers to, or any
other that resolves to no file of the repository through `paths` or `baseUrl` and is not
shown to come from outside: it is no module of the runtime (`fs`), has no scheme
(`node:fs`), and no `package.json` above the file declares it. Such a file is still read in full; it may only be parted from what it imports.

A declared package is taken for one from outside the repository, unless its version
starts with `workspace:`, `file:`, `link:` or `portal:`. An npm workspace declares its
own packages by a plain version, so Loom does not see those imports, and does not say so.

An import the cut could not bring into one part crosses two, and the answer does not
list it. In a very large change many do. The reviewers of a part are shown them: when
a review of kind `all`, `code` or a single lens names some of the changed files and not
all, each packet has a `crossing-imports` section
([ADR-0219](adr/ADR-0219-a-reviewer-of-a-part-is-shown-the-imports-that-leave-it.md)).
It lists the imports between the files in scope and the changed files outside, in both
directions and with the names taken, those between two sources first. It holds at most
4,000 units. It names up to five files in scope that Loom could not read in full, with
the reason. It counts the imports it leaves out, the other files that may import more
than Loom knows, and the files outside whose uncommitted changes it does not see. The
files outside are read at the packet's head revision, not in the worktree. An odd name
or path, and every reason, is quoted on one line, so the change under review can write
no line of the section.

The reviewer opens the other side where an import bears on what they judge. They owe no
answer for each import, a finding still names a file in scope, and what counts as
reviewed does not change. A review of the whole change, a Fix Review and a successor
review have no such section.

### Explicit successor review

No slash-command successor flag or automatic `previousRun` exists. When a fresh
successor review is explicitly wanted, supply the lower-level start input:

```bash
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper orchestration start standalone-review \
  --runs-root "<successor-root>" --run "<fresh-successor-id>" < /path/to/successor.json
```

<!-- wire-example: standalone-review-start -->
```json
{
  "schemaVersion": 3,
  "kind": "all",
  "files": ["src/example.ts", "tests/example.test.ts"],
  "dryRun": false,
  "successor": {
    "source": {"locator":"/absolute/review-root/run.review","runId":"run.review","resultDigest":"<exact-result-sha256>"},
    "disposition": {
      "kind": "selected-record",
      "publication": {"locator":"/absolute/policy-root/run.policy","runId":"run.policy","dispositionDigest":"<exact-disposition-sha256>"}
    }
  }
}
```

**Input rules.** The only alternate policy arm is explicit `{"kind":"historical-decision-unavailable"}`
for genuinely unavailable historical policy—not fallback after selected-record failure.
`files` must be non-empty, canonical, explicit and ordered; `dryRun` must be false.
All predecessor paths and reviewer roles must remain; scope/roster may expand, never
silently narrow. Include relevant dependencies/configuration/contracts explicitly.
Role, model and request provenance remain separate; there is no live transitive
source lane. Preflight refuses unsupported bounds/scope/roles before issuance.

**What the engine freezes.** The engine observes exact source bytes, digest/length and normalized Git executable
mode (`100644`/`100755`), or anchored-safe observed absence, before freezing both
current attempts. Absence validates every extant parent without following symlinks.
HEAD-derived commands are pinned to their captured revision. Identical porcelain-v2
HEAD/index/worktree status witnesses bracket changed-path, additions, and reviewer
selection derivation and remain stable across the final whole-scope stat/absence pass;
any disagreement rejects before authority is encoded.
Historical v1/v2 modes remain unknown (`null`); genuinely missing old source facts
stay `historical-unknown`. Missing expected current source never becomes historical
absence. Same HEAD is not byte equality; different HEAD is not repair. Deleted or
renamed files keep the original Finding location and must not disappear from scope.

**What reviewers return.** Execute only returned requests, then `resume` as usual. Every current reviewer
assesses **all** inherited origins exactly once in issued order: active, refuted,
resolved and policy-retired. V3 final JSON contains `schemaVersion:3`,
`kind:"standalone-successor-review"`, issued `lineageDigest`/`snapshotDigest`,
`priorAssessments` and `findings` entries shaped as `{draft,relation}`. New drafts
retain the Reviewer Protocol v2 evidence fields; relations are `independent` or `distinct-related` with an
exact prior origin and distinction. Reviewers never mint IDs or rewrite old claims.

**The assessment roster.** A reviewer cannot compute the digests a v3 payload carries,
so every successor packet has a `standalone-assessment-roster` section between
`standalone-lineage` and the frozen schema. It gives `lineageDigest`, `snapshotDigest`,
the `repairablePaths` a `repaired` change may name, and one `priors` row per inherited
origin in issued order. Each row holds the `origin` to copy, the original Finding, its
`standing` (`active`, or `retired` when dismissed, refuted or resolved), the `decisions`
a `retained` or `reopen` assessment may cite by `reference`, and the `verdicts` admission
accepts. A retired prior is never `still-present` or `repaired`; it is `retained`,
`reopen` or `not-assessable`. Admission judges every assessment against the same rows.
A refusal names the row's index, origin, standing, the verdict given, the verdicts the
row allows and its citable references, and the retry carries that text. It stays within
2048 UTF-8 bytes: it never repeats the Finding's claim, echoes at most 128 characters of
what the reviewer wrote, and lists at most eight references, counting the rest. Every reviewer
agent file shows the v3 shape and an example in its stamped wire contract
(`references/reviewer-wire/wire-contract.md`), generated from the executable schema. The
wire contract, the successor spawn task and the successor retry state the roster rule in
one wording (`STANDALONE_SUCCESSOR_ROSTER_RULE`).

**Resolving an inherited Finding.** Resolution requires every expected reviewer to say `repaired`, give a reason and
identify a relevant scoped implementation change against the same frozen snapshot.
Known unchanged input cannot justify repair; unknown historical comparison is
retained as unknown, not an observed change. `still-present` or `not-assessable`
is valid evidence that prevents resolution; missing/duplicate/reordered/foreign or
malformed rows refuse the entire response. Semantic rejection gets only attempt 2;
infrastructure unavailability stays on the same attempt. No synthetic Finding.
Repair-Checked, passing tests, hashes and formally phrased assertions are not
semantic proof or automatic resolution.

**Retained and reopened decisions.** `retained` names an exact prior decision digest. `reopen` supplies the exact prior
decision/refutation/resolution reference plus full new evidence, changed conditions
or contradiction of the old reason, current applicability and evidence limits.
Only **new criticals and explicit critical reopening** reach a fresh full bound
Refutation Panel under the unchanged strict-majority rule. Already-upheld unchanged
criticals stay active without a second panel. Original IDs, per-role ordinal
high-water across retired history, assertion/severity/evidence, old votes/reasons
and all generations remain. Advisory reopening never promotes severity; changed
parent policy needs a later disposition publication. There is no parent critical
override, similarity merge, multi-predecessor reconciliation or review reuse.
Do not add another reviewer roster merely because remediation/rerun occurred.

### Native delivery, replay and remediation

**Capture.** Claude and Pi capture exact correlated final bytes and durable
`raw-transcript-captured` receipts at the native boundary. Missing/foreign receipts
refuse; replay cannot manufacture provenance from raw files. If the native raw write
succeeded but receipt recording failed, the current capture boundary can reconcile
only a newly delivered **same native final** at the same semantic attempt. It must
match the immutable write-ahead observation (request/context/correlator/payload origin)
and exact already-written bytes. Missing observation, changed identity/bytes, a
rejection or any existing/contradictory receipt refuses; ordinary already-receipted
duplicates remain refused. Resume/replay alone cannot synthesize this recovery, and
no additional Agent roster or semantic attempt is authorized. Retain the failure
evidence; never hand-write an observation or receipt. Missing expected Run metadata
is not recreated by native reads. Pi adds current-session process witnesses:
the first exact standalone spawn binding selects the current Run for the root before
capture, rejection never falls back, acceptance is idempotent and retires older
witnesses, and shutdown prunes the session.

**Reading the packet.** Issued `LOOM_CONTEXT_READ_COMMAND` selects v3 with `--purpose standalone-successor`.
Use bounded `--section`, `--file`, `--offset`/`--limit` pages, and explicit
`--archive LABEL --archive-purpose v1-v2|standalone-successor` for predecessor packets.
Fresh references retain exact original published packet bytes/path/length/digest;
original files remain mandatory. Earlier frozen gzip encoding remains readable
without recompression equality. Refutation verifiers have Read, not Bash, and receive
a packet-bound `LOOM_CONTEXT_VIEW_PATH`; views are rechecked at delivery/capture,
not result authority. See [native context instructions](standalone-successor-context.md).

```bash
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper orchestration inspect \
  --runs-root "<successor-root>" --run "<successor-id>" --replay
```

**Replay.** Read-only replay returns `{"kind":"standalone-evidence-replay","digest":"...","json":"..."}`
from exact registered CLI/native capture receipts, without trusting or rewriting
that Run's result/checkpoint. It is not publication: normal source authentication
also compares actual root `result.json` and its exact publication receipt.
Human `inspect` derives **new vs inherited**, current dispositions and critical
coverage from the canonical v3 result, never from parent arithmetic or panel counts.
`--json` keeps the general inspection shape; `--lineage` is the complete source/policy
projection. Neither results nor current origins contain their own result digest:
current origins bind issued Run/request/transcript/ordinal; enclosing publication
supplies result identity downstream. Contexts bind prepared lineage, not a future
registration digest or future policy record.

**Remediation after a successor review.** Remediation consumes actual active `surviving_critical_findings`, never just new/panel work.
Any limited current critical coverage blocks before checks/candidate/installable
authority, even with zero active criticals. Full-coverage zero-critical sources use
explicit `defectFamily:{"kind":"not-required"}`. V3 retains the entire byte-exact
source JSON/digest, origins and histories through schema-2 remediation; no fabricated
v2 source. Fixed operator checks, fresh reports, candidate bytes/modes, literal
staging and guarded exact-index installation are unchanged. Remediation does not rewrite
source resolution status.

### Resource and compatibility boundaries

| Boundary | Limit |
|---|---:|
| Source regular file / aggregate raw bytes / paths | 512 KiB / 2 MiB / 4096 |
| Prepared lineage + current source + predecessor-section payload | 4 MiB before packet byte arrays |
| Canonical serialized successor packet | 16 MiB exact pre-issuance ceiling |
| Retained predecessor-section payload | 2 MiB, at most 15 sections |
| Exact predecessor packet observations | 64 MiB, charged to carried traversal allowance |
| Individual retained context/registration/result/source read; start/submit stdin | 16 MiB |
| Predecessor traversal | 64 Runs, cycle refusal; 64 MiB carried primary/artifact observations |
| Origins / decisions per origin / retained review generations | 4096 / 64 / 64 |
| Disposition revision chain / retained import prose | 64 revisions / 65,536 UTF-8 bytes |
| Reviewer response / nesting / new drafts / prior rows | 1 MiB / 32 / 128 / 4096 |
| Issued schema budgets (v2 / v3) | 12 KiB / 16 KiB |
| Current reader packet / one archive expansion | 16 MiB / 16 MiB |
| Reader page / index / encoded output | 4096 UTF-16 units / 32 entries / 48 KiB |
| Current Claude transcript before decoding | 16 MiB |
| Current Pi decoded transcript before adapter copying | 16 MiB text/key bytes, 65,536 values, depth 32 |
| Current panel readable view | 16 MiB; 4096 UTF-16-unit display lines, never split inside a Unicode surrogate pair |

Request reads also cap at 16 KiB/128 entries; captured slots at 128 with bounded
per-slot enumeration. Native write-ahead observations cap at 16 KiB and are inert
evidence, not capture receipts or replay authority. CLI submit and retained raw
capture reads cap at 16 MiB; semantic admission still caps at 1 MiB. Disposition traversal has a separate 64 MiB read allowance.
These simultaneous limits do not promise that all maxima fit together. Refuse,
never truncate. They are **not** an all-reads cumulative, whole-Run or whole-process
heap bound; JSON, byte arrays, repeated authenticated reads and native input can
allocate more. Legacy reader ceiling remains 128 MiB; the remediation report and journal budgets
([Enrolling a critical-repair check](verification.md#enrolling-a-critical-repair-check)) are unchanged.

Independent standalone and Wave issuance are both v6 ([ADR-0182](adr/ADR-0182-a-reviewers-citation-is-typed-and-checked-at-admission.md)). A successor review stays v3, whose references are free text; it carries a v6 Finding as its predecessor recorded it. V1/v2 initial publication,
outstanding attempt 1, new attempt 2, already-published attempt-2 recovery and exact
packet/result/receipt history remain under their issued contracts.

## Decompose is blocked on the plan design review

A decompose spawn is refused with `plan-design-review (<plan> has no accepted design review: ...)` or `plan-design-review (<plan> changed after its design review was accepted: reviewed sha256 <a>, now <b>; ...)`. The State File's `plan_design_review` is `required`, or `accepted` for bytes the plan no longer has ([ADR-0070](adr/ADR-0070-the-plan-design-review-gates-decompose.md)).

**Open it.** From the repository root, run a Standalone Review of kind `plan-design` whose `files` is exactly the plan, drive it to `done`, publish a disposition if it has advisories ([above](#immediate-advisory-publication)), then:

```bash
bun --cwd=/ "$LOOM_DIR/engine/src/cli.ts" helper accept-plan-design-review \
  --runs-root "<review-root>" --run "<completed-review-id>" \
  [--disposition "<absolute disposition Run directory>" --disposition-run "<its Run id>" --disposition-digest "<its disposition sha256>"]
```

The full sequence is the [`/loom` Phase 3.6 runbook](../references/loom/plan-design-review-runbook.md). The helper reads the plan this State File names and everything else from the authenticated Run Directory; it takes no claim from the caller beyond which Run and which disposition to read.

**What a refusal means.** Every refusal starts `accept-plan-design-review:` and names one cause:

| Message says | Do |
| --- | --- |
| the review's kind is not exactly `["plan-design"]` | Start a `plan-design` review. A `types` or `architecture` review of the plan is not one. |
| the frozen scope is not exactly the plan | Start the review with `files` naming only the plan, from the repository root. |
| the review ran without a reviewer, or without the read obligation | Start a fresh `plan-design` review. |
| the plan changed after it was reviewed | Start a fresh review of the edited plan. |
| N critical finding(s) survived refutation | Edit the plan to resolve them, then start a fresh review. There is no override and no successor review. |
| N advisory finding(s) have no published disposition | Publish a `standalone-disposition` for this review and pass the three `--disposition*` flags. |
| the named disposition is not a published disposition of this review | Pass the disposition published against this exact review result. |

**Not doing the review.** `init-state --skip-plan-design-review` records `{"status":"not-required","reason":"skipped"}` when the orchestration starts. There is no flag that skips it later. A State File initialized before the gate existed has no `plan_design_review` field and is not gated; running the review and the helper on it records `accepted` and turns the digest binding on.

**Population asks it too.** `populate-task-graph` refuses first population (a graph still in `decompose`) with `populate-task-graph: TaskGraph population requires plan-design-review (...)`, the same requirement the decompose spawn names, so a payload written by hand is held to it as well. Open it the same way.

**The plan moved during acceptance.** `accept-plan-design-review` re-hashes the plan under the State File lock. If the plan was edited after the review was judged it refuses with `the plan changed while its review was being accepted`; if the graph was re-pointed at another plan it refuses with `the task graph names a different plan than the one judged`. Run the helper again; an edited plan needs a fresh review.

**Known limits.** Execute is not gated: neither an execute spawn nor re-population in execute asks the gate. The record is not re-proved against the Run Directory after acceptance.

## Remediation and Git safety

`/review-and-fix` must use the registered remediation program. Standalone remediation itself does **not** require a feature TaskGraph. Every new start is schema v2 and requires `defectFamily`, even when the source review has zero surviving criticals. Use the canonical Skill runbook for the complete input shape; do not hand-write a registration, checkpoint, event, or result.

Before creating or claiming the requested Run Directory, start preflight authenticates the completed source review and its published result, parses complete critical-Finding accounting, selects any required operator checks, captures the candidate baseline, and looks up the [Change Gate](verification.md#the-change-gate) receipt for it. Invalid input returns an ordinary start error and creates **no run**. Once preflight succeeds, the engine creates and registers the run; any later process/report failure, candidate drift, path audit failure, or installation refusal returns a durable `blocked` action for that registered run. Do not describe these two cases as the same recovery state.

**The Change Gate receipt** ([ADR-0163](adr/ADR-0163-a-remediation-installs-only-what-the-change-gate-judged.md)). Run `helper change-check --base HEAD` after the last edit and before `start`, with `--fix` when a critical is repaired. `start` computes the digest of everything that differs from HEAD and takes the newest receipt with that digest, whatever mode it ran in; any edit in between needs a new gate run. For a repaired critical that newest receipt must be a `--fix` one, and the repair must still be uncommitted. Every step must have passed or not been owed. The optional input field `changeGateExceptions` excepts a step by name, for example `[{"step":"mutation","reason":"The surviving mutant is equivalent: both branches return the same value."}]`.

An exception covers an undecided step, or a failed `mutation` or `fix-proof`. It never covers a failed lint, typecheck or affected test, and one for a step that passed or was not owed is refused. The registration keeps the receipt's identity and the exceptions.

The program rejects:

- a missing, duplicate, foreign, advisory, or refuted Finding ID in critical accounting;
- unresolved or out-of-scope critical/sibling dispositions (valid declarations, but installation blockers);
- dirty paths absent from review scope and explicit support paths;
- Loom state, review, panel, and Run Directory evidence;
- unrelated pre-staged work;
- symlinks or non-canonical repository-relative paths at authority boundaries;
- staged sets that differ from the audited set;
- selected checks without a fresh required-file JUnit/Vitest report containing at least one executed and zero failed tests;
- candidate byte, mode, path-roster, HEAD, or index drift through execution and installation.

A failed check or changed candidate is immutable evidence for that run; start a fresh remediation run after correcting the cause. Removing unrelated dirty/staged state also changes the registered candidate, so it requires a fresh run rather than reuse of the old registration. A registered blocked run may be resumed idempotently for diagnosis or after a transient external condition only when source, registration, and candidate authority remain byte-identical. If remediation itself needs an omitted support path, the immutable registration cannot gain it: start a fresh run that names it and retain/abandon the older run as evidence.

The engine stages into a temporary index with literal path semantics, verifies that index, and installs it under the real index lock only after an opaque installable Defect-Family Assessment exists. In the external schema-v2 `done` action, `outcome.kind` is `remediation-installed`, `outcome.installation` is the actual receipt returned by the Git adapter, and `outcome.defectFamilyAssessment` is the authenticated assessment. Read that action; never construct it. For zero surviving criticals, the assessment status is `not-required`; for critical repairs it is `repair-checked`. Neither means proven defect-family closure or a `ResolvedFinding`. Commit only after this `done` action. Never hand-stage, and never force-push.

A Declared Repair Group does not replace or mint Finding IDs. Compatible sibling reuse across distinct groups is allowed; duplicate sibling paths inside one group or conflicting cross-group statuses are rejected. `repair-checked` means the repaired-state checks were engine-observed on unchanged candidate bytes. It does not prove the declared family, root cause, invariant, sibling completeness, or Historical RED, and it is not `ResolvedFinding` status. An operator-owned fixed command can still fabricate a syntactically valid new report; structured fresh engine observations are not semantic proof.

Completed schema-v1 remediation runs remain read-only and inspect as `done — historical P3 assessment unknown`; their external assessment is `historical-unknown`. Reading/resuming that history returns the existing receipt, never reinstalls the index or grants current installation authority. An unfinished schema-v1 run is blocked and must be replaced by a fresh schema-v2 run. Missing v2 fields never fall back to v1. The source Standalone Review Run retains its own schema and immutable publication; versioning remediation does not rewrite or invalidate that source history.

Completed-v2 replay parses both checkpoint audit-path arrays before assessing retained observations. Missing or malformed arrays produce `remediation checkpoint audit paths are missing or malformed`, not invented empty-path evidence. If installation succeeds but checkpoint recording fails, preserve the explicit installed-index diagnostic and actual receipt: that failure does not mean rollback or “nothing was installed.” Do not hand-repair the checkpoint or reinstall from its prose; use read-only inspection and retain the interrupted evidence.

**Runtime selection:** the [standalone lineage](#standalone-lineage) rule applies here too. Every mutating CLI must present the exact Runtime Revision admitted by the loaded extension; revision skew fails closed and must never be bypassed by unsetting admission variables. Use matching-runtime disposable fixtures for feature-checkout mutation experiments. Do not retrofit newly available records into an already-issued source review. Reviewer source version does not select remediation version: the remediation schema-2 command, report and install policy remains separate. Development checks are not registered installation receipts.

## Archived protocol material

History kept for audit. Nothing in this section is an operating instruction.

**Historical goldens.** The two completed historical goldens retain **90 exact logical files,
20,250,407 bytes**, in two lossless gzip packs totaling **3,395,759 bytes**.
Every decoded path/length/hash is independently checked against the unchanged
original inventory. No receipt is newly authored and original anchoring metadata
is untouched. Production pure parsers replay those bytes through in-memory
resolvers: semantic/result-byte compatibility, **not relocated native filesystem
admission**. Separate legitimate disposable fixtures exercise both native adapters,
publication/reload/witness replay and actual remediation repair-check/index installation.
Scripted basis is not a real product defect or semantic proof.

**Reviewer Protocol v2 implementation evidence.** The early inherited checkout-cwd CLI calls and mismatched fixture handshakes of that
implementation are not positive native evidence. Corrected tests use disposable cwd and explicit
matching child-only runtime identity with `PI_CODING_AGENT:true`; final native and remediation
checks use the actual source loader and guarded fixture installation. The bounded
scheduler-only yield in `machine-purity.test.ts` changes no audit assertion or
capability grant. The normal root verify process-environment policy is unchanged
and is not substituted for independently admitted native evidence.

**The schema-2 reviewer guidance archive.** The former references/reviewer-protocol-v2/ directory held exact copies of the seven reviewer agents, the verifier and the generated wire fragment as they were at commit `96153edc3dd755b4ac648ed48920b6670753c5a6`. Nothing in the engine, Pi extension, scripts or hooks read it, so it is not kept in the tree. A schema-2 request is governed by its own packet's frozen schema and rubric. To reproduce a file, run `git show 96153edc3dd755b4ac648ed48920b6670753c5a6:<path>` with a path from this list and compare its SHA-256:

```text
e3523e36f18751a9762b94409a63e4bb7a9b06aa8c6f89cd8f223f37a0d6f482  agents/architecture-tech-lead.md
9c20d01da79ee344d7801149f79c8a560366c7610d01b15fa5c375873f172850  agents/code-reviewer.md
5b5deeaaf2850aae24c9b29ee4df790c9e836a1a8e8ac294aee0c53f3003f821  agents/code-simplifier.md
cabf2206cbace0107ead4eba4d002fc1f2ca08d4d095fd4007eeb67057ff79a9  agents/comment-analyzer.md
4da60144489ff12f8c49a9788e13663e33d8c3b322d5af49e85415cb0194c834  agents/pr-test-analyzer.md
e4bfbece88d39c675cb99dede874c237d2a2480e8c8035448273ae53b7875a43  agents/silent-failure-hunter.md
7620a4596cd96175a93adbd38432e52ab6dd233dcd93e303329cf9cfea69a6ce  agents/type-design-analyzer.md
7fc7c28ea029ffaf9760423df98aff82eadb49235bc48320c6c2d3ff91bf75e6  agents/_shared/wire-contract.md
5e1e1f1383ece0f189186c8f232ebeebd15bb61b244394b1b206628488594ff0  agents/review-verifier-agent.md
```

The schema-1 archive, `references/reviewer-protocol-v1/`, stays: the engine names its files in every schema-1 reviewer task and refuses to issue one without them.
