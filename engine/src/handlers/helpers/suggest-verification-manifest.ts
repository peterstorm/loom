/**
 * `helper suggest-verification-manifest` (ADR-0224): print a whole
 * Verification Manifest for a repository that has none, from the test runner
 * the repository shows (`core/runner-presets.ts`). Usage:
 *   bun cli.ts helper suggest-verification-manifest [--preset <id>]
 *
 * Stdout holds the manifest alone, so it can be piped into
 * `helper write-verification-manifest`; why this runner goes to stderr.
 * Read-only. An undetected runner is an error, never a guess.
 */

import type { HookHandler } from "../../types";
import { parseRunnerPresetId, RUNNER_PRESET_IDS, starterManifest, suggestRunnerPreset, type RunnerSuggestion } from "../../core/runner-presets";
import { observeRunnerFacts } from "../../utils/repository-runner-facts";
import { resolveCanonicalGitRepositoryRoot } from "../../utils/workspace-digest";
import { argumentValue, unconsumedValueArguments } from "./cli-args";

const NAME = "suggest-verification-manifest";
const FLAGS: ReadonlySet<string> = new Set(["--preset"]);
const PRESETS = RUNNER_PRESET_IDS.join(", ");

type Suggested =
  | Readonly<{ ok: true; value: RunnerSuggestion }>
  | Readonly<{ ok: false; error: string }>;

function suggested(named: string | null, cwd: string): Suggested {
  if (named !== null) {
    const preset = parseRunnerPresetId(named);
    return preset === null
      ? { ok: false, error: `unknown preset ${named}; one of ${PRESETS}` }
      : { ok: true, value: { preset, because: "--preset" } };
  }
  const root = resolveCanonicalGitRepositoryRoot(cwd);
  if (!root.ok) return { ok: false, error: "run it inside the project's Git repository" };
  const facts = observeRunnerFacts(root.value);
  const suggestion = suggestRunnerPreset(facts);
  if (suggestion !== null) return { ok: true, value: suggestion };
  const why = facts.packageJsonProblem === null ? "" : ` (${facts.packageJsonProblem})`;
  return { ok: false, error: `no known test runner was detected${why}. Name one with --preset (${PRESETS}), or write the manifest by hand (docs/verification.md)` };
}

export function createSuggestVerificationManifestHandler(
  write: (text: string) => void = (text) => { process.stdout.write(text); },
  explain: (text: string) => void = (text) => { process.stderr.write(text); },
  cwd: () => string = () => process.cwd(),
): HookHandler {
  return async (_stdin, args) => {
    const unconsumed = unconsumedValueArguments(args, FLAGS);
    if (unconsumed.length > 0) return { kind: "error", message: `${NAME}: unknown or unconsumed argument(s): ${unconsumed.join(" ")}` };
    const named = argumentValue(args, "--preset");
    if (named === null && args.includes("--preset")) return { kind: "error", message: `${NAME}: --preset needs one of ${PRESETS}` };
    const suggestion = suggested(named, cwd());
    if (!suggestion.ok) return { kind: "error", message: `${NAME}: ${suggestion.error}` };
    explain(`${NAME}: ${suggestion.value.preset} (${suggestion.value.because})\n`);
    write(`${JSON.stringify(starterManifest(suggestion.value.preset), null, 2)}\n`);
    return { kind: "passthrough" };
  };
}

export default createSuggestVerificationManifestHandler();
