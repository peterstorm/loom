/**
 * Which TaskGraph governs a Claude Code session, asked through the real hook
 * scripts. Claude Code keeps CLAUDE_PROJECT_DIR at the project a session was
 * launched in and starts each hook where the session works now, so the two can
 * name different projects. A script may only skip the engine where the engine
 * itself would find no graph. Every script in `SCRIPTS` runs in every governed
 * and ungoverned session. The other cases run the scripts they concern, mostly
 * `guard-state-file.sh`, since all of them share one helper; `dispatch.sh` and
 * `cleanup-stale-subagents.sh`, which run for other reasons too, have their own.
 */
import { spawnSync } from "node:child_process";
import {
  appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { basename, join, relative } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { ATTEMPT_RECORD_FILE } from "../../src/core/bash-confinement";
import { agentWorktreePath, HARNESS_DIRECTORY_NAMES } from "../../src/core/engine-owned-paths";
import { STATE_PATH_VARIABLE, stateFileCandidates, type StateFileProbes } from "../../src/core/state-file-location";
import { LOOM_PACKAGE_ROOT } from "../../src/utils/loom-package-root";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { armedTask, REGRESSION_ONLY } from "../fixtures/claude-implementation-attempt";
import { committedRepository, git, headOf, repositoryLaidOut, write } from "../fixtures/git-repository";
import { frozenDocument } from "../fixtures/manifest-documents";
import { graphFixture } from "../fixtures/task-lifecycle";

const SESSION = "5f0c3a1e-2b4d-4c6e-8f10-123456789abd";
const GRAPH = ".claude/state/active_task_graph.json";
const temp = canonicalTempDir("loom-shim-session-graph-");
afterAll(() => rmSync(temp, { recursive: true, force: true }));

let count = 0;
/** `launched` is the project the session was started in, `other` another one, `linked` a worktree of `launched`. */
let place: Readonly<Record<"launched" | "other" | "linked" | "bare" | "subagents", string>>;

beforeEach(() => {
  count += 1;
  const at = (name: string): string => join(temp, `${count}-${name}`);
  place = { launched: at("launched"), other: at("other"), linked: at("linked"), bare: at("bare"), subagents: at("subagents") };
  for (const name of ["launched", "other"] as const) {
    mkdirSync(place[name]);
    committedRepository(place[name], { ".gitignore": ".claude/\n", "src/one.ts": `${name}\n`, "deep/er/two.ts": "two\n" }, name);
  }
  git(place.launched, ["worktree", "add", "--quiet", "--detach", place.linked]);
  mkdirSync(place.bare);
  mkdirSync(place.subagents);
});

/** Give `root` a graph in execution, whose one Task is T1. */
function orchestrate(root: string): void {
  const plan = join(root, ".claude/plans/plan.md");
  write(root, ".claude/plans/plan.md", "# Plan\n");
  write(root, GRAPH, JSON.stringify({
    ...graphFixture([armedTask(["src/one.ts"], REGRESSION_ONLY)]),
    plan_file: plan, phase_artifacts: { architecture: plan }, skipped_phases: ["plan-alignment"],
    verification_manifest: frozenDocument({ attemptWorktrees: { use: "off", ignoredFiles: [] } }),
  }));
}

type Session = Readonly<{ cwd: string; projectDir?: string; statePath?: string }>;

function shim(script: string, { cwd, projectDir, statePath }: Session, input: object, environment: Readonly<Record<string, string>> = {}) {
  const { status, stdout, stderr } = spawnSync("bash", [join(LOOM_PACKAGE_ROOT, "hooks/scripts", script)], {
    cwd, encoding: "utf8", input: JSON.stringify({ session_id: SESSION, cwd, ...input }),
    env: {
      PATH: process.env.PATH, HOME: process.env.HOME, CLAUDE_PLUGIN_ROOT: LOOM_PACKAGE_ROOT, LOOM_SUBAGENT_DIR: place.subagents,
      ...(projectDir === undefined ? {} : { CLAUDE_PROJECT_DIR: projectDir }),
      ...(statePath === undefined ? {} : { LOOM_STATE_PATH: statePath }),
      ...environment,
    },
  });
  return { status, stdout, stderr };
}

const SILENT = { status: 0, stdout: "", stderr: "" };
const BLOCKED = { status: 2, stdout: "", stderr: expect.stringMatching(/\S/) };
const spawning = (toolInput: object) => ({ hook_event_name: "PreToolUse", tool_name: "Agent", tool_input: toolInput });
/** Every spawn gate has a reason to refuse this one. */
const REFUSABLE_SPAWN = spawning({ subagent_type: "loom:brainstorm-agent", prompt: "Explore {feature_description}." });
const REMOVING_THE_STATE_FILE = { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: `rm ${GRAPH}` } };
const guard = (session: Session, environment?: Readonly<Record<string, string>>) =>
  shim("guard-state-file.sh", session, REMOVING_THE_STATE_FILE, environment);
