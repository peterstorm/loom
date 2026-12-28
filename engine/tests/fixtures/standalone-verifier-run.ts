/**
 * A run whose registration is a standalone review, holding one reserved
 * refutation verifier and the task the engine renders for it: the archived
 * issuance over a disposable repository, so the class the render carries is the
 * production preparation's own frozen program rather than a fixture's claim.
 */
import { rmSync } from "node:fs";
import { renderExtractionOnlyTask } from "../../src/handlers/helpers/programs";
import type { AgentRequestAuthority } from "../../src/core/orchestration-contract";
import { createRunDirectory, type RunDirHandle } from "../../src/orchestration/run-directory-handle";
import { value } from "./parse-result";
import { nativeLegacyRepository, startNativeLegacyReviewIn } from "./standalone-native-history";

export type StandaloneVerifierRun = Readonly<{ handle: RunDirHandle; issued: string }>;

/** Stage `verifier`'s run under the existing `runsRoot`. */
export async function standaloneVerifierRun(runsRoot: string, verifier: AgentRequestAuthority): Promise<StandaloneVerifierRun> {
  const handle = value(createRunDirectory(runsRoot, verifier.runId));
  value(await handle.reserveRequest(verifier));
  // The preparation freezes the scope's files from this repository, and reads it no more.
  const repository = nativeLegacyRepository("standalone-verifier");
  try {
    await startNativeLegacyReviewIn(repository, handle);
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
  return Object.freeze({ handle, issued: renderExtractionOnlyTask({ handle, authority: verifier }).task });
}
