/** What an operation wrote to stdout while it ran, beside what it returned. Stdout is restored however it ends. */
import { vi } from "vitest";

export async function printedBy<T>(run: () => Promise<T>): Promise<Readonly<{ result: T; printed: string }>> {
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  try {
    const result = await run();
    return { result, printed: stdout.mock.calls.map(([chunk]) => String(chunk)).join("") };
  } finally {
    stdout.mockRestore();
  }
}
