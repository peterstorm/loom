/**
 * Orchestration Records: the documents a Loom run writes into the project to
 * steer and account for its own work. These are the spec tree, the plan tree
 * and the retro tree. They are project content, not engine evidence: Git
 * tracks them, remediation stages them and the workspace digest hashes them.
 * That is why they are not an `engineOwnedPathClass`. What sets them apart is
 * that a review of a change reads the code the run produced, not the run's own
 * paperwork. So a derived standalone review scope leaves them out
 * (ADR-0135), and naming one with `--files` still reviews it.
 *
 * One definition of each root: the phase write grants
 * (`artifact-write-scope.ts`), the retro record (`retro-record.ts`), the
 * derived review scope and the Removal read (`removals.ts`) all read them
 * from here.
 *
 * Pure: path arithmetic only, no filesystem access.
 */

/**
 * Where every spec-phase and panel-run artifact lives (`.claude/specs/<slug>/`, including the panel-runs subtree the
 * interview digest and designer candidates occupy).
 */
export const SPEC_ARTIFACT_ROOT = ".claude/specs";
/** Where architecture's plan and remediation plans live. */
export const PLAN_ARTIFACT_ROOT = ".claude/plans";
/** Where retro documents live, relative to the repository root. */
export const RETRO_DIRECTORY = ".claude/retros";

/** Every Orchestration Record root, in a fixed order. */
export const ORCHESTRATION_RECORD_ROOTS: readonly string[] = Object.freeze([SPEC_ARTIFACT_ROOT, PLAN_ARTIFACT_ROOT, RETRO_DIRECTORY]);

/** Whether the repository-relative POSIX `path` is an Orchestration Record: a root itself or anything beneath one. */
export const isOrchestrationRecordPath = (path: string): boolean =>
  ORCHESTRATION_RECORD_ROOTS.some((root) => path === root || path.startsWith(`${root}/`));