/** A script that asks the engine cannot reach it here, and says so. */
const NO_ENGINE = { CLAUDE_PLUGIN_ROOT: "" };

/** Each script that asks whether a graph exists: a call its handler acts on under a graph, and how that shows. */
const SCRIPTS: readonly (readonly [string, (root: string) => object, object])[] = [
  ["block-direct-edits.sh", (root) => ({ hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: join(root, "src/one.ts"), content: "x" } }), BLOCKED],
  ["guard-state-file.sh", () => REMOVING_THE_STATE_FILE, BLOCKED],
  ["validate-phase-order.sh", () => REFUSABLE_SPAWN, BLOCKED],
  ["validate-template-substitution.sh", () => REFUSABLE_SPAWN, BLOCKED],
  ["validate-agent-model.sh", () => REFUSABLE_SPAWN, BLOCKED],
  ["validate-agent-skill.sh", () => REFUSABLE_SPAWN, BLOCKED],
  ["validate-task-execution.sh", () => REFUSABLE_SPAWN, BLOCKED],
  ["resume-after-clear.sh", () => ({ hook_event_name: "SessionStart", source: "clear" }), { status: 0, stdout: expect.stringContaining("LOOM RESUME CONTEXT"), stderr: "" }],
];

type Case = Session & Readonly<{ graphs: readonly string[] }>;

const GOVERNED: readonly (readonly [string, () => Case & Readonly<{ by: string }>])[] = [
  ["launched and working in the project with the graph",
    () => ({ projectDir: place.launched, cwd: place.launched, graphs: [place.launched], by: place.launched })],
  ["working in another project, which alone has a graph",
    () => ({ projectDir: place.launched, cwd: place.other, graphs: [place.other], by: place.other })],
  ["working in another project, both with a graph",
    () => ({ projectDir: place.launched, cwd: place.other, graphs: [place.launched, place.other], by: place.other })],
  ["working in a linked worktree with a graph of its own",
    () => ({ projectDir: place.launched, cwd: place.linked, graphs: [place.linked], by: place.linked })],
  ["working in a subdirectory of another project with a graph",
    () => ({ projectDir: place.launched, cwd: join(place.other, "deep/er"), graphs: [place.other], by: place.other })],
  ["no CLAUDE_PROJECT_DIR, working at the root",
    () => ({ cwd: place.launched, graphs: [place.launched], by: place.launched })],
  ["no CLAUDE_PROJECT_DIR, working in a subdirectory",
    () => ({ cwd: join(place.launched, "deep/er"), graphs: [place.launched], by: place.launched })],
  ["LOOM_STATE_PATH naming another project's graph",
    () => ({ projectDir: place.launched, cwd: place.launched, statePath: join(place.other, GRAPH), graphs: [place.other], by: place.other })],
  ["a relative LOOM_STATE_PATH, working in a subdirectory",
    () => ({ projectDir: place.launched, cwd: join(place.launched, "deep/er"), statePath: GRAPH, graphs: [place.launched], by: place.launched })],
  ["working outside any repository, beside a graph",
    () => ({ projectDir: place.launched, cwd: place.bare, graphs: [place.bare], by: place.bare })],
];

