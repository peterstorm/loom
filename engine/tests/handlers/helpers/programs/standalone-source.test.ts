/**
 * A restarted standalone review (ADR-0204) read as a completed source, and as
 * the predecessor of a successor, in process over real Run Directories. The
 * `standalone-successor*` and `standalone-restart-successor*` integration
 * suites drive the same through the helper.
 */
import { writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { describe, expect, it } from "vitest";
import { encodeByteSection } from "../../../../src/core/context-packets";
import { sha256Bytes } from "../../../../src/core/digest";
import { STANDALONE_REVIEWER_PROTOCOL_V3 } from "../../../../src/core/standalone-lineage-contract";
import { renderSuccessorFrozenSource, STANDALONE_FROZEN_SOURCE_SECTION } from "../../../../src/core/standalone-frozen-source";
import { prepareFreshStandaloneReview } from "../../../../src/core/standalone-review-preparation";
import { serializeStandaloneReviewAuthority } from "../../../../src/core/standalone-review-records";
import { parseRegistration } from "../../../../src/handlers/helpers/programs/registration";
import { prepareStandaloneSuccessorSource, readAuthenticatedStandaloneRun, readStandaloneSuccessorAuthority } from "../../../../src/handlers/helpers/programs/standalone-source";
import type { RegisteredStandaloneSuccessorProgram, StandaloneSuccessorStartInput } from "../../../../src/handlers/helpers/programs/standalone-successor-registration";
import { createRunDirectory } from "../../../../src/orchestration/run-directory-handle";
import { actionOf, answer, artifacts, CLEAN, restarted, restoring, resume, stopAtReviewer, useInProcessReviews, type InProcessReview } from "../../../fixtures/in-process-standalone-review";
import { STANDALONE_REVIEW_HEAD, STANDALONE_REVIEW_PATH } from "../../../fixtures/issued-standalone-review";
import { narrowed, present, value } from "../../../fixtures/parse-result";

useInProcessReviews();

/** A review whose exhausted reviewer was restarted and then answered. */
const doneReview = restoring(async () => {
  const { of, fresh } = await restarted(await stopAtReviewer());
  await answer(of, fresh, CLEAN);
  expect(actionOf(await resume(of))).toMatchObject({ kind: "done" });
  return { of, fresh };
});
const readRun = ({ handle: { runDirectory } }: InProcessReview) => readAuthenticatedStandaloneRun(dirname(runDirectory), runDirectory);

const REPAIRED = Buffer.from("another line\n");
const CURRENT_SOURCE = value(encodeByteSection(STANDALONE_FROZEN_SOURCE_SECTION, renderSuccessorFrozenSource(STANDALONE_REVIEW_HEAD, [{
  kind: "binary", path: STANDALONE_REVIEW_PATH, digest: sha256Bytes(REPAIRED), byteLength: REPAIRED.length, contentBase64: REPAIRED.toString("base64"), mode: "100644",
}])));

/** The successor of the done review `of`, prepared as its start prepares it, and the registration that start writes. */
async function preparedSuccessor(of: InProcessReview, runId: string) {
  const { lineage } = value(await readRun(of));
  const scope = [STANDALONE_REVIEW_PATH];
  const input: StandaloneSuccessorStartInput = { schemaVersion: 3, kind: "types", files: scope, dryRun: false,
    successor: { source: lineage.publication, disposition: { kind: "historical-decision-unavailable" } } };
  const source = value(await prepareStandaloneSuccessorSource(input, runId, CURRENT_SOURCE, lineage.reviewers));
  const { authority } = value(prepareFreshStandaloneReview({ runId, explicitScope: scope, successor: source.prepared, reviewerContexts: source.contexts,
    changedPaths: { unstaged: scope, staged: [], committed: [], base_revision: null, head_revision: STANDALONE_REVIEW_HEAD },
    reviewMetadata: { requested_kinds: ["types"], docs_only: false, source_or_test_changed: false, types_changed: false,
      comments_changed: false, additions: 1, file_count: 1, new_structure: false, languages: ["TypeScript"] },
    scopeSafety: [{ path: STANDALONE_REVIEW_PATH, status: "safe" }] }));
  const registration: RegisteredStandaloneSuccessorProgram = { schemaVersion: 3, kind: "standalone-review", reviewerProtocol: STANDALONE_REVIEWER_PROTOCOL_V3,
    input, authority: JSON.parse(serializeStandaloneReviewAuthority(authority)), currentSource: CURRENT_SOURCE,
    previousContexts: present("a reviewer packet", source.packets[0]).variableContext.slice(1) };
  return { source, authority, registration };
}
/** What the successor's run is found to be under, once `registration` is stored in it and read back as a resume reads it. */
async function readSuccessor({ handle }: InProcessReview, runId: string, registration: RegisteredStandaloneSuccessorProgram) {
  const next = value(createRunDirectory(dirname(handle.runDirectory), runId));
  value(await next.registerProgram(JSON.parse(JSON.stringify(registration))));
  const stored = narrowed("a successor's registration", value(parseRegistration(value(next.readProgramRegistration()))), (program) => program.schemaVersion === 3);
  return readStandaloneSuccessorAuthority(next, stored);
}

describe("a restarted review as a completed source", () => {
  it("is authenticated under the reviewer that is in force", async () => {
    const { of, fresh } = await doneReview();
    const { done, lineage } = value(await readRun(of));
    expect(done.authority.roster.orderedSlots.map(({ slotId }) => slotId)).toEqual([fresh.slotId]);
    expect(lineage).toMatchObject({ reviewers: ["code-reviewer"], publication: { runId: of.handle.runId, locator: of.handle.runDirectory } });
  });

  it("is refused over a record of the restart that cannot be read", async () => {
    const { of } = await doneReview();
    writeFileSync(present("the record", artifacts(of, "slot-restarts")[0]), "{}");
    expect(await readRun(of)).toEqual({ ok: false, message: expect.stringMatching(/^slot-restarts\/1\.json is unreadable: /u) });
  });
});

describe("the successor of a restarted review", () => {
  it("is given every attempt of the restarted slot, each under a label of its own, and is admitted as it was registered", async () => {
    const { of } = await doneReview();
    const { source, authority, registration } = await preparedSuccessor(of, "review-2");
    expect(registration.previousContexts.map(({ label }) => label)).toEqual([
      "predecessor-context:code-reviewer", "predecessor-frozen-source", "predecessor-context:code-reviewer:attempt-2", "predecessor-context:code-reviewer:restart-1",
    ]);
    expect(value(await readSuccessor(of, "review-2", registration))).toEqual({ ...source, authority: { registered: authority } });
  });

  it("is refused when it was registered for another kind of review than it was prepared for", async () => {
    const { of } = await doneReview();
    const { registration } = await preparedSuccessor(of, "review-3");
    expect(await readSuccessor(of, "review-3", { ...registration, input: { ...registration.input, kind: "comments" } }))
      .toEqual({ ok: false, message: "successor source/roster/context bytes differ from frozen registration" });
  });
});
