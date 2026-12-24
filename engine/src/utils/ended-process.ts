/** Reading a process's own file fails once the process has ended, which any process may do between being listed and being read: `null` for that, and any other failure as it was. */
export function nullOnceEnded(cause: unknown): null {
  if (cause instanceof Error && "code" in cause && (cause.code === "ENOENT" || cause.code === "ESRCH")) return null;
  throw cause;
}
