/**
 * The plan's lifecycles as a contract review shows them (loom#250, ADR-0222).
 *
 * A contract's types file may hold a lifecycle's states. Only the plan's
 * `LC-N` table says which transition leads where, so a reviewer who sees the
 * types alone cannot tell that a state lost what a later transition needs.
 *
 * A TaskGraph holds no plan text, only the digest its plan design review
 * accepted, if there was one. So the text shown is the plan's file as the
 * review's start read it, named by its digest and frozen in the packet; one
 * that is not the accepted text is said to have changed.
 *
 * Pure. The shell reads the plan.
 */
import { match } from "ts-pattern";
import { nonEmpty, type ArtifactDigest, type NonEmpty } from "./orchestration-contract/identity";
import { parsePlanLifecycleBlocks, type PlanLifecycleBlock } from "./parse-plan-models";
import type { RecordedPlanDesignReview } from "./plan-design-review";

/** A plan file as one read found it. */
export type PlanText = Readonly<{ path: string; sha256: ArtifactDigest; text: string }>;

/** What is known of the lifecycles a run's plan declares. */
export type LifecycleReading =
  /** The run records no plan, or its plan declares no lifecycle. */
  | Readonly<{ kind: "none" }>
  | Readonly<{ kind: "unread"; reason: string }>
  | Readonly<{
      kind: "declared";
      /** `accepted` is the digest the plan design review accepted, or null when none did. */
      plan: Readonly<{ path: string; sha256: ArtifactDigest; accepted: ArtifactDigest | null }>;
      lifecycles: NonEmpty<PlanLifecycleBlock>;
    }>;

export const NO_LIFECYCLES: LifecycleReading = Object.freeze({ kind: "none" });

/** The lifecycles `plan` declares, beside what its design review accepted. */
export function readLifecycles({ path, sha256, text }: PlanText, review: RecordedPlanDesignReview | undefined): LifecycleReading {
  const blocks = parsePlanLifecycleBlocks(text);
  if (!blocks.ok) return { kind: "unread", reason: `${path}: ${blocks.error}` };
  const lifecycles = nonEmpty(blocks.value);
  if (lifecycles === null) return NO_LIFECYCLES;
  return { kind: "declared", plan: { path, sha256, accepted: review?.status === "accepted" ? review.planSha256 : null }, lifecycles };
}

/** The most lifecycle text one lens carries, in UTF-16 units: about ten of the context reader's section pages. Past it a reviewer is sent to the plan. */
export const LIFECYCLE_TEXT_BUDGET_UNITS = 40_000;

const HEADING = "### The plan's lifecycles (type-design-analyzer)";

const QUESTION = "For each lifecycle whose states these types hold, follow every transition. Does the target state carry what later transitions need? " +
  "Is each state and event representable, and no other? A lifecycle these types do not hold asks nothing of them. Once its machine file exists, " +
  "that file and not the plan says what the transitions are.";

/** The blocks word for word, or where to read them once they are too long to show. */
function lifecycleText(path: string, lifecycles: NonEmpty<PlanLifecycleBlock>): string {
  const text = lifecycles.map((block) => block.text).join("\n\n");
  return text.length <= LIFECYCLE_TEXT_BUDGET_UNITS ? text
    : `${lifecycles.map(({ id }) => id).join(", ")} take ${text.length} characters, over the ${LIFECYCLE_TEXT_BUDGET_UNITS} a review shows, and are not ` +
      `shown here. Read the \`## Lifecycles\` section of \`${path}\` in the repository before you judge the types.`;
}

/** What the lens adds for the plan's lifecycles: nothing when it declares none. */
export function renderLifecycleLens(reading: LifecycleReading): readonly string[] {
  return match(reading)
    .with({ kind: "none" }, () => [])
    .with({ kind: "unread" }, ({ reason }) => [
      HEADING,
      `The plan's lifecycles could not be read (${reason}), so none is shown. If these types hold a lifecycle's states, judge its transitions ` +
        "from the types and the tests alone.",
    ])
    .with({ kind: "declared" }, ({ plan: { path, sha256, accepted }, lifecycles }) => [
      HEADING,
      QUESTION,
      `They are declared in the plan \`${path}\` (sha256:${sha256})` + (accepted === null || accepted === sha256 ? "."
        : `, which changed after its design review accepted sha256:${accepted}. Where the types contradict it, say so; do not assume which is right.`),
      lifecycleText(path, lifecycles),
    ])
    .exhaustive();
}
