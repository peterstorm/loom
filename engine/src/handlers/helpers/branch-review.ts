/**
 * `helper branch-review` (loom#425): has everything this branch changed been
 * reviewed as it stands now?
 * Usage: bun cli.ts helper branch-review
 *
 * It compares each changed file's bytes with the ones the repository's
 * completed reviews read. Read-only, and it needs no TaskGraph. Exit 0 when
 * every changed file was read and no critical stands, 2 when a review or a
 * repair is still owed, 1 when it could not tell.
 */
import { renderBranchReview } from "../../core/branch-review";
import type { HookHandler, HookResult } from "../../types";
import { describeCause } from "../../utils/describe-cause";
import { judgeBranchAt } from "./programs";

export type BranchReviewPorts = Readonly<{ cwd: () => string; write: (text: string) => void }>;

const PRODUCTION_PORTS: BranchReviewPorts = Object.freeze({
  cwd: () => process.cwd(),
  write: (text: string) => { process.stdout.write(text); },
});

const refuse = (message: string): HookResult => ({ kind: "error", message: `branch-review: ${message}` });

export function createBranchReviewHandler(ports: BranchReviewPorts = PRODUCTION_PORTS): HookHandler {
  return async (_stdin, args) => {
    if (args.length > 0) return refuse(`takes no arguments, got: ${args.join(" ")}`);
    try {
      const judged = await judgeBranchAt(ports.cwd());
      if (!judged.ok) return refuse(judged.error);
      const text = renderBranchReview(judged.value);
      if (judged.value.kind !== "unchanged" && judged.value.kind !== "reviewed") return { kind: "block", message: text };
      ports.write(`${text}\n`);
      return { kind: "passthrough" };
    } catch (cause) {
      return refuse(describeCause(cause));
    }
  };
}

const handler: HookHandler = createBranchReviewHandler();

export default handler;
