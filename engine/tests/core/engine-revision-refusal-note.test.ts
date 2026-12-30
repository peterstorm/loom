/**
 * loom#245: an engine-revision refusal becomes a note for the orchestrating
 * model, naming both revisions and the exact recovery.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  ENGINE_REVISION_REFUSAL_HEADING,
  heldEngineRevisionRefusals,
  parseEngineRevisionRefusalNote,
  renderEngineRevisionRefusals,
  type EngineRevisionRefusalNote,
  type PinAtDrain,
  type PinnedEngineObservation,
} from "../../src/core/engine-revision-refusal-note";
import { engineRevisionOf } from "../../src/core/engine-revision-pin";
import { parseLoomPackageRoot } from "../../src/core/loom-cli-command";

const REV_A = engineRevisionOf(`sha256:${"a".repeat(64)}`);
const REV_B = engineRevisionOf(`sha256:${"b".repeat(64)}`);
const ADOPT_COMMAND = `bun '/plugins/loom/engine/src/cli.ts' helper orchestration adopt-engine-revision --reason "<why this engine>"`;
const ADOPT = { ok: true, value: ADOPT_COMMAND } as const;

const note = (overrides: Partial<EngineRevisionRefusalNote> = {}): EngineRevisionRefusalNote => ({
  kind: "engine-revision-refused",
  hook: "subagent-stop/dispatch",
  agentId: "agent-7",
  statePath: "/work/repo/.claude/state/active_task_graph.json",
  mismatch: { pinned: REV_A, running: REV_B },
  pinnedEngine: { kind: "absent", root: `/home/u/.cache/loom/engines/${"a".repeat(64)}` },
  ...overrides,
});

describe("parseEngineRevisionRefusalNote", () => {
  const observations = fc.oneof(
    fc.constant<PinnedEngineObservation>({ kind: "store-off" }),
    fc.record({ kind: fc.constantFrom("absent" as const, "present" as const), root: fc.stringMatching(/^\/[a-z/]{1,20}$/) }),
    fc.record({ kind: fc.constant("unknown" as const), reason: fc.stringMatching(/^[a-z ]{1,20}$/) }),
  );

  it("property: a note survives its sidecar's JSON round trip", () => {
    fc.assert(fc.property(
      fc.constantFrom([REV_A, REV_B] as const, [REV_B, REV_A] as const), fc.option(fc.stringMatching(/^[a-z0-9-]{1,12}$/), { nil: null }), observations,
      ([pinned, running], agentId, pinnedEngine) => {
        const original = note({ mismatch: { pinned, running }, agentId, pinnedEngine });
        expect(parseEngineRevisionRefusalNote(JSON.parse(JSON.stringify(original)))).toEqual(original);
      },
    ));
  });

  it.each<[string, unknown]>([
    ["a stop-check note", { taskId: "T2", message: "m" }],
    ["another kind", { ...note(), kind: "stop-check" }],
    ["a revision that is no runtime revision", { ...note(), mismatch: { pinned: "HEAD", running: REV_B } }],
    ["one revision named twice, which is no mismatch", { ...note(), mismatch: { pinned: REV_A, running: REV_A } }],
    ["an empty hook", { ...note(), hook: "" }],
    ["an empty agent id", { ...note(), agentId: "" }],
    ["an unknown pinned-engine kind", { ...note(), pinnedEngine: { kind: "elsewhere", root: "/x" } }],
    ["a copy with no root", { ...note(), pinnedEngine: { kind: "absent" } }],
  ])("is null for %s", (_label, raw) => {
    expect(parseEngineRevisionRefusalNote(raw)).toBeNull();
  });
});

describe("heldEngineRevisionRefusals", () => {
  it("keeps a note while its graph is still pinned where it was refused, or cannot be read", () => {
    const pins: Record<string, PinAtDrain> = {
      "/still": { kind: "pinned", revision: REV_A },
      "/adopted": { kind: "pinned", revision: REV_B },
      "/archived": { kind: "unpinned" },
      "/unreadable": { kind: "unreadable" },
    };
    const notes = Object.keys(pins).map((statePath) => note({ statePath }));
    expect(heldEngineRevisionRefusals(notes, (path) => pins[path]!).map(({ statePath }) => statePath)).toEqual(["/still", "/unreadable"]);
  });
});

describe("renderEngineRevisionRefusals", () => {
  it("names the hook, the agent, the graph, both revisions, the missing copy and the exact recovery", () => {
    const rendered = renderEngineRevisionRefusals([note()], ADOPT);
    expect(rendered).not.toBeNull();
    expect(rendered!.split("\n")[0]).toBe(ENGINE_REVISION_REFUSAL_HEADING);
    for (const fragment of [
      "subagent-stop/dispatch (agent agent-7)",
      `/work/repo/.claude/state/active_task_graph.json is pinned to ${REV_A}`,
      `the hook ran ${REV_B}`,
      "No materialized copy of the pinned engine exists",
      `  ${ADOPT_COMMAND}`,
      "its Task keeps its reservation, which the next dispatch reclaims as `unclaimed` once its start window has passed " +
        "and no implementation agent on the graph could still be serving it",
      "dispatched again from its brief",
    ]) expect(rendered).toContain(fragment);
  });

  it("says why the hook ran another engine, for every observation of the pinned one", () => {
    expect(renderEngineRevisionRefusals([note({ pinnedEngine: { kind: "store-off" } })], ADOPT)).toContain("LOOM_ENGINE_STORE=off");
    expect(renderEngineRevisionRefusals([note({ pinnedEngine: { kind: "present", root: "/s/a" } })], ADOPT)).toContain("materialized at /s/a");
    expect(renderEngineRevisionRefusals([note({ pinnedEngine: { kind: "unknown", reason: "bad store" } })], ADOPT)).toContain("(bad store)");
    expect(renderEngineRevisionRefusals([note({ agentId: null, hook: "pre-tool-use/validate-task-execution" })], ADOPT))
      .toContain("- pre-tool-use/validate-task-execution: ");
  });

  it("still tells the refusal, and why it cannot spell the adoption, when the entered package has no usable root", () => {
    const rendered = renderEngineRevisionRefusals([note()], parseLoomPackageRoot("plugins/loom"));
    for (const fragment of [
      ENGINE_REVISION_REFUSAL_HEADING,
      `the hook ran ${REV_B}`,
      "restore the pinned engine, or continue on the running one with `helper orchestration adopt-engine-revision`",
      'Loom cannot print that command: the Loom package root "plugins/loom" must be an absolute path',
      "LOOM_ENGINE_LAUNCHER_ROOT",
      "dispatched again from its brief",
    ]) expect(rendered).toContain(fragment);
    expect(rendered).not.toContain("cli.ts");
  });

  it("renders nothing for no notes", () => {
    expect(renderEngineRevisionRefusals([], ADOPT)).toBeNull();
    expect(renderEngineRevisionRefusals([], parseLoomPackageRoot("plugins/loom"))).toBeNull();
  });
});
