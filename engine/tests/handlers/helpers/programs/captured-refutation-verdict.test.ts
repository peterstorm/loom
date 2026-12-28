/** A verifier's stored bytes reach the panel with the source capture recorded for them (ADR-0212). */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { captureSourcePath, EXTRACTION_SOURCE } from "../../../../src/core/accepted-source";
import { parseFinalPayload } from "../../../../src/core/harness-capture";
import { startPersistentRefutationPanel } from "../../../../src/core/persistent-panel";
import { submitCapturedRefutationVerdict } from "../../../../src/handlers/helpers/programs/refutation-requests";
import { publishCaptureSource } from "../../../../src/orchestration/capture-source-store";
import { createRunDirectory } from "../../../../src/orchestration/run-directory-handle";
import { emissionSource } from "../../../fixtures/accepted-source";
import { canonicalTempDir } from "../../../fixtures/canonical-temp-dir";
import { createPanelPublications } from "../../../fixtures/panel-authority";
import { value } from "../../../fixtures/parse-result";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const { refutationPanelFixture, resolver } = createPanelPublications();

function panelRun(runId: string) {
  const root = canonicalTempDir("loom-captured-verdict-");
  roots.push(root);
  const handle = value(createRunDirectory(root, runId));
  const { authority, requests: [request] } = refutationPanelFixture(runId, ["reproduction", "intent"]);
  const text = JSON.stringify({ criterion: authority.lenses[0],
    verdicts: authority.findings.map(({ id }) => ({ finding_id: id, verdict: "upheld", reasoning: "it is still there" })) });
  const payload = value(parseFinalPayload([{ origin: "content[0].text", text }]));
  const submit = () => submitCapturedRefutationVerdict(handle, startPersistentRefutationPanel(authority).state, resolver, request!, new TextEncoder().encode(text));
  return { handle, authority: request!.authority, payload, submit };
}

describe("submitCapturedRefutationVerdict", () => {
  it("records the verdict as the tool's when capture recorded that for its bytes, and as extracted when it recorded nothing", async () => {
    const run = panelRun("run.captured-verdict");
    expect(value(run.submit()).recordedEvent).toMatchObject({ type: "refutation-verdict-accepted", source: EXTRACTION_SOURCE });
    value(await publishCaptureSource(run.handle, run.authority, "pi", emissionSource("call-1"), run.payload));
    expect(value(run.submit()).recordedEvent).toMatchObject({ type: "refutation-verdict-accepted", source: emissionSource("call-1") });
  });

  it("refuses the drive over a damaged record, recording no event against the attempt", () => {
    const run = panelRun("run.captured-verdict-damaged");
    const record = join(run.handle.runDirectory, "artifacts", captureSourcePath(run.authority.requestId, run.payload.digest));
    mkdirSync(dirname(record), { recursive: true });
    writeFileSync(record, "{ not json");
    expect(run.submit()).toMatchObject({ ok: false, error: { kind: "invalid-authority", message: expect.stringContaining("is not JSON") } });
  });
});
