/**
 * `helper review-backends [--repo <directory>] [--json]` (ADR-0195): compare the
 * reviews of a repository by the model that did them. It reads every run kept
 * under `<harness>/reviews/<runs root>/` in each worktree of the repository. A
 * run it cannot read is counted and named, never left out in silence. A copy,
 * such as a run that was committed and so is in every worktree, is only counted:
 * its authority names another place, and there it is read if it still exists.
 *
 * Read-only: no lock is taken and nothing is written.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import type { HookHandler } from "../../types";
import { RUN_DIRECTORY_ROOTS } from "../../core/engine-owned-paths";
import { compareReviews, renderReviewComparison, type RunReviews } from "../../core/review-comparison";
import { boundedThrownCause } from "../../core/orchestration-contract";
import { isRecord } from "../../core/plain-record";
import { registeredWorktrees } from "../../orchestration/main-tree-copy";
import { openRegisteredRunDirectory } from "../../orchestration/run-directory-handle";
import { readRunReviews } from "../../orchestration/run-reviews";
import { hasFlag, parseSingleValueFlags } from "./cli-args";
import { readReviewRunAuthority } from "./programs/review-run-authority";

export const REVIEW_BACKENDS_USAGE = "Usage: helper review-backends [--repo <directory>] [--json]";

type RunLocation = Readonly<{ runsRoot: string; run: string }>;
type ReadRun =
  | Readonly<{ kind: "read"; reviews: RunReviews }>
  | Readonly<{ kind: "copy" }>
  | Readonly<{ kind: "unread"; run: string; reason: string }>;

/** The directories directly in `directory`, as paths; none where it does not exist. */
function directoriesIn(directory: string): readonly string[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map(({ name }) => join(directory, name)).sort();
}

/** Every Run Directory of the reviews kept in `worktree`. */
const runsIn = (worktree: string): readonly RunLocation[] =>
  RUN_DIRECTORY_ROOTS.flatMap((root) => directoriesIn(join(worktree, root)))
    .flatMap((runsRoot) => directoriesIn(runsRoot).filter((run) => existsSync(join(run, "authority.json"))).map((run) => ({ runsRoot, run })));

/** Whether the run at `run` was made somewhere else. Throws when its authority cannot be read. */
function isCopy(run: string): boolean {
  const authority: unknown = JSON.parse(readFileSync(join(run, "authority.json"), "utf8"));
  return isRecord(authority) && typeof authority.runDirectory === "string" && authority.runDirectory !== run;
}

function readRun({ runsRoot, run }: RunLocation): ReadRun {
  try {
    if (isCopy(run)) return { kind: "copy" };
    const handle = openRegisteredRunDirectory(runsRoot, run);
    if (!handle.ok) return { kind: "unread", run, reason: handle.error.message };
    const authority = readReviewRunAuthority(handle.value);
    if (!authority.ok) return { kind: "unread", run, reason: authority.error };
    const reviews = readRunReviews(handle.value, authority.value);
    return reviews.ok ? { kind: "read", reviews: reviews.value } : { kind: "unread", run, reason: reviews.error.message };
  } catch (thrown) {
    return { kind: "unread", run, reason: boundedThrownCause(thrown, "run").message };
  }
}

const toStdout = (text: string): void => {
  process.stdout.write(text);
};

export function createReviewBackendsHandler(write: (text: string) => void = toStdout): HookHandler {
  return async (_stdin, args) => {
    const flags = parseSingleValueFlags(args.filter((argument) => argument !== "--json"), [], ["--repo"]);
    if (!flags.ok) return { kind: "error", message: `review-backends: ${flags.message}. ${REVIEW_BACKENDS_USAGE}` };
    const repository = resolve(flags.value["--repo"] ?? ".");
    const worktrees = registeredWorktrees(repository);
    if (!worktrees.ok) return { kind: "error", message: `review-backends: cannot list the worktrees of ${repository}: ${worktrees.error}` };
    const runs = worktrees.value.flatMap(({ path }) => runsIn(path)).map(readRun);
    const read = runs.flatMap((run) => run.kind === "read" ? [run.reviews] : []);
    const copies = runs.filter(({ kind }) => kind === "copy").length;
    const models = compareReviews(read);
    const unread = runs.flatMap((run) => run.kind === "unread" ? [{ run: run.run, reason: run.reason }] : []);
    if (hasFlag(args, "--json")) {
      write(`${JSON.stringify({ repository, runs: read.length, copies, unread, models }, null, 2)}\n`);
      return { kind: "passthrough" };
    }
    write([
      renderReviewComparison(models) ?? `No review is kept in ${repository} or its worktrees.`,
      "",
      `runs read: ${read.length}${copies === 0 ? "" : `, and ${copies} not counted because they are copies of runs made elsewhere`}`,
      ...unread.map(({ run, reason }) => `not read: ${run}: ${reason}`),
    ].join("\n") + "\n");
    return { kind: "passthrough" };
  };
}

export default createReviewBackendsHandler();