describe.each(GOVERNED)("a governed session: %s", (_name, session) => {
  it.each(SCRIPTS)("%s runs its handler under that graph", (script, call, acted) => {
    const { graphs, by, ...one } = session();
    graphs.forEach(orchestrate);
    expect(shim(script, one, call(by))).toEqual(acted);
  });
});

const UNGOVERNED: readonly (readonly [string, () => Case])[] = [
  ["no graph anywhere", () => ({ projectDir: place.launched, cwd: place.launched, graphs: [] })],
  ["working in another project, only the launched one has a graph",
    () => ({ projectDir: place.launched, cwd: place.other, graphs: [place.launched] })],
  ["working in a linked worktree, only the main tree has a graph",
    () => ({ projectDir: place.launched, cwd: place.linked, graphs: [place.launched] })],
  ["LOOM_STATE_PATH naming nothing, beside a graph",
    () => ({ projectDir: place.launched, cwd: place.launched, statePath: join(place.bare, "none.json"), graphs: [place.launched] })],
  ["working outside any repository", () => ({ cwd: place.bare, graphs: [] })],
];

describe.each(UNGOVERNED)("an ungoverned session: %s", (_name, session) => {
  it.each(SCRIPTS)("%s says nothing and starts no engine", (script, call) => {
    const { graphs, ...one } = session();
    graphs.forEach(orchestrate);
    // An engine that is started from here cannot run, and every script would say so or fail.
    expect(shim(script, one, call(one.cwd), { CLAUDE_PLUGIN_ROOT: join(temp, "no-engine") })).toEqual(SILENT);
  });
});

describe("a graph the engine is asked about and does not govern by", () => {
  it.each(SCRIPTS)("%s changes nothing: it is between the session's directory and the repository's root", (script, call) => {
    const between = join(place.launched, "deep");
    orchestrate(between);
    expect(shim(script, { projectDir: place.launched, cwd: join(between, "er") }, call(between))).toEqual(SILENT);
  });

  it("keeps the whole gate for a spawn that mentions a marker", () => {
    orchestrate(join(place.launched, "deep"));
    const toolInput = { subagent_type: "loom:code-implementer-agent", prompt: "LOOM_IMPLEMENTATION_BRIEF: T1" };
    expect(shim("validate-task-execution.sh", { cwd: join(place.launched, "deep/er") }, spawning(toolInput)))
      .toEqual({ ...BLOCKED, stderr: expect.stringContaining("cannot expand") });
  });

  it("still states the answer format of a role the parent briefs", () => {
    orchestrate(join(place.launched, "deep"));
    const toolInput = { subagent_type: "loom:security-critic-agent", prompt: "Judge." };
    const { status, stdout, stderr } = shim("validate-task-execution.sh", { cwd: join(place.launched, "deep/er") }, spawning(toolInput));
    expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
    expect(JSON.parse(stdout)).toMatchObject({ hookSpecificOutput: { updatedInput: { prompt: expect.stringMatching(/^Judge\.\n\n\S/) } } });
  });
});

/** Git's directory for the linked worktree. */
const linkedAdmin = (): string => readFileSync(join(place.linked, ".git"), "utf8").replace("gitdir: ", "").trim();
const recordAnAttempt = (): void => writeFileSync(join(linkedAdmin(), ATTEMPT_RECORD_FILE), "unreadable as an attempt\n");

/**
 * Where the engine looks, taken from the engine: a probe, a harness or a State
 * File path added there is a missing key or a new case here, and fails until the
 * script looks there too (ADR-0220). Each place says how to put something in it.
 */
