/**
 * No protocol document tells the orchestrator to copy a request's text
 * (loom#258, acceptance 7.4; ADR-0119).
 *
 * A run-issued request's task is the engine's own composition. Under a Claude
 * Code or Pi parent the façade prints it as `LOOM_REVIEW_REQUEST: <id>` and the
 * spawn boundary recomposes the text from the run; under any other parent, and
 * for a retry the boundary cannot recompose, it prints the full text. Either
 * way the orchestrator passes the printed task unchanged and authors nothing.
 *
 * The rule has one statement, `/review-pr` step 4 (`RULE_DOC` at
 * `RULE_ANCHOR`). `SPAWN_PROTOCOL_DOCS` below is the one roster of the
 * documents that tell the orchestrator how to spawn an issued batch; each of
 * them links to that statement and adds only its own program's exceptions.
 * This suite holds the docs to it:
 *
 *  - the statement names the marker, the full-text cases and "never retype";
 *  - every roster doc links to the statement, and the link resolves;
 *  - every orchestrator doc that names a `spawn-batch` is on the roster or
 *    exempt with a reason, so a new protocol doc cannot skip the rule;
 *  - every concrete marker a governed doc shows reads as a marker through the
 *    one production reader, `parseReviewRequestMarker`, whatever fence it sits
 *    in (Pi's tool arguments included);
 *  - no governed doc instructs copying a request's task text;
 *  - an orchestrator doc that names an Agent `loom:<agent>`, as Claude Code
 *    launches it, also says how Pi does: by the bare name.
 */

import { posix } from "node:path";
import { describe, expect, it } from "vitest";
import { parseReviewRequestMarker, REVIEW_REQUEST_MARKER } from "../../src/core/review-request-marker";
import { readGovernedSources, type GovernedSource } from "../support/doc-wire-examples";

/** The one statement of how an issued request is spawned. */
const RULE_DOC = "commands/review-pr.md";
const RULE_HEADING = "## 4. Execute returned actions";
const RULE_ANCHOR = "4-execute-returned-actions";

/** The documents that tell the orchestrator how to spawn a façade's issued requests: the statement and its deferrers. */
const SPAWN_PROTOCOL_DOCS: readonly string[] = [
  RULE_DOC,
  "commands/security-audit.md",
  "commands/wave-gate.md",
  "docs/security-audit.md",
  "references/loom/plan-design-review-runbook.md",
  "skills/review-and-fix/SKILL.md",
];

/** Orchestrator docs that name a `spawn-batch` which carries no issued review request, and why. */
const NOT_REVIEW_BATCHES: readonly Readonly<{ file: string; reason: string }>[] = [
  {
    file: "references/loom/panel-runbook.md",
    reason: "the Architecture Panel Program's batch: the parent fills its phase templates, and it issues no review request",
  },
];

/** The directories whose Markdown an orchestrator follows as protocol. */
const ORCHESTRATOR_ROOTS = ["commands/", "skills/", "references/"];

// --- The copy-instruction detector ---
//
// A sentence-level reading of English, so it has limits, stated here rather
// than hidden: it knows the copying verbs below and the phrase "task text";
// a copy instruction phrased with neither ("type the request's prompt into the
// call") passes it. Its job is to keep the transcription wording the protocol
// docs carried before the marker from coming back.

/** A copying verb whose object, later in the same clause, is the task text. */
const COPY_CLAUSE = /\b(?:preserv|copy|copie|retain|keep|reproduc|transcrib|retyp|past)\w*\b[^.;:]*?\btask text\b/gi;

/**
 * Phrasings that are a transcription instruction whatever surrounds them: the
 * protocol says "exactly as printed", so "task verbatim" and "exact task text"
 * only ever named the copy the marker retired.
 */
const FIXED_PHRASES: readonly RegExp[] = [/\btask\s+(?:text\s+)?verbatim\b/i, /\bexact task text\b/i];

/**
 * A negation governs a copying verb only when it stands directly before it,
 * at most one word or a hyphenated prefix between ("never copy", "do not
 * simply copy", "must not hand-copy"). A negation elsewhere in the sentence
 * ("Do not skip any request: copy the task text.") exempts nothing.
 */
