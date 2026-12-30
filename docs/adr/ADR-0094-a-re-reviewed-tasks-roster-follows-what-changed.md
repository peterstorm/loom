# ADR-0094: A re-reviewed Task's roster follows what changed

## Status
Accepted (2026-11-18). Extends ADR-0091 (a fresh Wave Gate carries unchanged Tasks' accepted reviews): a reviewed Task that does not carry is issued only the reviewers its change needs. Issue #213, Cause 5 (PR b).

## Context
ADR-0091 stopped a fresh Wave Gate from re-reviewing unchanged Tasks. A Task that did change was still issued its whole derived roster: five or six reviewers for a one-line doc-comment fix, or for a new test case. In the #213 advisory round the one changed Task still cost five reviewer requests where a comment change needs one.

The engine already holds what it needs to judge the change. The last accepted review names its run, Review Packet and reviewed head (`accepted_review_authority`), and that run's Review Packets carry the exact bytes the reviewers saw (the `wave-frozen-source` section), with the Task context they were shown. But reopening a Task cleared the acceptance (`invalidateTaskReview`, `returnToRevalidation`), so the next start had nothing to compare against.

## Options Considered

1. **Keep the full roster for every changed Task**
   - Pros: nothing to classify, nothing to trust.
   - Cons: the cost of #213 for every small fix.

2. **Let the operator name the roster**
   - Pros: no classifier.
   - Cons: an operator choice is not evidence; nothing would stop a code change being reviewed by `comment-analyzer` alone.

3. **Classify the change against the last accepted review's frozen bytes, and freeze the selection into the registration**
   - Pros: the decision is a pure function of protected and frozen evidence, replayed exactly; anything in doubt is a full review.
   - Cons: a new optional field on the Task, the Review Run, the acceptance, the resolution and the registration; a conservative comment lexer.

## Decision
**Option 3.**

- **Review Basis.** A Task's basis is its current-protocol accepted review, or, once a reopening cleared that, the `review_basis` the reopening kept (`invalidateTaskReview`, `returnToRevalidation`). A new acceptance supersedes and clears the kept basis, and the State File refuses a `review_basis` beside an `accepted_review_authority`, so a stale basis never stands beside a live acceptance. `review_basis` is optional and parsed at the State File boundary, so a State File without it loads byte-identically. A legacy acceptance is no basis. core/review-narrowing.ts owns the basis's two spellings (the registration's `ReviewBasisAuthority`, the State File's `ReviewBasisReference`) and the only conversions between them.
- **The shell reads the basis, the core judges it.** One pure predicate, `basisReadOf`, decides which Tasks a start consults: not carried, not `--fresh-review`, no unsettled Review Run, and holding a basis. The shell reads exactly those Tasks' basis packets: it opens the basis run's Run Directory, reads that Task's Review Packets (`packetId` of the basis) and hands the pure planner their frozen source, Task context and owner-map and contract-surface sections. The core proves the frozen source is the basis's: same Task, same scope, `workspaceHeadSha` equal to the accepted `head_sha`. A missing, unreadable or mismatched basis means the full roster.
- **Change Class.** `classifyReviewChange(before, after)` (core/review-change.ts) returns `unchanged`, `scope-changed` (a path added or removed), `context-changed` (description, agent, plan context, Requirement anchors and contributions, declared files, plan file, owner map or contract surface differ, or a section was not observable in the basis) or the set of classes among `comment`, `doc`, `test` and `code`. Per changed file: a test file by the frozen Test-File Classification (engine default when none is frozen) is `test`; a Markdown, reStructuredText, AsciiDoc or text file is `doc`; a TypeScript, JavaScript or Java file whose comment-stripped form is unchanged is `comment`; anything else, including binary files and created or deleted files, is `code`.
- **Comment-only is conservative.** The comment lexer (core/comment-lexer.ts) reads C-family comments, strings, template literals and regular expressions, and keeps a line break where a block comment held one. It returns no stripped form, so the file counts as code, for:
  - a line terminator it does not read: a lone carriage return, U+2028 or U+2029. JavaScript ends a line comment at each; Java does not. CRLF is read as one line break;
  - an unterminated literal;
  - a quote inside a regular expression;
  - a backslash outside a literal;
  - a comment on a line where it took a `/` for division;
  - a `#!` that is not at the very start, also after a byte-order mark.

  A `#!` line at the very start is kept as it is written, so another interpreter line counts as code. JSX and TSX, where `//` can be text, are not read. Stripping is idempotent. A property test holds it to the TypeScript parser: a source that parser reads without a syntax error has the same non-trivia tokens as its stripped form, with the same line breaks between them. So when the source before and the source after both parse, a comment-only verdict never hides a token change. A source with a syntax error has no token stream to compare with: the parser's error recovery can read a comment, or the slash that opens it, as part of a literal, where the lexer still removes it (loom#338).
- **Role table** (`selectReviewRoles`, returning a tagged `whole` or `narrowed` selection):
  - no basis, unchanged, scope change, context change or any code → the full derived roster;
  - comment-only or doc-only → `comment-analyzer`;
  - test-only → `code-reviewer` and `pr-test-analyzer`;
  - a mix → the union;
  - always the owner of every prior Finding the run is issued whose owner is on the derived roster;
  - `architecture-tech-lead` is issued with the full roster, for a code change or a context change. An owner-map or contract-surface change is a context change, not a code change, and gets the full roster. Otherwise it is issued only as the owner of an issued prior Finding;
  - roster order is kept, so each role keeps its slot index. A selection covering the whole roster is the whole roster.
- **Frozen into the registration.** `narrowedReviews` lists each narrowed Task with its issued roles (the branded `NarrowedWaveReviewRoster` the parser proves), the derived roster it was narrowed from, its change classes, its basis and the head of the files it was decided over. Absent when nothing narrowed, so such a registration is byte-identical to before. The start's report and its registration are both read from one plan (`planReviewRoles` → `narrowedReviewsOf`), so they cannot disagree. A restart's replacement inherits it from the run it replaces while the plan and the Task's files are unchanged (see the amendments), and a registration differing only in it is a different restart registration. A carried Task (ADR-0091) is planned first and is never narrowed. The batch epoch commits to it.
- **The locked registration install reads the narrowing from the registration** (`installWaveGateRegistration(state, active, program)`, `StateManager.registerActiveWaveGate(active, program)`), so it cannot be skipped by omission. It refuses a narrowed Task that no longer holds its basis, or whose derived roster is no longer the one the narrowing was decided from.
- **One issued review.** `IssuedWaveReviewRoster` widens `WaveReviewRoster` deliberately: a derived roster, or a `NarrowedWaveReviewRoster`, a branded proper subsequence (`narrowsRoster`, core/review-narrowing.ts) minted only by `narrowedWaveReviewRoster` and `parseNarrowedWaveReviewRoster`. `issuedTaskReview(derived, issuance)` is the one accessor, tagged:
  - `whole`;
  - `narrowed`, with its narrowing;
  - `widened`: a registered or recorded narrowing no longer fits the derived roster, so the Task is issued the whole roster.

  The issuance is `registeredIssuance` (registration) or `runIssuance` (an installed run's recorded narrowing over its roster). Issuance, the locked install, retries, slot membership, the restart carry, completion verification and the completed-protocol replay all compare against it. A widened Task is never silent: batch install writes a `wave-gate-narrowing-widened` line on stderr (`widenedNarrowings`). The Subject Digest keeps the derived roster.
- **The Review Run and its acceptance record the narrowing** (`narrowing: {from, change, basis}`), so a later run cannot mistake a narrowed acceptance for a full-roster review. A narrowed acceptance carries (ADR-0091) like any other: its basis chain ends in a full review.
- **Retirement.** In a narrowed run a prior Finding retires only when its owner voted to retire it. A Finding whose owner is on no roster carries forward. Batch preparation refuses a narrowed batch that would issue a prior Finding whose owner is on the derived roster but not issued, since that Finding could never retire in the run. Its resolution records `narrowed_from`, and the stored-resolution validator applies the same rule.
- **The start reports the roster.** `wave-gate-start-roster` on stderr names each reviewed Task's roster and why: carried, full (with the reason) or narrowed (with the review the registration freezes). Reviewed files that were never observed (`workspace-unobserved`) and an observation that was refused (`workspace-rejected`, with the refusal) are two reasons, as they are in the carry (amended 2026-12-30). The line is written to stderr and stored nowhere, so no older engine reads the second one.

## Consequences

**Positive:**
- A doc-comment fix is reviewed by one reviewer, a new test by two.
- The selection is replay-exact: the registration and epoch hold it, and every consumer reads it through one function.

**Negative:**
- A basis whose packets did not include `code-reviewer` (owner map) or `type-design-analyzer` (contract surface) cannot show that section, so the next change after such a narrowed review is reviewed in full unless the basis roster was the base five.
- Only TypeScript, JavaScript and Java comments are recognised; a comment change in another language is reviewed in full.
- A Task reopened before this change has no `review_basis` and is reviewed in full once.

## Amendment (2026-12-27): a narrowing rests on the plan its Review Basis read (#237)

**Problem.** The change classifier compared the plan's path. Once ADR-0091 sealed acceptances to the plan's bytes, a plan edit refused a Task its carry, yet the same Task could still be issued a narrowed roster over a comment-only fix. Its new acceptance would then be sealed to a plan that the reviewers it left out never read, and the next gate would carry it.

**Decision.** A narrowing asks the same question as a carry, through the same function (`planChangeSince`, core/review-subject.ts): is the plan the Review Basis was sealed to the plan as it stands?

- **At the start**, a basis sealed to another plan, or never sealed to one, gets the full derived roster. The start reports it with reason `plan` and the change, not as `context-changed`: the plan moved, not the Task. This holds for a live acceptance and for the `review_basis` a reopening kept, which stores the acceptance whole, its seal included.
- **At the batch install**, a narrowed Task whose basis is not sealed to the plan the packets name is refused (`narrowedInstallProblem`), and the run is blocked until the plan is restored or the run abandoned. The registration install cannot ask this, because it observes no document and no file.
- **At a restart**, the replacement inherits a narrowed review only while both the Task's Review Basis and any Review Run issued under it are sealed to the current plan. Any other narrowed Task is issued its full derived roster.

**Cost.** After a plan edit, a comment-only fix costs the full roster once. So does a Task whose basis was recorded before reviews were sealed to the plan.

## Amendment (2026-12-27): a narrowing rests on the files it was decided over (#551)

**Problem.** A start chooses a narrowed roster by classifying the Task's files as they are at that moment, but the registration did not record which files those were. When they changed later, the narrowed roster stayed: at a restart, and between a start and its first batch install. A Task narrowed over a comment change could then have a code change reviewed by `comment-analyzer` alone. Neither the batch epoch nor the reviewed head stopped it, because both are taken from the files as they are when the batch is prepared.

**Decision.** Each entry of `narrowedReviews` records `judgedHeadSha`, the head of the reviewed files its reviewers were chosen for. One function, `narrowingLapse` (core/review-narrowing.ts), decides whether a narrowing still holds: the plan is the one its basis and its Review Run read (the amendment above), and the Task's files are those of `judgedHeadSha`.

- **At a restart**, a narrowed review that no longer holds is dropped, and the Task is issued its full derived roster. The accepted slots of its narrowed run do not cover that roster, so the restart names the lapse as why they did not carry (`narrowing-lapsed`: the plan, the files, or a registration that does not record them), not a drift in roster. Slots whose own run was never sealed to a plan are still reported as that. The roster is not chosen again there: that needs the basis run's packets, which only a start reads, and a restart is rare. An operator who wants a narrowed roster over the new files abandons the run and starts again.
- **At the first batch install**, it is refused and the run is blocked until the files are restored or the run is abandoned. A new start then chooses again over the current files. The install does not widen the roster itself: the registration has frozen it, and slot membership, retries, completion and replay all read it from there, so a widening known only to the install would make them disagree.
- **An installed run** is left alone: its reviewers are already out, and its reviewed head binds them to the files they were given.

**Older registrations.** One without `judgedHeadSha` still parses, and its absence is never read as "unchanged". A restart issues the Task in full. A first install is refused, and only abandoning the run and starting again clears it. This affects only a run registered by the earlier engine that had not yet installed its first batch.

**Cost.** Any change to a narrowed Task's reviewed files, another comment fix included, costs the full roster at a restart, or a new start before the first install.
