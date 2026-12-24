/**
 * Whether a project ignores the reports its Verification Manifest has the
 * engine write. Installing a manifest asks, and so does every observation of
 * population authority (population, the decompose capture and
 * `validate-task-graph --decompose-payload`): one written by hand never meets
 * the installer, and a report Git lists would then refuse the first attempt for
 * a write the engine made (loom#446).
 */
import { unignoredReportRefusal } from "../core/verification-manifest-install";
import { GIT_PROBE_OUTPUT_LIMIT, spawnGit } from "../utils/git-execution-policy";
import { describeGitOutcome, gitCleanNegative, gitExitedWith, gitStderrText, gitStdoutText } from "../utils/git-spawn-outcome";

type UnignoredReports =
  | Readonly<{ ok: true; value: readonly string[] }>
  | Readonly<{ ok: false; error: string }>;

/**
 * The manifest's report paths the project does not Git-ignore (a tracked path
 * is never ignored), in one `check-ignore --stdin -z` probe. Exit 0 with a
 * silent stderr lists the ignored paths; exit 1 with no output is the clean
 * "none ignored" answer; any other ending (not a repository, a spawn failure)
 * is reported as itself, never read as a policy answer.
 */
function unignoredReportPaths(projectRoot: string, paths: readonly string[]): UnignoredReports {
  const outcome = spawnGit(["check-ignore", "--stdin", "-z"], {
    cwd: projectRoot,
    maxBuffer: GIT_PROBE_OUTPUT_LIMIT,
    input: Buffer.from(paths.map((path) => `${path}\0`).join(""), "utf-8"),
  });
  if (gitCleanNegative(outcome)) return { ok: true, value: Object.freeze([...paths]) };
  if (!gitExitedWith(outcome, [0]) || gitStderrText(outcome) !== "") {
    return {
      ok: false,
      error: `cannot tell whether report paths ${paths.join(", ")} are Git-ignored: check-ignore ${describeGitOutcome(outcome)}`,
    };
  }
  const ignored = new Set(gitStdoutText(outcome).split("\0").filter((path) => path !== ""));
  return { ok: true, value: Object.freeze(paths.filter((path) => !ignored.has(path))) };
}

/** Why the project at `projectRoot` cannot have reports written at `paths`: Git does not ignore one, or cannot tell. Null when neither. */
export function reportPathsRefusal(projectRoot: string, paths: readonly string[]): string | null {
  if (paths.length === 0) return null;
  const unignored = unignoredReportPaths(projectRoot, paths);
  return unignored.ok ? unignoredReportRefusal(unignored.value) : unignored.error;
}