type Place = readonly [string, () => void];
const STATE_FILES: Readonly<Record<Parameters<typeof stateFileCandidates>[1], readonly string[]>> = {
  claude: stateFileCandidates({}, "claude"),
  pi: stateFileCandidates({}, "pi"),
};
const ENGINE_PLACES: Readonly<Record<keyof StateFileProbes<never>, readonly Place[]>> = {
  isPresent: [...new Set(Object.values(STATE_FILES).flat())].map((path): Place => [path, () => write(place.linked, path, "{}")]),
  attemptStateFileOf: [[`the attempt record ${ATTEMPT_RECORD_FILE}`, recordAnAttempt]],
  repositoryRootOf: [["the root Git is configured with", () => {
    git(place.launched, ["config", "extensions.worktreeConfig", "true"]);
    git(place.linked, ["config", "--worktree", "core.worktree", place.bare]);
    write(place.bare, GRAPH, "{}");
  }]],
};

describe("the script looks in each place the engine does", () => {
  it.each(Object.values(ENGINE_PLACES).flat())("%s", (_name, fill) => {
    expect(guard({ cwd: place.linked }, NO_ENGINE)).toEqual(SILENT);
    fill();
    expect(guard({ cwd: place.linked }, NO_ENGINE)).toEqual(BLOCKED);
  });

  it.each(HARNESS_DIRECTORY_NAMES)("the project of an agent's worktree under %s", (harness) => {
    const worktree = agentWorktreePath(place.launched, harness, "one");
    git(place.launched, ["worktree", "add", "--quiet", "--detach", worktree]);
    expect(guard({ cwd: worktree }, NO_ENGINE)).toEqual(SILENT);
    write(place.launched, GRAPH, "{}");
    expect(guard({ cwd: worktree })).toEqual(BLOCKED);
  });

  it.each([["an absolute", (path: string) => path], ["a relative", (path: string) => relative(place.linked, path)]])(`%s path in ${STATE_PATH_VARIABLE}`, (_name, spelled) => {
    const named = { ...NO_ENGINE, [STATE_PATH_VARIABLE]: spelled(join(place.bare, "graph.json")) };
    expect(guard({ cwd: place.linked }, named)).toEqual(SILENT);
    write(place.bare, "graph.json", "{}");
    expect(guard({ cwd: place.linked }, named)).toEqual(BLOCKED);
  });
});

describe("a place whose graph the script cannot rule out", () => {
  it("asks the engine when the state directory is no directory", () => {
    write(place.launched, ".claude/state", "a file\n");
    expect(guard({ cwd: place.launched })).toEqual(BLOCKED);
  });

  it("asks the engine when the graph is a link to itself", () => {
    mkdirSync(join(place.launched, ".claude/state"), { recursive: true });
    symlinkSync("active_task_graph.json", join(place.launched, GRAPH));
    expect(guard({ cwd: place.launched })).toEqual(BLOCKED);
  });

  it.skipIf(process.getuid?.() === 0)("asks the engine when the state directory cannot be searched", () => {
    orchestrate(place.launched);
    const state = join(place.launched, ".claude/state");
    chmodSync(state, 0o000);
    const outcome = guard({ cwd: place.launched });
    chmodSync(state, 0o700);
    expect(outcome).toEqual(BLOCKED);
  });

  const configure = (...args: readonly string[]) => git(place.launched, ["config", ...args]);
  it.each<readonly [string, string, () => void]>([
    ["an absolute path", "", () => configure("core.worktree", place.bare)],
    ["a path relative to the Git directory", "", () => configure("core.worktree", `../../${basename(place.bare)}`)],
    ["a path Git has to unquote", "#", () => configure("core.worktree", `${place.bare}#`)],
    ["a line with space around the path", "", () => appendFileSync(join(place.launched, ".git/config"), `[core]\n\tWorkTree =  ${place.bare} \t`)],
    ["the configuration of one worktree", "", () => {
      configure("extensions.worktreeConfig", "true");
      configure("--worktree", "core.worktree", place.bare);
    }],
  ])("asks the engine where the repository's tree is configured elsewhere, by %s", (_name, suffix, configured) => {
    orchestrate(`${place.bare}${suffix}`);
    configured();
    expect(guard({ cwd: place.launched })).toEqual(BLOCKED);
  });

  it("asks the engine about Pi's State File, which it reads when the session's environment is Pi's", () => {
    orchestrate(place.launched);
    renameSync(join(place.launched, ".claude"), join(place.launched, ".pi"));
    expect(guard({ cwd: place.launched }, { PI_CODING_AGENT: "true" })).toEqual(BLOCKED);
    expect(guard({ cwd: place.launched })).toEqual(SILENT);
  });

  it("looks above the directory itself when the session reached it through a link", () => {
    orchestrate(place.other);
    const link = join(place.bare, "link");
    symlinkSync(join(place.other, "deep"), link);
    expect(guard({ cwd: link }, { PWD: link })).toEqual(BLOCKED);
  });

  it("starts no engine in a submodule, whose tree is configured where it is", () => {
    const submodule = repositoryLaidOut("a submodule", place.bare, { "one.txt": "one\n" });
    expect(guard({ cwd: submodule }, NO_ENGINE)).toEqual(SILENT);
    orchestrate(submodule);
    expect(guard({ cwd: submodule })).toEqual(BLOCKED);
  });

  it("changes nothing for an attempt's record the engine reads no attempt in", () => {
    recordAnAttempt();
    expect(guard({ cwd: place.linked })).toEqual(SILENT);
  });

  it("finds an attempt's record from a subdirectory of a worktree that names its Git directory by a relative path", () => {
    recordAnAttempt();
    write(place.linked, ".git", `gitdir: ${relative(place.linked, linkedAdmin())}\n`);
    expect(guard({ cwd: join(place.linked, "deep/er") }, NO_ENGINE)).toEqual(BLOCKED);
  });
});

