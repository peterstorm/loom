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

/** What an operation that ends `taskId`'s attestation mode tells the operator, by whether the replaced policy was recorded. */
export const RESTORED_NOTE = (taskId: string): string => `Left attestation mode: ${taskId}. The verification policy attest replaced is back.`;
export const UNRECORDED_NOTE = (taskId: string): string => `Left attestation mode: ${taskId}. The engine that armed it did not record the verification policy it replaced, so new tests stay waived`;
