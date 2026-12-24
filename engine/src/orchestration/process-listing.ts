/** Reads what the system says of every process: one file of each on Linux, `ps` elsewhere. */
import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { promisify } from "node:util";

/** How long one listing may take. It takes milliseconds, and a command that is to be stopped waits for it. */
export const LISTING_LIMIT_MS = 2_000;

/** A process may end between the listing and its reading; any other failure leaves the listing unknown. */
function nullOnceEnded(cause: unknown): null {
  if (cause instanceof Error && "code" in cause && (cause.code === "ENOENT" || cause.code === "ESRCH")) return null;
  throw cause;
}

/** `parse` of the file called `file` of every process in the process file system mounted at `proc`; what it reads as null is left out. */
export async function readEachProcess<T>(proc: string, file: string, parse: (text: string) => T | null): Promise<readonly T[]> {
  const pids = (await readdir(proc)).filter((name) => /^\d+$/u.test(name));
  const read = await Promise.all(pids.map((pid) => readFile(`${proc}/${pid}/${file}`, "utf8").then(parse, nullOnceEnded)));
  return read.filter((process) => process !== null);
}

/** What `ps` prints in these columns for every process, in one language whatever the user's. */
export const psList = async (columns: string): Promise<string> =>
  (await promisify(execFile)("ps", ["-A", "-o", columns],
    { maxBuffer: 16 * 1024 * 1024, env: { ...process.env, LC_ALL: "C" }, timeout: LISTING_LIMIT_MS, killSignal: "SIGKILL" })).stdout;