const GOVERNING_NEGATION = /\b(?:never|not|no|don't|cannot)\s+(?:[\w-]+\s+|\w+-)?$/i;

/** A Markdown text with its whitespace and hard wraps collapsed to single spaces. */
const unwrapped = (text: string): string => text.replace(/\s+/g, " ");

/** The prose sentences of a Markdown text. */
const sentencesOf = (text: string): readonly string[] =>
  unwrapped(text).split(/(?<=[.;!?])\s+/).filter((sentence) => sentence !== "");

/** Whether `sentence` instructs copying a request's task text. */
const instructsCopy = (sentence: string): boolean =>
  FIXED_PHRASES.some((phrase) => phrase.test(sentence)) ||
  [...sentence.matchAll(COPY_CLAUSE)].some((clause) => !GOVERNING_NEGATION.test(sentence.slice(0, clause.index)));

/** The sentences of `text` that instruct copying a request's task text. */
const copyInstructionsIn = (text: string): readonly string[] => sentencesOf(text).filter(instructsCopy);

// --- Links and markers ---

/** The repo-relative targets of `doc`'s Markdown links to `anchor`, resolved against the doc's directory. */
const linkTargetsTo = (doc: GovernedSource, anchor: string): readonly string[] =>
  [...doc.text.matchAll(/\]\(([^)#\s]*)#([^)\s]+)\)/g)]
    .filter((link) => link[2] === anchor)
    .map((link) => (link[1] === "" ? doc.file : posix.normalize(posix.join(posix.dirname(doc.file), link[1]))));

/** Every concrete marker line a text shows: the token, its colon and a value that is not a `<placeholder>`. */
const CONCRETE_MARKER = new RegExp(`${REVIEW_REQUEST_MARKER}: [^\\s"'\`<)][^\\s"'\`)]*`, "g");
const concreteMarkersIn = (text: string): readonly string[] => [...text.matchAll(CONCRETE_MARKER)].map((found) => found[0]);

const docs = readGovernedSources();
const docAt = (file: string): GovernedSource | undefined => docs.find((doc) => doc.file === file);

describe("the copy-instruction detector", () => {
  it.each([
    "Spawn the exact returned batch, preserving each request's Agent, model, required Skill, task text and `LOOM_REQUEST_ID`; on Pi send at most eight.",
    "spawn every request exactly as given, preserving its Agent, model, required Skill, task text, Context Packet reference, `LOOM_REQUEST_ID` and cwd.",
    "spawn each `loom:security-verifier-agent` request with its task verbatim, `resume` until `done`.",
    "The start returns a spawn batch; dispatch\n   each request with its task verbatim.",
    "Copy the exact task text into the Agent call.",
    "Do not skip any request: copy the task text.",
    "Copy the task text into the Agent call, not the marker.",
    "Do not worry about the text and copy the task text into the Agent call.",
    "Never pass the marker; paste the task text instead.",
  ])("flags a copy instruction, even beside a negation that does not govern it: %s", (text) => {
    expect(copyInstructionsIn(text)).toHaveLength(1);
  });

  it.each([
    "Never retype, rebuild, shorten or add to a request's text: the engine authors it.",
    "Do not copy the task text by hand; pass the printed line.",
    "The orchestrator must not hand-copy the task text.",
    "never retype or copy the task text.",
    "Under any other parent, `task` is the full issued text.",
    "Copy every line from the projection's footer section verbatim into your footer.",
    "report the failure verbatim and stop.",
  ])("leaves prose that forbids copying, or copies something else: %s", (text) => {
    expect(copyInstructionsIn(text)).toEqual([]);
  });
});

describe("the link and marker readers", () => {
  it("resolves a relative link against the linking doc's directory, and a bare anchor to the doc itself", () => {
    const doc = { file: "docs/x.md", text: "[a](../commands/review-pr.md#4-execute-returned-actions) [b](#4-execute-returned-actions) [c](y.md#other)" };
    expect(linkTargetsTo(doc, RULE_ANCHOR)).toEqual(["commands/review-pr.md", "docs/x.md"]);
  });

  it("reads concrete markers out of prose and JSON, and skips a placeholder", () => {
    const text = `\`${REVIEW_REQUEST_MARKER}: <request-id>\` and {"task": "${REVIEW_REQUEST_MARKER}: wave-request:ab:1"}`;
    expect(concreteMarkersIn(text)).toEqual([`${REVIEW_REQUEST_MARKER}: wave-request:ab:1`]);
  });
});

describe("no protocol document tells the orchestrator to copy request text", () => {
  it("finds no copy instruction in any governed doc", () => {
    expect(docs.flatMap((doc) => copyInstructionsIn(doc.text).map((sentence) => `${doc.file}: ${sentence}`))).toEqual([]);
  });

  it("reads every roster doc and every exemption", () => {
    expect([...SPAWN_PROTOCOL_DOCS, ...NOT_REVIEW_BATCHES.map(({ file }) => file)].filter((file) => docAt(file) === undefined)).toEqual([]);
  });

  it("states the rule once, at the anchor: the marker, the full-text cases and never retype", () => {
    const text = docAt(RULE_DOC)?.text ?? "";
    const start = text.indexOf(RULE_HEADING);
    expect(start, `${RULE_DOC} has no "${RULE_HEADING}"`).toBeGreaterThanOrEqual(0);
    const section = unwrapped(text.slice(start, text.indexOf("\n## ", start + 1)));
    for (const required of [REVIEW_REQUEST_MARKER, "any other parent", "spec-check retry", "security-verifier retry", "Never retype"]) {
      expect(section, required).toContain(required);
    }
  });

  it("has every other roster doc defer to the statement through a link that resolves to it", () => {
    const deferrers = SPAWN_PROTOCOL_DOCS.filter((file) => file !== RULE_DOC).flatMap((file) => docAt(file) ?? []);
    expect(deferrers.filter((doc) => !linkTargetsTo(doc, RULE_ANCHOR).includes(RULE_DOC)).map((doc) => doc.file)).toEqual([]);
  });

  it("leaves no orchestrator doc teaching a spawn-batch off the roster", () => {
    const unlisted = docs.filter((doc) =>
      ORCHESTRATOR_ROOTS.some((root) => doc.file.startsWith(root)) &&
      doc.text.includes("`spawn-batch`") &&
      !SPAWN_PROTOCOL_DOCS.includes(doc.file) &&
      !NOT_REVIEW_BATCHES.some(({ file }) => file === doc.file));
    expect(unlisted.map((doc) => doc.file)).toEqual([]);
  });

  it("shows only markers the one reader admits, in every governed doc and fence", () => {
    const shown = docs.flatMap((doc) => concreteMarkersIn(doc.text).map((marker) => ({ file: doc.file, marker })));
    const refused = shown.flatMap(({ file, marker }) => {
      const parsed = parseReviewRequestMarker(marker);
      return parsed.kind === "marker" ? [] : [`${file}: ${marker} -> ${JSON.stringify(parsed)}`];
    });
    expect(refused).toEqual([]);
    expect(shown.length).toBeGreaterThanOrEqual(2);
  });

  it("says how Pi names an Agent wherever it gives Claude Code's name", () => {
    const naming = docs.filter((doc) =>
      ORCHESTRATOR_ROOTS.some((root) => doc.file.startsWith(root)) && /`loom:[<a-z]/.test(doc.text));
    expect(naming.map(({ file }) => file)).toEqual(expect.arrayContaining([RULE_DOC, "commands/security-audit.md"]));
    const silent = naming.filter(({ text }) => !/\bunder Pi\b.{0,60}\bbare\b|\bbare\b.{0,60}\bunder Pi\b|`pi\.agent`/.test(unwrapped(text)));
    expect(silent.map(({ file }) => file)).toEqual([]);
  });

  it("gives every exemption a reason a reader can act on", () => {
    for (const { reason } of NOT_REVIEW_BATCHES) expect(reason.length, reason).toBeGreaterThanOrEqual(20);
  });
});
