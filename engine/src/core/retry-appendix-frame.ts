/**
 * One retry appendix's fixed frame around its single variable fact: the bytes
 * before the diagnostic, the bytes after it, and how the diagnostic itself
 * becomes bytes (`encode`). A writer is exactly `before + encode(diagnostic) +
 * after`, so the full text and the frame are ONE definition — never two — and a
 * reader that must not know the diagnostic (Pi's dispatch check) can still
 * prove the frame around it.
 *
 * Leaf module: the frame type and its one joiner are shared by the writers
 * (`reviewer-retry.ts`) and the dispatch reader (`spawn-task-text.ts`), and
 * neither of those may import the other (the emission-capability seam between
 * them closes a cycle). Nothing here imports anything.
 */

export type DiagnosticFrame = Readonly<{
  before: string;
  after: string;
  encode: (diagnostic: string) => string;
}>;

/** The appendix text one frame produces for `diagnostic`. */
export function frameText(frame: DiagnosticFrame, diagnostic: string): string {
  return frame.before + frame.encode(diagnostic) + frame.after;
}
