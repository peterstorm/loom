/**
 * The Acceptance Contract's shapes: what a plan's `## Contracts` declares and
 * what the TaskGraph persists. Owned here, re-exported by types.ts beside the
 * other plan shapes; nothing here imports types.ts, so the schema root can
 * name `AcceptanceContract` without a cycle.
 */

import type { ArtifactDigest, NonEmpty } from "../orchestration-contract";

/** One `- path — FR-n, AS-n` line of a contract's `**Acceptance tests:**` list:
 *  a dedicated acceptance test file and the Requirements it decides. */
export type ContractAcceptanceFile = Readonly<{ path: string; anchors: NonEmpty<string> }>;

/** The shared surface a contract freezes: one declarations-only file, or none
 *  with the reason the feature slice needs no shared surface. */
export type ContractTypes =
  | Readonly<{ kind: "file"; path: string }>
  | Readonly<{ kind: "none"; reason: string }>;

/** Why a contract declaration is malformed. Each names exactly one way the plan
 *  text failed the grammar, so validation can say which. */
export type ContractProblem =
  | Readonly<{ kind: "missing-types" }>
  | Readonly<{ kind: "none-without-reason" }>
  | Readonly<{ kind: "reason-with-types-file" }>
  | Readonly<{ kind: "missing-acceptance" }>
  | Readonly<{ kind: "malformed-acceptance"; line: string }>
  | Readonly<{ kind: "invalid-anchor"; path: string; anchor: string }>
  | Readonly<{ kind: "duplicate-acceptance"; path: string }>
  | Readonly<{ kind: "duplicate-anchor"; path: string; anchor: string }>
  | Readonly<{ kind: "supported-domain-not-acceptance"; path: string }>
  | Readonly<{ kind: "unsafe-path"; path: string }>
  | Readonly<{ kind: "entry-point-frozen"; path: string }>
  | Readonly<{ kind: "malformed-runtime-seam"; line: string }>
  | Readonly<{ kind: "duplicate-runtime-seam"; symbol: string }>
  | Readonly<{ kind: "missing-statement" }>;

/**
 * One production runtime seam a contract's requests pass through (ADR-0088,
 * loom#199 Cause 5): a symbol the production path calls, such as the host's
 * per-node checkpoint encoder, and a free-text note of where or how it is
 * provided (a module, a package or a short description; null when unstated;
 * never resolved). Every acceptance file must reference it, so the acceptance
 * tests run through the path production takes rather than around it.
 */
export type RuntimeSeam = Readonly<{ symbol: string; source: string | null }>;

/** The one grammar of a runtime seam symbol, shared by the plan parser and the State File parser. */
export const RUNTIME_SEAM_SYMBOL = /^[A-Za-z_$][\w$]*$/;

/** A Task of a later Wave that lists an Acceptance Support Module of a
 *  deferred acceptance file (ADR-0140): its id, its Wave when the deferral was
 *  granted, and the support module it writes. */
export type SeamOwner = Readonly<{ task: string; wave: number; module: string }>;

/** One acceptance file whose runtime seams were deferred: the seam symbols
 *  it and its support modules did not yet name, and the later Tasks writing
 *  its support modules. */
export type DeferredSeamFile = Readonly<{ path: string; seams: NonEmpty<string>; owners: NonEmpty<SeamOwner> }>;

/**
 * A runtime-seam check the engine still owes (ADR-0140). A freeze (or a
 * Contract Revision of a contract that already carried one) found seams no
 * acceptance file could name yet, and each such file imports a support module
 * a pending Task of a later Wave writes. `wave` is the Wave whose freeze or
 * revision granted it. The engine checks every seam again, strictly, at the
 * first Wave Gate that judges the contract GREEN, and drops the deferral when
 * that check passes.
 */
export type RuntimeSeamDeferral = Readonly<{ wave: number; files: NonEmpty<DeferredSeamFile> }>;

/**
 * What a contract declares: the frozen types surface, the acceptance files and
 * the Requirements each decides, the file holding the supported/unsupported
 * table (when there is one), the production entry point the acceptance tests
 * drive (when the plan names one), and the observable behavior consumers rely on. A
 * declaration that is not complete and consistent is `malformed`, carrying at
 * least one problem — never a half-filled declared value.
 */
export type ContractDeclaration =
  | Readonly<{
      kind: "declared";
      types: ContractTypes;
      acceptance: NonEmpty<ContractAcceptanceFile>;
      supportedDomain: string | null;
      /** The production file the acceptance tests reach the code through. Plan
       *  binding only: every claimant must write it or wait for a Task that
       *  does. Never persisted, because the freeze does not depend on it. */
      entryPoint: string | null;
      /** The production runtime seams every acceptance file must reference; possibly none. */
      runtimeSeams: readonly RuntimeSeam[];
      statement: string;
    }>
  | Readonly<{ kind: "malformed"; problems: NonEmpty<ContractProblem> }>;

