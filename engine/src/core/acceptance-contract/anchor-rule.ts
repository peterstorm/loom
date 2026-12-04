/**
 * The Acceptance Anchor Rule: which of its file's declared Requirements an
 * acceptance testcase decides. A testcase decides an anchor its own file
 * declares exactly when its name holds that id immediately followed by a
 * colon (`AS-003: …`, anywhere in the name). Nothing else anchors: an id the
 * file does not declare, an id outside the coverable grammar (`SC-010`,
 * `NFR-024`), or an id followed by anything but a colon (`FR-052, SC-010: …`
 * names nothing for FR-052).
 *
 * The one statement of the rule. The Wave Gate (its unanchored refusal and
 * the roster it records), the affected stop check at a contract Task's stop,
 * and the contract Task's brief all read it here, so the text an implementer
 * is given, the check at its stop and the gate cannot disagree.
 *
 * Pure.
 */

import type { NonEmpty } from "../orchestration-contract";
import { COVERABLE_ANCHOR_ID } from "./model";

/** The pattern of an anchor mention inside a testcase name: a coverable id
 *  immediately followed by `:`. Exported as source text, never as a global
 *  RegExp, so no reader can share or advance its `lastIndex`. */
export const ANCHOR_MENTION_SOURCE = String.raw`\b(${COVERABLE_ANCHOR_ID}):`;

/** The required form, as every reader of the rule writes it. */
export const ANCHOR_FORM = "<ANCHOR>: …";

/** The declared anchors a testcase name decides, in name order, each once. */
export function testcaseAnchors(name: string, fileAnchors: readonly string[]): readonly string[] {
  const mentions = name.matchAll(new RegExp(ANCHOR_MENTION_SOURCE, "g"));
  return [...new Set([...mentions].map((mention) => mention[1]))]
    .filter((anchor) => fileAnchors.includes(anchor));
}

/** Whether a testcase name decides none of its file's declared anchors: what
 *  the Wave Gate refuses as `acceptance-testcase-unanchored`. */
export const isUnanchored = (name: string, fileAnchors: readonly string[]): boolean =>
  testcaseAnchors(name, fileAnchors).length === 0;

/** Whether a testcase name decides `anchor`. A declared anchor that no
 *  collected testcase of its file decides is `acceptance-anchor-untested`. */
export const decidesAnchor = (name: string, anchor: string): boolean =>
  testcaseAnchors(name, [anchor]).length > 0;

/**
 * Why a testcase anchors nothing, and what its name must hold instead: the
 * one sentence the gate's diagnostic and the stop check's block both write.
 * `anchors` are the declared anchors of the testcase's own file.
 */
export const unanchoredReason = (anchors: NonEmpty<string>): string =>
  `names none of its file's declared anchors (${anchors.join(", ")}): the name must hold one of them ` +
  `immediately followed by a colon, '${ANCHOR_FORM}' (e.g. '${anchors[0]}: …')`;

/** The rule as a contract Task's brief states it, before its per-file anchor lists. */
export const ANCHOR_RULE_BRIEF =
  `Every testcase name must hold one of its own file's declared anchors immediately followed by a colon: \`${ANCHOR_FORM}\` ` +
  `(the engine matches \`/${ANCHOR_MENTION_SOURCE}/\`, anywhere in the name, e.g. \`payload > AS-003: one call wins\`). ` +
  "An id the file does not declare, an SC- or NFR- id, or an id followed by anything but a colon (`FR-052, SC-010: …` anchors nothing) " +
  "decides no Requirement, and the Wave Gate refuses such a testcase.";