const HOOK_SCRIPTS = join(LOOM_PACKAGE_ROOT, "hooks/scripts");
const SOURCING_THE_HELPER = readdirSync(HOOK_SCRIPTS).filter((name) => readFileSync(join(HOOK_SCRIPTS, name), "utf8").includes("/session-graph.sh\""));

it.each(SOURCING_THE_HELPER)("%s starts the engine when it cannot load its helper", (script) => {
  const alone = join(place.bare, script);
  copyFileSync(join(HOOK_SCRIPTS, script), alone);
  // Without this one a guard refuses before it starts anything (ADR-0226).
  copyFileSync(join(HOOK_SCRIPTS, "guard-verdict.sh"), join(place.bare, "guard-verdict.sh"));
  write(place.bare, "bin/bun", "#!/bin/sh\ncat > /dev/null\necho '{\"engine\":\"started\"}'\n");
  chmodSync(join(place.bare, "bin/bun"), 0o755);
  const { status, stdout } = spawnSync("bash", [alone], {
    cwd: place.bare, encoding: "utf8", input: "{}",
    env: { PATH: `${join(place.bare, "bin")}:${process.env.PATH}`, CLAUDE_PLUGIN_ROOT: place.bare, LOOM_SUBAGENT_DIR: place.subagents },
  });
  expect({ status, stdout }).toEqual({ status: 0, stdout: "{\"engine\":\"started\"}\n" });
});

// Bash 3.2, which macOS has, ends a script under `set -e` at a file it cannot source, whatever follows on the line.
it.each(SOURCING_THE_HELPER)("%s sources the helper before a failure may end the script", (script) => {
  const [before] = readFileSync(join(HOOK_SCRIPTS, script), "utf8").split("/session-graph.sh\"");
  expect(before).not.toMatch(/^\s*set -\w*e/mu);
});

it("finds every script that sources the helper", () => {
  expect(SOURCING_THE_HELPER.toSorted()).toEqual([...SCRIPTS.map(([script]) => script), "cleanup-stale-subagents.sh", "dispatch.sh"].toSorted());
});

const SPAWNING_T1 = spawning({
  subagent_type: "loom:code-implementer-agent", description: "one", model: "opus", prompt: "**Task ID:** T1\nUse the code-implementer skill.",
});

it("registers an attempt in the project of its graph, not in the one the session was launched in", () => {
  orchestrate(place.other);
  const session = { projectDir: place.launched, cwd: place.other };
  expect(shim("validate-task-execution.sh", session, SPAWNING_T1)).toEqual(SILENT);
  const graph = readFileSync(join(place.other, GRAPH), "utf8");
  expect(headOf(place.other)).not.toBe(headOf(place.launched));
  expect(graph).toContain(headOf(place.other));
  expect(graph).not.toContain(headOf(place.launched));
});

