/**
 * What a failed testcase shows of why it failed (loom#250): enough to tell a
 * test that ran into missing behaviour from one that broke before it got there.
 * Measured over the JUnit reports of Vitest 3, Bun 1.4, Surefire 3.5, Mocha 11
 * and Node 22, and over fast-check 3 and 4. Pure and total.
 */

/**
 * - `assertion`: an assertion failed, or a property returned false.
 * - `stub`: an engine stub's `unimplemented: <name>` marker is in the text.
 * - `unstated`: no cause was read: the report leaves out what a property
 *   failed of (Bun), or its reader takes none from it (Vitest JSON).
 * - `other`: anything else was thrown, a time limit included.
 */
export type FailureSign = "assertion" | "stub" | "unstated" | "other";

/** What a report wrote for one failure: its `type`, its `message`, and the text of its element. */
export type FailureText = Readonly<{ type: string | null; message: string | null; text: string }>;

const STUB_MARKER = /\bunimplemented: \S/u;
/**
 * Assertion failures by type name, read anywhere in the failure: Mocha writes
 * no type, Node writes one of its own, and a property's is in its
 * cause. A Testing Library query that found nothing is one.
 */
const ASSERTION = /Assertion\w*Error|ComparisonFailure|MultipleFailuresError|TestingLibraryElementError/u;
/** fast-check's own failure, which wraps the one that made the property fail. */
const FAILED_PROPERTY = "Property failed after";
/** The line that names it: fast-check 4's error cause, or fast-check 3's own message. */
const PROPERTY_CAUSE = /^\s*(?:Caused by:|Got) /mu;
const RETURNED_FALSE = "Property failed by returning false";

export function failureSign({ type, message, text }: FailureText): FailureSign {
  const said = [type ?? "", message ?? "", text].join("\n");
  if (STUB_MARKER.test(said)) return "stub";
  if (ASSERTION.test(said) || said.includes(RETURNED_FALSE)) return "assertion";
  const causeMissing = said.trim() === "" || (said.includes(FAILED_PROPERTY) && !PROPERTY_CAUSE.test(said));
  return causeMissing ? "unstated" : "other";
}
