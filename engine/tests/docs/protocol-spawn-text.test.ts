/**
 * No protocol document tells the orchestrator to copy a request's text
 * (loom#258, acceptance 7.4; ADR-0119).
 *
 * A run-issued request's task is the engine's own composition. Under a Claude
 * Code or Pi parent the façade prints it as `LOOM_REVIEW_REQUEST: <id>` and the
 * spawn boundary recomposes the text from the run; under any other parent it
 * prints the full text. Either way the orchestrator passes the printed task
 * unchanged and authors nothing. The protocol documents once said "preserve
 * the task text" and "spawn it with its task verbatim", which taught the
 * transcription the marker retired, so this suite holds the docs to the shipped
 * behaviour from both sides:
 *
 *  - no governed doc instructs copying request task text, and
 *  - every doc that tells the orchestrator how to spawn an issued batch states
 *    the marker rule (names the marker, forbids retyping), and no other doc
 *    teaches a review `spawn-batch` without being listed here or deferring to
 *    one that is.
 */

import { describe, expect, it } from "vitest";
import { REVIEW_REQUEST_MARKER } from "../../src/core/review-request-marker";
import { readGovernedSources, type GovernedSource } from "../support/doc-wire-examples";

/** The documents that tell the orchestrator how to spawn a façade's issued requests. */
const SPAWN_PROTOCOL_DOCS: readonly string[] = [
  "commands/review-pr.md",
  "commands/security-audit.md",
  "commands/wave-gate.md",
  "docs/security-audit.md",
  "skills/review-and-fix/SKILL.md",
];

/** The anchor of the one full statement of the rule a doc may defer to instead. */
const RULE_ANCHOR = "review-pr.md#4-execute-returned-actions";

/** Orchestrator docs that name a `spawn-batch` which carries no issued review request, and why. */
const NOT_REVIEW_BATCHES: readonly Readonly<{ file: string; reason: string }>[] = [
  {
    file: "references/loom/panel-runbook.md",
    reason: "the Architecture Panel Program's batch: the parent fills its phase templates, and it issues no review request",
  },
];

/** The directories whose Markdown an orchestrator follows as protocol. */
const ORCHESTRATOR_ROOTS = ["commands/", "skills/", "references/"];

/**
 * An instruction to copy a request's task text: a copying verb ahead of
 * "task text" in one sentence, or a task to be passed "verbatim".
 */
const COPY_INSTRUCTIONS: readonly RegExp[] = [
  /\b(?:preserv|copy|copie|retain|keep|reproduc|transcrib|retyp)\w*\b[^.;]*\btask text\b/i,
  /\btask\s+(?:text\s+)?verbatim\b/i,
  /\bexact task text\b/i,
];

/** A sentence that forbids what it names is not an instruction to do it. */
const NEGATION = /\b(?:never|not|no)\b|n't\b/i;

/** A Markdown text with its whitespace and hard wraps collapsed to single spaces. */
const unwrapped = (text: string): string => text.replace(/\s+/g, " ");

/** The prose sentences of a Markdown text. */
const sentencesOf = (text: string): readonly string[] =>
  unwrapped(text).split(/(?<=[.;!?])\s+/).filter((sentence) => sentence !== "");

/** The sentences of `text` that instruct copying a request's task text. */
const copyInstructionsIn = (text: string): readonly string[] =>
  sentencesOf(text).filter((sentence) => !NEGATION.test(sentence) && COPY_INSTRUCTIONS.some((rule) => rule.test(sentence)));

/** What a spawn protocol doc is missing of the marker rule. */
const missingRule = (doc: GovernedSource): readonly string[] => [
  ...(doc.text.includes(REVIEW_REQUEST_MARKER) ? [] : [`${doc.file} never names ${REVIEW_REQUEST_MARKER}`]),
  ...(/\bnever retype\b/i.test(unwrapped(doc.text)) ? [] : [`${doc.file} never says "Never retype"`]),
];

const docs = readGovernedSources();

describe("the copy-instruction detector", () => {
  it.each([
    "Spawn the exact returned batch, preserving each request's Agent, model, required Skill, task text and `LOOM_REQUEST_ID`; on Pi send at most eight.",
    "spawn every request exactly as given, preserving its Agent, model, required Skill, task text, Context Packet reference, `LOOM_REQUEST_ID` and cwd.",
    "spawn each `loom:security-verifier-agent` request with its task verbatim, `resume` until `done`.",
    "The start returns a spawn batch; dispatch\n   each request with its task verbatim.",
    "Copy the exact task text into the Agent call.",
  ])("flags the instructions the protocol docs carried before the marker: %s", (text) => {
    expect(copyInstructionsIn(text)).toHaveLength(1);
  });

  it.each([
    "Never retype, rebuild, shorten or add to a request's text: the engine authors it.",
    "Do not copy the task text by hand; pass the printed line.",
    "Under any other parent, `task` is the full issued text.",
    "Copy every line from the projection's footer section verbatim into your footer.",
    "report the failure verbatim and stop.",
  ])("leaves prose that forbids copying, or copies something else: %s", (text) => {
    expect(copyInstructionsIn(text)).toEqual([]);
  });
});

describe("no protocol document tells the orchestrator to copy request text", () => {
  it("finds no copy instruction in any governed doc", () => {
    expect(docs.flatMap((doc) => copyInstructionsIn(doc.text).map((sentence) => `${doc.file}: ${sentence}`))).toEqual([]);
  });

  it("reads every listed spawn protocol doc", () => {
    const files = new Set(docs.map((doc) => doc.file));
    expect(SPAWN_PROTOCOL_DOCS.filter((file) => !files.has(file))).toEqual([]);
    expect(NOT_REVIEW_BATCHES.filter(({ file }) => !files.has(file))).toEqual([]);
  });

  it("states the marker rule in every spawn protocol doc: pass the printed line, never retype", () => {
    expect(docs.filter((doc) => SPAWN_PROTOCOL_DOCS.includes(doc.file)).flatMap(missingRule)).toEqual([]);
  });

  it("leaves no orchestrator doc teaching a review spawn-batch without the rule", () => {
    const unlisted = docs.filter((doc) =>
      ORCHESTRATOR_ROOTS.some((root) => doc.file.startsWith(root)) &&
      doc.text.includes("`spawn-batch`") &&
      !SPAWN_PROTOCOL_DOCS.includes(doc.file) &&
      !doc.text.includes(RULE_ANCHOR) &&
      !NOT_REVIEW_BATCHES.some(({ file }) => file === doc.file));
    expect(unlisted.map((doc) => doc.file)).toEqual([]);
  });

  it("gives every exemption a reason a reader can act on", () => {
    for (const { reason } of NOT_REVIEW_BATCHES) expect(reason.length, reason).toBeGreaterThanOrEqual(20);
  });
});
