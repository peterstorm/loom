# ADR-0182: A reviewer's citation is typed, and checked at admission

## Status
Accepted (2026-12-25). Part of loom#331 (A4, A10). Amends ADR-0009 (independent standalone reviews issue v6) and
ADR-0128 (Wave reviews issue v6). Keeps ADR-0128's rule that a prior closes only on an admitted answer. Amended by
ADR-0206.

## Context
Two places let a reviewer's prose decide something the engine could not check.

- **A prior Finding's verdict (A4).** A dissenting `still_present` counted only when its reason happened to match
  `file.ext:line`. A dissent without one was dropped in silence, and an invented path counted as much as a real one.
  `resolved_by_remediation`, which retires a critical, needed no evidence at all.
- **A finding's references (A10).** `evidence.reference` and `violatedContract.reference` were free text, so nobody
  could check that the place or the rule existed.

The engine holds what it needs to check both. A Wave or fresh standalone packet carries the frozen bytes of its
whole scope, and a Wave registration parses the specification into a Spec Index.

## Options Considered

1. **Tighten the prose rule.** Rejected: a better pattern still reads prose, and still weighs a citation instead of
   refusing it.
2. **Check the citation, and give one that fails less weight.** Rejected: the reviewer is never told, and the vote it
   meant to cast is lost.
3. **Type the citation and refuse one that does not hold (chosen).** The reviewer has a retry in which to correct it.

## Decision

**A citation is a typed value the engine checks against what it issued. One that does not hold refuses the payload,
naming the finding and the citation, and never counts with less weight.**

- **Reviewer Protocol v6.** One descriptor, `REVIEWER_PROTOCOL_V6`, with an arm for a Wave review and an arm for an
  independent standalone review. A request is issued only its own arm, and its Context Packet names it in a typed
  `review` field: a Wave review with its prior roster, or a standalone review. The Wave arm keeps v5's keyed roster.
  Every new Wave Gate, every restart and every fresh standalone review registers it. Versions 1 to 5 keep their bytes and
  digests, and a run registered under one finishes under it.
- **A verdict is a discriminated union.** `resolved_by_remediation` requires a non-empty `fixedAt`, and
  `still_present` a non-empty `counterEvidence`. Both keep `reason`. The issued schema says `minItems: 1`, so an empty
  list is refused by a harness that checks the schema too.
- **The forms.** Each is one arm, with its own check in `citationDefects` (`core/review-citation.ts`):

  | Form | Where | Admitted when |
  | --- | --- | --- |
  | `line {file, line}` | everywhere | the file is in the scope, exists in the frozen bytes, and has that line |
  | `absent-file {file}` | verdicts, evidence | the file is in the scope and the frozen bytes say it does not exist |
  | `removed-code {file, text}` | `fixedAt` | the file is in the scope and no longer contains the text |
  | `outside-scope {file, line}` | everywhere | in a finding: the file is not in the scope; in a verdict: it is the prior Finding's own file, and the frozen source has no entry for it |
  | `document {file, section}` | the violated contract | in the scope: the file is Markdown and has the heading; outside it: the path is canonical |
  | `requirement {id}` | the violated contract | the ID is one the request was issued, or no list was issued |
  | `unanchored {source}` | the violated contract | always |

- **Text is compared as a reader sees it.** A heading is an ATX heading of a Markdown file, and a `#` line inside a
  fenced code block is none. A byte order mark is no part of the first line. `removed-code` compares the file and the cited text with every line ending as one
  newline, so code copied from a CRLF file is still found in it. The text may not be only whitespace.
- **A fix by deletion has its own forms.** No line exists to cite, so `absent-file` states a deleted file and
  `removed-code` deleted code. Neither asks for an invented line.
- **Absence is observed, never inferred.** `absent-file` holds only when the snapshot looked for the file and recorded
  that it does not exist. A directory in the scope is frozen as the files Git sees in it, so a path under it without an
  entry can be deleted, ignored by Git or invented, and every form that is verified refuses it. A verdict on a Finding
  that names such a path cites it as `outside-scope`, whose place the engine does not claim to have verified.
- **Outside the scope.** A finding's reference may name any file, because a contract or a caller can live anywhere
  in the repository. A verdict may not: it decides whether a Finding retires. The one exception is the file the prior
  Finding itself names. A Task's scope is its declared and changed files, and both can change between two reviews,
  so an issued prior can name a file the scope no longer holds. The request's schema and the reviewer's instructions
  state this limit beside the two verdict fields.
- **A refusal advises only what the field admits.** `removed-code` is a form of `fixedAt` alone and a violated contract
  takes no `absent-file`, so the text never sends the one retry to a form that would be refused again.
- **The one untyped form is `unanchored`.** A finding can violate a language, library or protocol rule, or the issued
  Task description, and none of these has a file or an ID.
- **The IDs are issued.** A v6 Wave packet carries a `citable-requirements` section, the Spec Index's own IDs, and
  admission reads the same section. A reviewer copies an ID from it (as in ADR-0078). When no specification could be
  indexed the packet has no such section, and an ID is then checked for its form only.
- **The refusal is typed.** `InvalidCitations` is an arm of `ReviewerProtocolFailure` with the code
  `invalid-citation`. It carries every defect as data: the finding, the field and the index, from which the pointer and
  the text are rendered. The retry reads the text, which lists the defects that fit 2,048 bytes, in payload order, and
  counts the rest, so it is never cut in silence. An omitted prior and a finding outside the scope are still named
  beside it.
- **What the engine cannot read is not the reviewer's fault.** The issued subject carries the file each prior Finding
  names. When a packet's frozen source or its list of IDs cannot be read, the request is refused as
  `authority-unavailable` before any answer is judged, and no attempt is used
  ([ADR-0206](ADR-0206-a-packet-the-engine-cannot-read-costs-the-reviewer-no-attempt.md)).
- **Retirement reads the type.** A stored v6 vote carries its citations, and a cited `still_present` always counts.
  The pattern over prose reads only a vote that has none, which only versions 1 to 5 can store. A retired Finding's
  ledger is stamped `cited`.

## Consequences

**Positive:**
- No path or line that the frozen bytes refute can keep a Finding open or retire one.
- A dissent is never dropped in silence: it is admitted with full weight, or refused with the reason.
- A Refutation Panel and a remediation brief receive a place to look at instead of a description of one.

**Negative:**
- `removed-code` proves that the text is not there now. It does not prove that it was there before.
- `line` proves that the line exists. Whether it shows what the reviewer says is the Refutation Panel's question.
- The engine holds no bytes outside the scope, so `outside-scope` and a `document` there are checked by form only. So is
  a `requirement` when no list was issued, which is every standalone review. The reviewer's instructions say which forms
  are verified.
- A payload grows by its citations, and a wrong one costs the attempt it stands in.
- A standalone successor review keeps v3, whose references are free text. It carries a v6 Finding as its predecessor
  recorded it.
