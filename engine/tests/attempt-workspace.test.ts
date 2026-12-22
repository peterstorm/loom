/**
 * The Attempt Code Root (ADR-0167): what the two observers answer for a State
 * File, that only their module mints the type, and that a repository root
 * which is not an attempt's does not compile where an attempt is judged.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { observeAttemptCodeRoot, observeAttemptRepositoryRoot } from "../src/attempt-workspace";
import { productionExactSettlementPorts } from "../src/handlers/helpers/exact-implementation-settlement";
import { PRODUCTION_STOP_CHECK_PORTS } from "../src/handlers/subagent-stop/acceptance-stop-check";
import { parseCanonicalRepositoryRoot } from "../src/utils/workspace-digest";
import { expectBrandMintedOnlyBy } from "./fixtures/brand-minting";
import { canonicalTempDir } from "./fixtures/canonical-temp-dir";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A project holding a State File at the canonical place, in Git or not. */
function project(git: boolean): Readonly<{ root: string; statePath: string }> {
  const root = canonicalTempDir("loom-attempt-root-");
  dirs.push(root);
  if (git) execFileSync("git", ["init", "--quiet", root]);
  const statePath = join(root, ".claude", "state", "active_task_graph.json");
  mkdirSync(join(root, ".claude", "state"), { recursive: true });
  writeFileSync(statePath, JSON.stringify({ current_phase: "execute" }));
  return { root, statePath };
}

describe("an attempt's code root", () => {
  it("is the main tree of the repository that holds its TaskGraph, for both observers", () => {
    const { root, statePath } = project(true);
    expect(observeAttemptCodeRoot(statePath)).toEqual({ ok: true, root });
    expect(observeAttemptRepositoryRoot(statePath)).toEqual({ ok: true, root });
  });

  it("through a symlink is the real tree for a runner, and refused where settlement compares paths with it", () => {
    const { root, statePath } = project(true);
    const alias = `${root}-alias`;
    symlinkSync(root, alias, "dir");
    dirs.push(alias);
    const aliased = statePath.replace(root, alias);
    expect(observeAttemptCodeRoot(aliased))
      .toEqual({ ok: false, reason: `State File ${aliased} is outside observed project root ${root}` });
    expect(observeAttemptRepositoryRoot(aliased)).toEqual({ ok: true, root });
  });

  it("outside Git is the project the State File's layout names, and nothing a runner may run in", () => {
    const { root, statePath } = project(false);
    expect(observeAttemptCodeRoot(statePath)).toEqual({ ok: true, root });
    expect(observeAttemptRepositoryRoot(statePath))
      .toEqual({ ok: false, reason: "the protected TaskGraph's repository root is unavailable" });
  });

  it("is a reason, never a throw, when the State File's directory is gone", () => {
    const { root, statePath } = project(true);
    rmSync(root, { recursive: true });
    expect(observeAttemptCodeRoot(statePath)).toMatchObject({ ok: false, reason: expect.stringMatching(/./) });
    expect(observeAttemptRepositoryRoot(statePath)).toMatchObject({ ok: false });
  });
});

describe("the AttemptCodeRoot type", () => {
  it("is minted by no production module but its own", () => {
    expectBrandMintedOnlyBy("AttemptCodeRoot", "src/attempt-workspace.ts");
  });

  it("is given to the main tree only here and at Pi's stop, so a new caller is a decision", () => {
    const repository = resolve(import.meta.dirname, "../..");
    const callers = ["engine/src", "pi"].flatMap((directory) =>
      readdirSync(join(repository, directory), { recursive: true, encoding: "utf8" })
        .filter((path) => path.endsWith(".ts"))
        .map((path) => join(directory, path))
        .filter((path) => /\bsharedTreeCodeRoot\(/.test(readFileSync(join(repository, path), "utf8"))));
    expect(callers.sort()).toEqual(["engine/src/attempt-workspace.ts", "pi/subagent-stop.ts"]);
  });

  it("is not a repository root that nobody said is an attempt's", () => {
    const { root, statePath } = project(true);
    const repository = parseCanonicalRepositoryRoot(root);
    if (!repository.ok) throw new Error("fixture root");
    // @ts-expect-error settlement judges an attempt's code root, not any repository root.
    const settlement = productionExactSettlementPorts(repository.value, statePath);
    // @ts-expect-error neither does a stop check run in one.
    const exists = PRODUCTION_STOP_CHECK_PORTS.pathExists(repository.value, "missing.ts" as never);
    expect([settlement.repository.root, exists]).toEqual([root, false]);
  });
});
