/**
 * The hook command of a CLI program that runs as a Pi child: hands the payload to
 * the process that judges the call (`pi/cli-child-bridge.ts`) and gives the
 * program its answer. Plain JavaScript without imports of ours, since it starts
 * twice for every tool call.
 *
 * Everything that goes wrong ends in exit 2: the only exit `claude` takes for a
 * refusal, and no answer to `agy`, which then runs nothing.
 */
import { request } from "node:http";

const [, , socketPath, waitMs] = process.argv;

const refuse = (reason) => {
  process.stderr.write(`Loom could not judge this call, so it is refused: ${reason}\n`);
  process.exit(2);
};
process.on("uncaughtException", (error) => refuse(error.message));
process.on("unhandledRejection", (error) => refuse(String(error)));
setTimeout(() => refuse("no answer in time"), Number(waitMs));

const read = async (stream) => {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
};

const payload = await read(process.stdin);
const call = request({ socketPath, path: "/", method: "POST" }, async (response) => {
  const { exit, stdout, stderr } = JSON.parse(await read(response));
  if (response.statusCode !== 200 || (exit !== 0 && exit !== 2) || typeof stdout !== "string" || typeof stderr !== "string") refuse("the answer makes no sense");
  if (stderr !== "") process.stderr.write(stderr);
  process.stdout.write(stdout, () => process.exit(exit));
});
call.on("error", (error) => refuse(error.message));
call.end(payload);
