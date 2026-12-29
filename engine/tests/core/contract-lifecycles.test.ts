/** The plan's lifecycles as a contract review shows them (ADR-0222): read whole, named with the plan they came from, and bounded. */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  LIFECYCLE_TEXT_BUDGET_UNITS, readLifecycles, renderLifecycleLens, type LifecycleReading, type PlanText,
} from "../../src/core/contract-lifecycles";
import { parsePlanLifecycleBlocks } from "../../src/core/parse-plan-models";
import { digest } from "../fixtures/acceptance-fixtures";
import { DELIVERY_BLOCK, DELIVERY_PLAN } from "../fixtures/delivery-lifecycle";

const plan = (text: string): PlanText => ({ path: "docs/plan.md", sha256: digest("a"), text });
const lens = (reading: LifecycleReading): string => renderLifecycleLens(reading).join("\n\n");

describe("parsePlanLifecycleBlocks", () => {
  it("gives each block whole, its fenced chart and its table included", () => {
    expect(parsePlanLifecycleBlocks(DELIVERY_PLAN)).toEqual({ ok: true, value: [{ id: "LC-1", title: "Delivery lifecycle", text: DELIVERY_BLOCK }] });
  });

  it("ends a block at the next one, at the next section, and at the end of the plan", () => {
    const second = "### LC-2: Refund\n\n| a | b |";
    for (const tail of ["", "\n", "\n\n## Invariants\n\n### INV-1: x\n"]) {
      expect(parsePlanLifecycleBlocks(`## Lifecycles\n\n${DELIVERY_BLOCK}\n\n${second}${tail}`)).toMatchObject({
        ok: true, value: [{ id: "LC-1", text: DELIVERY_BLOCK }, { id: "LC-2", title: "Refund", text: second }],
      });
    }
  });

  it("reads no block from a fenced example", () => {
    expect(parsePlanLifecycleBlocks("# Plan\n\n```\n## Lifecycles\n\n### LC-1: Example\n```\n\n## Notes\n")).toEqual({ ok: true, value: [] });
  });

  it.each([
    ["an unterminated fence", "```\nan example\n\n## Lifecycles\n\n### LC-1: Hidden\n", "unterminated code fence"],
    ["a near-miss section heading", "## Lifecycle\n\n### Delivery\n", "near-miss section heading '## Lifecycle'"],
    ["a section heading with more words", "## Lifecycles (draft)\n", "near-miss section heading '## Lifecycles (draft)'"],
    ["an empty section", "## Lifecycles\n\nTo be written.\n", "'## Lifecycles' section is declared but contains no '### ' blocks"],
    ["a block that is no LC-N", "## Lifecycles\n\n### Delivery\n", "heading '### Delivery' inside '## Lifecycles'"],
    ["a block outside the section", "## Notes\n\n### LC-2: Stray\n", "heading '### LC-2: Stray' found outside its '## Lifecycles' section"],
    ["a machine file outside the section", "## Notes\n\n**Machine file:** `src/m.ts`\n", "'**Machine file:**' line found outside a '## Lifecycles' section"],
  ])("refuses a plan with %s, which may hide a lifecycle, and names it", (_what, body, named) => {
    for (const before of ["", `## Lifecycles\n\n${DELIVERY_BLOCK}\n\n`]) {
      if (before !== "" && body.startsWith("## Lifecycles\n")) continue;
      expect(parsePlanLifecycleBlocks(`# Plan\n\n${before}${body}`)).toEqual({ ok: false, error: expect.stringContaining(named) });
    }
  });

  it("names every one of them", () => {
    expect(parsePlanLifecycleBlocks("# Plan\n\n## Lifecycle\n\n### LC-1: A\n")).toEqual({ ok: false, error: expect.stringMatching(/'## Lifecycle' .*; heading '### LC-1: A'/) });
  });

  it("is not stopped by the strays of the other models", () => {
    const others = "## Pipelines\n\n## Invariants\n\n## Contracts\n\n### Delivery types\n\n## Notes\n\n### INV-1: stray\n\n**Tier:** T0\n";
    expect(parsePlanLifecycleBlocks(`# Plan\n\n${others}`)).toEqual({ ok: true, value: [] });
    expect(parsePlanLifecycleBlocks(`# Plan\n\n## Lifecycles\n\n${DELIVERY_BLOCK}\n\n${others}`)).toMatchObject({ ok: true, value: [{ id: "LC-1" }] });
  });

  it("gives back every block it is given, in order, whatever their prose", () => {
    const prose = fc.stringMatching(/^[a-z |.-]{1,40}$/).filter((line) => line.trim() !== "");
    fc.assert(fc.property(fc.array(fc.array(prose, { minLength: 1, maxLength: 4 }), { minLength: 1, maxLength: 5 }), (bodies) => {
      const blocks = bodies.map((lines, index) => `### LC-${index + 1}: T${index + 1}\n\n${lines.join("\n")}`.trimEnd());
      const parsed = parsePlanLifecycleBlocks(`## Lifecycles\n\n${blocks.join("\n\n")}\n\n## Contracts\n`);
      expect(parsed.ok && parsed.value.map(({ text }) => text)).toEqual(blocks);
    }));
  });
});

