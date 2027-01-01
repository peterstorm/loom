/**
 * What both hook programs of a CLI program that runs as a Pi child do: hand the
 * payload to the process that judges the child (`pi/cli-child-bridge.ts`) and give the
 * program its answer. Plain JavaScript that imports nothing of the engine, since
 * it starts twice for every tool call.
 */
import { request } from "node:http";

const read = async (stream) => {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
};

/**
 * Ends this process with the judge's answer. Whatever goes wrong before that goes to
 * `failed`, which has to end it: each program says there what no answer means.
 */
export async function answerFromJudge(path, failed) {
  const [, , socketPath, waitMs] = process.argv;
  process.on("uncaughtException", (error) => failed(error.message));
  process.on("unhandledRejection", (error) => failed(String(error)));
  setTimeout(() => failed("no answer in time"), Number(waitMs));

  const payload = await read(process.stdin);
  const asked = request({ socketPath, path, method: "POST" }, async (response) => {
    const { exit, stdout, stderr } = JSON.parse(await read(response));
    if (response.statusCode !== 200 || (exit !== 0 && exit !== 2) || typeof stdout !== "string" || typeof stderr !== "string") failed("the answer makes no sense");
    // Each text is out before the exit: a pipe takes a long one in pieces.
    process.stderr.write(stderr, () => process.stdout.write(stdout, () => process.exit(exit)));
  });
  asked.on("error", (error) => failed(error.message));
  asked.end(payload);
}