it("registers no attempt for a graph outside any repository, though the session was launched in one", () => {
  orchestrate(place.bare);
  const statePath = join(place.bare, GRAPH);
  const before = readFileSync(statePath, "utf8");
  expect(shim("validate-task-execution.sh", { projectDir: place.launched, cwd: place.launched, statePath }, SPAWNING_T1))
    .toEqual({ ...BLOCKED, stderr: expect.stringContaining("cannot resolve repository root and HEAD") });
  expect(readFileSync(statePath, "utf8")).toBe(before);
});

/** A phase agent of the session writes its interview under `root`. */
function writingArtifact(root: string, session: Session) {
  const agent = "a339f6fd51d78b179";
  writeFileSync(join(place.subagents, `${SESSION}.active`), `${agent}\tarch-interviewer-agent\n`);
  return shim("block-direct-edits.sh", session, {
    hook_event_name: "PreToolUse", tool_name: "Write", agent_id: agent,
    tool_input: { file_path: join(root, ".claude/specs/panel-runs/one/interview.md"), content: "x" },
  });
}

it("admits a phase agent's artifacts nowhere when the project of its graph cannot be told", () => {
  orchestrate(place.other);
  write(place.other, ".git/config", "[core\n");
  const session = { projectDir: place.launched, cwd: place.launched, statePath: join(place.other, GRAPH) };
  for (const root of [place.launched, place.other]) {
    const { status, stderr } = writingArtifact(root, session);
    expect(status).toBe(2);
    expect(stderr).toContain("cannot be determined");
    expect(stderr).toContain("no artifact-writer admission for this call");
    expect(stderr).toContain("cannot resolve the project root");
  }
});

it("admits a phase agent's artifacts under the project of its graph, and under no other", () => {
  orchestrate(place.other);
  const writing = (root: string) => writingArtifact(root, { projectDir: place.launched, cwd: place.other });
  expect(writing(place.other)).toEqual(SILENT);
  // The launched project has no graph here, so the guard has no say in it.
  expect(writing(place.launched)).toEqual(SILENT);
  expect(writing(join(place.other, "src"))).toEqual({ ...BLOCKED, stderr: expect.stringContaining(join(place.other, ".claude/specs")) });
});

describe("dispatch.sh, for a session whose agents were started under a graph it no longer works in", () => {
  const stopIn = (cwd: string) => shim("dispatch.sh", { projectDir: place.launched, cwd }, { hook_event_name: "SubagentStop" }, NO_ENGINE);

  it("runs while the session still points at that graph", () => {
    orchestrate(place.launched);
    writeFileSync(join(place.subagents, `${SESSION}.task_graph`), join(place.launched, GRAPH));
    expect(existsSync(join(place.other, GRAPH))).toBe(false);
    expect(stopIn(place.other)).toEqual({ status: 0, stdout: "", stderr: expect.stringContaining("bindings may leak") });
  });

  it("starts nothing without a pointer, a binding or a graph where the session works", () => {
    orchestrate(place.launched);
    expect(stopIn(place.other)).toEqual(SILENT);
  });

  it("runs under a graph where the session works", () => {
    orchestrate(place.other);
    expect(stopIn(place.other)).toMatchObject({ stderr: expect.stringContaining("bindings may leak") });
  });
});

it("cleanup-stale-subagents.sh sweeps for the graph where the session works", () => {
  orchestrate(place.other);
  const sweep = (cwd: string) => shim("cleanup-stale-subagents.sh", { projectDir: place.launched, cwd }, { hook_event_name: "SessionStart" }, NO_ENGINE);
  expect(sweep(place.other)).toEqual({ status: 0, stdout: "", stderr: expect.stringContaining("stale sweep skipped") });
  expect(sweep(place.launched)).toEqual(SILENT);
});