describe("readLifecycles", () => {
  const declared = (accepted: string | null) => ({
    kind: "declared", plan: { path: "docs/plan.md", sha256: digest("a"), accepted }, lifecycles: [{ id: "LC-1", title: "Delivery lifecycle", text: DELIVERY_BLOCK }],
  });

  it("names the plan it read and the digest its design review accepted, when there is one", () => {
    expect(readLifecycles(plan(DELIVERY_PLAN), undefined)).toEqual(declared(null));
    expect(readLifecycles(plan(DELIVERY_PLAN), { status: "required" })).toEqual(declared(null));
    expect(readLifecycles(plan(DELIVERY_PLAN), { status: "accepted", planSha256: digest("b"), runId: "run-1" as never, resultDigest: digest("c") }))
      .toEqual(declared(digest("b")));
  });

  it("is none for a plan that declares no lifecycle, and unread for one that cannot be parsed", () => {
    expect(readLifecycles(plan("# Plan\n\n## Contracts\n"), undefined)).toEqual({ kind: "none" });
    expect(readLifecycles(plan("```\n"), undefined))
      .toEqual({ kind: "unread", reason: expect.stringMatching(/^docs\/plan\.md: unterminated code fence/) });
  });
});

describe("renderLifecycleLens", () => {
  const read = (text: string, accepted?: string): LifecycleReading =>
    readLifecycles(plan(text), accepted === undefined ? undefined : { status: "accepted", planSha256: accepted as never, runId: "run-1" as never, resultDigest: digest("c") });

  it("adds nothing when the plan declares no lifecycle", () => {
    expect(renderLifecycleLens({ kind: "none" })).toEqual([]);
  });

  it("shows the block word for word, with the plan's digest and what to ask of it", () => {
    const text = lens(read(DELIVERY_PLAN));
    for (const part of [DELIVERY_BLOCK, `\`docs/plan.md\` (sha256:${digest("a")})`, "follow every transition",
      "Does the target state carry what later transitions need?", "Is each state and event representable, and no other?", "machine file"]) {
      expect(text).toContain(part);
    }
    expect(text).not.toContain("changed after its design review");
  });

  it("says when the plan is no longer the text its design review accepted", () => {
    expect(lens(read(DELIVERY_PLAN, digest("a")))).toBe(lens(read(DELIVERY_PLAN)));
    expect(lens(read(DELIVERY_PLAN, digest("b")))).toContain(`changed after its design review accepted sha256:${digest("b")}`);
  });

  it("says that it could not read them, and why", () => {
    expect(lens({ kind: "unread", reason: "docs/plan.md: ENOENT" })).toContain("could not be read (docs/plan.md: ENOENT)");
  });

  it("names lifecycles that are too long to show and where to read them, and shows them up to the limit", () => {
    const head = "### LC-1: Long\n\n";
    const sized = (units: number): LifecycleReading => read(`## Lifecycles\n\n${head}${"x".repeat(units - head.length)}\n`);
    const within = lens(sized(LIFECYCLE_TEXT_BUDGET_UNITS));
    expect(within).toContain("xxxx");
    expect(within).not.toContain("not shown here");
    const over = lens(sized(LIFECYCLE_TEXT_BUDGET_UNITS + 1));
    expect(over).not.toContain("xxxx");
    expect(over).toContain(`LC-1 take ${LIFECYCLE_TEXT_BUDGET_UNITS + 1} characters, over the ${LIFECYCLE_TEXT_BUDGET_UNITS} a review shows, and are not shown here`);
    expect(over).toContain("Read the `## Lifecycles` section of `docs/plan.md`");
    expect(over).toContain("follow every transition");
  });

  it("counts every block against the limit together", () => {
    const half = "x".repeat(LIFECYCLE_TEXT_BUDGET_UNITS / 2);
    const text = lens(read(`## Lifecycles\n\n### LC-1: A\n\n${half}\n\n### LC-2: B\n\n${half}\n`));
    expect(text).toContain("LC-1, LC-2 take ");
  });
});
