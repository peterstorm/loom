/**
 * The advisory disposition record's shape (ADR-0090, ADR-0131): a leaf with
 * type-only imports, so the schema-root TaskGraph in `types.ts` can declare
 * the field without an import cycle. Its constructor and parser live in
 * `advisory-disposition-wire.ts`, its anchor in `advisory-anchor.ts`, and what
 * the records mean in `advisory-disposition.ts`.
 */

import type { FindingId } from "./findings-shape";
import type { TaskId } from "./task-id";

export const ADVISORY_DECISIONS = ["fixed", "deferred", "dismissed"] as const;
export type AdvisoryDecision = (typeof ADVISORY_DECISIONS)[number];

declare const ANCHOR_DIGEST: unique symbol;
/**
 * The sha256 of the reviewed bytes an advisory was decided over. Minted only
 * in `advisory-anchor.ts`: by its anchor functions, and by `parseAnchorDigest`
 * when a record is read back.
 * The brand is type-only, so persisted JSON is byte-identical to the plain
 * string.
 */
export type AnchorDigest = string & { readonly [ANCHOR_DIGEST]: true };

/** A Task's advisory Finding (or its legacy advisory claim, `legacy-advisory-<n>`). */
export type FindingAdvisoryRef = Readonly<{ kind: "finding"; taskId: TaskId; findingId: FindingId }>;
/** A `HIGH:` line of a Wave's captured spec-check, named by its claim. */
export type SpecCheckHighRef = Readonly<{ kind: "spec-check-high"; claim: string }>;
/** What a disposition decides: an advisory the engine can find again. */
export type AdvisoryRef = FindingAdvisoryRef | SpecCheckHighRef;

/**
 * Where a deferral lands (ADR-0131): a pending Task of a later Wave, whose
 * brief, reviewers and Wave decision then carry it, or past this run, where
 * `complete-orchestration` exports it.
 */
export type DeferralTarget =
  | Readonly<{ kind: "task"; taskId: TaskId }>
  | Readonly<{ kind: "after-run" }>;

/**
 * The narrowest reviewed region that identifies a decided Finding (ADR-0131).
 * `lines` is the Finding's line and two lines either side, found anywhere in
 * its file; `file` is the whole file, when the Finding names no line within
 * it; `task` is the Task's reviewed artifact set, when it names no reviewed
 * file.
 */
export type DispositionAnchor =
  | Readonly<{ kind: "lines"; file: string; lineCount: number; digest: AnchorDigest }>
  | Readonly<{ kind: "file"; file: string; digest: AnchorDigest }>
  | Readonly<{ kind: "task"; digest: AnchorDigest }>;

type LegacyHead = Readonly<{
  schemaVersion: 1;
  wave: number;
  taskId: TaskId;
  findingId: FindingId;
}>;

/**
 * A record written before ADR-0131 (ADR-0090). It still loads with its exact
 * bytes; its target is free text and its anchor is the whole file's (or
 * Task's) digest:
 *
 * - `fixed` never suppresses reissue, so it has no anchor, and no target;
 * - `deferred` suppresses while its anchor holds, and may name a target;
 * - `dismissed` suppresses while its anchor holds, and has no target.
 */
export type LegacyAdvisoryDisposition = LegacyHead & (
  | Readonly<{ decision: "fixed"; reason: string; target: null; anchor: null }>
  | Readonly<{ decision: "deferred"; reason: string; target: string | null; anchor: AnchorDigest }>
  | Readonly<{ decision: "dismissed"; reason: string; target: null; anchor: AnchorDigest }>
);

type CurrentHead = Readonly<{ schemaVersion: 2; wave: number }>;

/**
 * A record written under ADR-0131. The decision and the advisory's kind fix
 * the rest, in the one State File field order:
 *
 * - `fixed` names any advisory and carries neither target nor anchor: it
 *   closes nothing until a reviewer resolves the advisory. `instruction` is
 *   the operator's quoted word (ADR-0190), absent when none was given; against
 *   a default of `deferred` the operation demands it;
 * - `deferred` always names its target; a Finding carries the anchor of the
 *   region it was decided over, a spec-check HIGH (never reissued) none;
 * - `dismissed` has no target, and the same anchor rule.
 */
export type CurrentAdvisoryDisposition = CurrentHead & (
  | Readonly<{ advisory: AdvisoryRef; decision: "fixed"; reason: string; target: null; anchor: null; instruction?: string }>
  | Readonly<{ advisory: FindingAdvisoryRef; decision: "deferred"; reason: string; target: DeferralTarget; anchor: DispositionAnchor }>
  | Readonly<{ advisory: SpecCheckHighRef; decision: "deferred"; reason: string; target: DeferralTarget; anchor: null }>
  | Readonly<{ advisory: FindingAdvisoryRef; decision: "dismissed"; reason: string; target: null; anchor: DispositionAnchor }>
  | Readonly<{ advisory: SpecCheckHighRef; decision: "dismissed"; reason: string; target: null; anchor: null }>
);

/** One recorded decision on one advisory: the latest record per advisory stands. */
export type AdvisoryDisposition = LegacyAdvisoryDisposition | CurrentAdvisoryDisposition;
