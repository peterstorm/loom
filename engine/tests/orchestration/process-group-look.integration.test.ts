/**
 * A command whose leader ends on SIGTERM while a process it started does not
 * (loom#279): the runner ends that process too, but only when it can prove the
 * group is still the command's. The processes and their listing are real.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseAuthorizedWaveCompletionCheck } from "../../src/core/completion-suite";
import { runProjectCommandAt, type CompletionCheckRunnerOptions } from "../../src/orchestration/completion-check-runner";
import { linuxGroups, listedGroups, lookAtGroup, SYSTEM_GROUPS, type GroupMembersPort } from "../../src/orchestration/process-group-look";
import { parseCanonicalRepositoryRoot } from "../../src/utils/workspace-digest";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";

const roots: string[] = [];
const left: number[] = [];
afterEach(() => {
  for (const pid of left.splice(0)) { try { process.kill(pid, "SIGKILL"); } catch { /* the runner ended it */ } }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function temp(): string {
  const root = canonicalTempDir("loom-group-look-");
  roots.push(root);
  return root;
}

const alive = (pid: number): boolean => { try { return process.kill(pid, 0); } catch { return false; } };

/** The worker ignores SIGTERM; its parent, the leader, prints the worker's id once the worker is ready, and ends on SIGTERM. */
const WORKER = `process.on("SIGTERM", () => {}); process.send("ready"); process.on("disconnect", () => {}); setInterval(() => {}, 1000);`;
const LEADER = `const worker = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(WORKER)}], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
worker.once("message", () => process.stdout.write(String(worker.pid)));
process.on("SIGTERM", () => process.exit(0)); setInterval(() => {}, 1000);`;

/** The leader run to its time limit: what the runner said, and the worker's id. */
async function timedOut(options: CompletionCheckRunnerOptions) {
  const directory = temp();
  writeFileSync(join(directory, "leader.cjs"), LEADER);
  const root = parseCanonicalRepositoryRoot(directory);
  const parsed = parseAuthorizedWaveCompletionCheck({
    kind: "project-command", checkId: "project:leader", scope: "wave", executable: "node", args: ["leader.cjs"],
    cwd: ".", timeoutMs: 1_500, reportPolicy: { kind: "not-required" },
  });
  if (!root.ok || !parsed.ok || parsed.value.kind !== "project-command") throw new Error("the fixture command was refused");
  const result = await runProjectCommandAt(parsed.value, root.value, options);
  const worker = Number(result.ok ? result.value.execution.diagnostics.stdoutTail : "diagnostics" in result.error ? result.error.diagnostics.stdoutTail : "");
  if (!Number.isSafeInteger(worker) || worker < 2) throw new Error(`the leader started no worker: ${JSON.stringify(result)}`);
  left.push(worker);
  return { result, worker };
}

describe("a worker that outlives the leader of its command", () => {
  it("is ended with it, and the run counts as timed out", async () => {
    const { result, worker } = await timedOut({});
    expect(result).toMatchObject({ ok: true, value: { execution: { kind: "observed", process: { exitCode: 0, timedOut: true } } } });
    expect(alive(worker)).toBe(false);
  }, 30_000);

  it.each<[string, () => GroupMembersPort, string]>([
    ["the processes cannot be listed", () => async () => { throw new Error("EACCES"); }, "the processes in it could not be listed: EACCES"],
    ["none seen before is left", () => { let looks = 0; return async () => (++looks === 1 ? [] : SYSTEM_GROUPS()); }, "no process seen in it before is left in it"],
  ])("is not signalled when %s, and the refusal says so", async (_when, groupMembers, reason) => {
    const { result, worker } = await timedOut({ groupMembers: groupMembers() });
    expect(result).toMatchObject({ ok: false, error: { kind: "termination-unconfirmed", message: expect.stringContaining(`SIGKILL escalation is refused: ${reason}`) } });
    expect(alive(worker)).toBe(true);
  }, 30_000);
});

describe("a look at a group", () => {
  it.each<[string, GroupMembersPort]>([["the system's own way", SYSTEM_GROUPS], ["ps", listedGroups]])("finds this process by %s, the same each time", async (_way, port) => {
    const own = (await port()).find(({ pid }) => pid === process.pid);
    if (own === undefined) throw new Error("this process is not listed");
    const { group, ...member } = own;
    for (let looks = 0; looks < 2; looks++) {
      expect(await lookAtGroup(group, port)).toMatchObject({ kind: "seen", members: expect.arrayContaining([member]) });
    }
  });

  it("leaves out a process that ended after it was listed, and does not pass over any other failure to read one", async () => {
    const proc = temp();
    for (const pid of ["7", "8", "self"]) mkdirSync(join(proc, pid));
    writeFileSync(join(proc, "7", "stat"), "7 (sh) S 1 7 7 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 900 0 0\n");
    expect(await lookAtGroup(7, linuxGroups(proc))).toEqual({ kind: "seen", members: [{ pid: 7, started: "900" }] });
    mkdirSync(join(proc, "8", "stat"));
    expect(await lookAtGroup(7, linuxGroups(proc))).toMatchObject({ kind: "not-seen", reason: expect.stringContaining("EISDIR") });
  });
});
