/**
 * What a failed testcase shows of why it failed (loom#250): enough to tell a
 * test that ran into missing behaviour from one that broke before it got there.
 * Measured over the JUnit reports of Vitest 3, Bun 1.4 and Surefire 3.5. Pure and total.
 */

/**
 * - `assertion`: an assertion failed, or a property returned false.
 * - `stub`: an engine stub's `unimplemented: <name>` marker is in the text.
 * - `unstated`: the report gives no cause: it writes none (Vitest JSON), or
 *   it leaves out what a property failed of (Bun).
 * - `other`: anything else was thrown, a time limit included.
 */
export type FailureSign = "assertion" | "stub" | "unstated" | "other";

/** What a report wrote for one failure: its `type`, its `message`, and the text of its element. */
export type FailureText = Readonly<{ type: string | null; message: string | null; text: string }>;

const STUB_MARKER = /\bunimplemented: \S/u;
/** Assertion failures by type name. A Testing Library query that found nothing is one. */
const ASSERTION = /Assertion\w*Error|ComparisonFailure|MultipleFailuresError|TestingLibraryElementError/u;
/** fast-check's own failure, which wraps the one that made the property fail. */
const FAILED_PROPERTY = "Property failed after";
const PROPERTY_CAUSE = /Caused by: (.*)/u;
const RETURNED_FALSE = "Property failed by returning false";

export function failureSign({ type, message, text }: FailureText): FailureSign {
  const said = `${message ?? ""}\n${text}`;
  if (STUB_MARKER.test(said)) return "stub";
  if (ASSERTION.test(type ?? "")) return "assertion";
  if (said.includes(FAILED_PROPERTY)) {
    const cause = PROPERTY_CAUSE.exec(said)?.[1];
    if (cause === undefined) return "unstated";
    return ASSERTION.test(cause) || cause.includes(RETURNED_FALSE) ? "assertion" : "other";
  }
  return type === null && said.trim() === "" ? "unstated" : "other";
}