export interface PlanContract {
  /** e.g. "CT-1" */
  readonly id: string;
  readonly title: string;
  readonly declaration: ContractDeclaration;
}

/** A testcase the freeze names: its acceptance file, its JUnit name, and the
 *  covered Requirements its name decides. */
export type AcceptanceTestcase = Readonly<{ file: string; name: string; anchors: NonEmpty<string> }>;

/** One frozen path and the digest of the bytes observed red. */
export type FrozenPathDigest = Readonly<{ path: string; sha256: ArtifactDigest }>;

/** What the shell saw at one frozen path: its digest, or why it could not be
 *  read without following a link. */
export type FrozenPathObservation =
  /** `text` is the bytes decoded as UTF-8, for the runtime-seam check (ADR-0088). */
  | Readonly<{ kind: "digest"; sha256: ArtifactDigest; text: string }>
  | Readonly<{ kind: "unreadable"; reason: string }>;

/** The shell's observations, by path: every frozen path, and after them any
 *  Acceptance Support Module the shell found (ADR-0109). A frozen path with
 *  no entry was never observed — the contracts changed after the shell chose
 *  what to read. */
export type FrozenPathObservations = ReadonlyMap<string, FrozenPathObservation>;

/**
 * The Acceptance Freeze. `awaiting-red` until the contract Wave's gate observes
 * RED; `frozen` with the observed bytes and roster from then on; `revised`
 * after an operator Contract Revision re-stamped the bytes, until the next
 * gate re-records the roster green.
 */
export type AcceptanceFreeze =
  | Readonly<{ state: "awaiting-red" }>
  | Readonly<{ state: "frozen"; wave: number; paths: NonEmpty<FrozenPathDigest>; roster: NonEmpty<AcceptanceTestcase> }>
  | Readonly<{ state: "revised"; paths: NonEmpty<FrozenPathDigest> }>;

/** One operator Contract Revision: why, the bytes before and after, and the
 *  Tasks it returned to revalidation, in TaskGraph order: its current-Wave
 *  implemented claimants and, with them, that Wave's settled Distill Task. */
export type ContractRevision = Readonly<{
  revision: number;
  reason: string;
  previous: NonEmpty<FrozenPathDigest>;
  paths: NonEmpty<FrozenPathDigest>;
  revalidatedTaskIds: readonly string[];
  /** The digest of the patch file the revision applied (ADR-0215). Absent when the operator edited the files
   *  first, and on every revision recorded before a patch could be given. */
  patchSha256?: ArtifactDigest;
}>;

export type AcceptanceContract = Readonly<{
  schemaVersion: 1;
  id: string;
  title: string;
  statement: string;
  /** The one Task that writes every frozen path. */
  contractTask: string;
  types: ContractTypes;
  acceptance: NonEmpty<ContractAcceptanceFile>;
  supportedDomain: string | null;
  /** The production runtime seams every acceptance file must reference (ADR-0088). Absent when the plan
   *  declared none, so a contract persisted before seams existed, or without any, keeps its exact bytes. */
  runtimeSeams?: NonEmpty<RuntimeSeam>;
  /** The runtime-seam check still owed at the contract's first GREEN judgement (ADR-0140). Absent when none is
   *  owed: a contract that declares no seams, one whose seams were all named when it froze, and one whose
   *  deferred check has passed. A State File written before deferral existed has none, and loads unchanged. */
  runtimeSeamDeferral?: RuntimeSeamDeferral;
  /** Why two or more Waves build toward the contract before any gate can require one of its tests (ADR-0227).
   *  Absent when the plan gave no reason: the contract was not late, or its graph is older than the rule. */
  lateReason?: string;
  freeze: AcceptanceFreeze;
  revisions: readonly ContractRevision[];
}>;

/** A decomposition's reason for one Late Contract: the contract's id, and why no earlier Wave can complete a Requirement it covers. */
export type LateContractReason = Readonly<{ contract: string; reason: string }>;

/** The Task fields contract derivation reads. */
export type ContractTaskView = Readonly<{
  id: string;
  wave: number;
  file_list?: readonly string[];
  spec_anchors?: readonly string[];
}>;

/** The Requirement ids a contract may cover — only a functional Requirement or
 *  an Acceptance Scenario can be decided by a test, never an Out-of-Scope
 *  entry. The one grammar the plan parser, the persisted parser and the
 *  anchor rule (`anchor-rule.ts`, an id inside a testcase name) all read. */
export const COVERABLE_ANCHOR_ID = String.raw`(?:FR|AS)-\d+`;
export const COVERABLE_ANCHOR = new RegExp(`^${COVERABLE_ANCHOR_ID}$`);

/** The id grammar of a plan contract. */
export const CONTRACT_ID = /^CT-\d+$/;
