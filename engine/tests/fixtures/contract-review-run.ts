/** Drivers of a contract review over a fixture repository: the start an operator types, and a whole review with no findings. */
import { join } from "node:path";
import { expect } from "vitest";
import { z } from "zod";
import type { AgentRequestAuthority } from "../../src/core/orchestration-contract";
import { orchestrationHandler, type Emission } from "../../src/handlers/helpers/orchestration";
import { prepareContractReviewStart, startPreparedContractReview } from "../../src/handlers/helpers/programs";
import { keepCompletion } from "../../src/handlers/helpers/programs/branch-review-record";
import { parseRegistration, type ContractReviewStartInput } from "../../src/handlers/helpers/programs/registration";
import { resumeStandaloneFacade } from "../../src/handlers/helpers/programs/standalone";
import { createRunDirectory } from "../../src/orchestration/run-directory-handle";
import { resolveEmissionEnvironment } from "../../src/utils/emission-environment";
import { standalonePayload } from "./cited-review";
import { EMPTY_TREE } from "./facade-parent";
import { value } from "./parse-result";
import { withFixturePiSession as inDirectory } from "./pi-session";
import { captureReviewedTranscript } from "./read-coverage";

type Requests = readonly Readonly<{ authority: AgentRequestAuthority }>[];

/** The part of a printed start action the tests read. */
const startedAction = z.object({ requests: z.array(z.object({ authority: z.object({ role: z.string() }) })) });

/** Drive a contract review started with `start` to its ledger record, with no findings. */
export async function reviewContractTo(root: string, run: string, start: ContractReviewStartInput) {
  const handle = value(createRunDirectory(join(root, "runs"), run));
  const started = await inDirectory(root, async () => startPreparedContractReview(handle, value(prepareContractReviewStart(start))));
  if (!started.ok) throw new Error(started.message);
  const requests = (started.action as { requests: Requests }).requests;
  for (const { authority } of requests) {
    value(await captureReviewedTranscript(handle, authority, [...Buffer.from(standalonePayload())]));
  }
  const done = await inDirectory(root, async () =>
    resumeStandaloneFacade(handle, value(parseRegistration(value(await handle.readProgramRegistration())))));
  if (!done.ok) throw new Error(done.message);
  expect(done.action.kind).toBe("done");
  expect(await inDirectory(root, () => keepCompletion(handle, done.action, root))).toBeNull();
  return { handle, requests };
}

/** The roles `orchestration start standalone-review` issues for `input`, given as the text an operator pipes in. */
export async function rolesStartedBy(root: string, run: string, input: string): Promise<readonly string[]> {
  const unused = (): never => { throw new Error("an unannounced parent probes no route"); };
  const printed: string[] = [];
  const emission: Emission = {
    environment: resolveEmissionEnvironment({ env: {}, bindingDir: join(root, "runs") }),
    routeGateFacts: unused, probe: unused, reviewRequestExpanders: new Set(), observeTree: EMPTY_TREE,
    output: { stdout: (text) => { printed.push(text); }, stderr: () => {} },
  };
  await inDirectory(root, () =>
    orchestrationHandler(() => emission)(input, ["start", "standalone-review", "--runs-root", join(root, "runs"), "--run", run]));
  const action: unknown = JSON.parse(printed.join(""));
  return startedAction.parse(action).requests.map(({ authority }) => authority.role);
}
