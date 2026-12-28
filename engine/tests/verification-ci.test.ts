import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPOSITORY } from "./fixtures/repository-roots";
import { parseVerifySlice, verifySteps } from "../src/core/verify-slice";
import { CHANGE_GATE_LONGEST_MS, CHANGE_GATE_TEST_TIMEOUT_MS } from "../src/orchestration/change-gate-runner";

const workflow = readFileSync(join(REPOSITORY, ".github/workflows/ci.yml"), "utf8");
const gate = readFileSync(join(REPOSITORY, ".github/workflows/change-gate.yml"), "utf8");

describe("CI verification contract", () => {
  it("verifies PRs and main pushes with the same command; nothing else re-runs the suite", () => {
    expect(workflow).toContain("  pull_request:");
    // One suite run per change: branch pushes are validated by their
    // pull_request run and tags point at commits main already validated, so
    // nothing else triggers the matrix — and a superseded run is cancelled,
    // not drained.
    expect(workflow).toContain("    branches: [main]");
    expect(workflow).toContain("  workflow_dispatch:");
    expect(workflow).not.toContain("    tags:");
    expect(workflow).toContain("group: ci-${{ github.ref }}");
    expect(workflow).toContain("cancel-in-progress: true");
    expect(workflow.match(/npm run verify/g)).toHaveLength(1);
    // continue-on-error is otherwise forbidden — nothing may mask a failure —
    // with one deliberate exception: the informational Windows leg, whose
    // refusals are the port's work list, not a regression. The mask must be
    // exactly the windows condition, so it cannot spread.
    expect(workflow.match(/continue-on-error/g)).toHaveLength(1);
    expect(workflow).toContain("continue-on-error: ${{ matrix.os == 'windows-2025' }}");
    // Job scope, not step scope: the mask is pinned by indentation — job keys
    // sit at four spaces, step keys at six or more.
    expect(workflow).toMatch(/^ {4}continue-on-error: \$\{\{ matrix\.os == 'windows-2025' \}\}$/m);
    expect(workflow).not.toMatch(/npm run (test|typecheck)|bun test|bunx|npx|@latest|publish/);
  });

  it("pins full Git history, the measured runtimes, and both existing frozen dependency graphs", () => {
    expect(workflow).toMatch(/uses: actions\/checkout@v4\n(\s+if: runner\.os != 'Windows'\n)?\s+with:\n\s+fetch-depth: 0/);
    expect(workflow).toContain("Check out (Windows, colon-path tolerant)");
    expect(workflow).toContain("git sparse-checkout set --no-cone --stdin");
    // The checkout's load-bearing order is executable, not prose: the
    // exclusion list (its first pattern includes everything) is built from
    // the fetched tree before sparse-checkout consumes it.
    expect(workflow).toMatch(/echo '\/\*\*'; git ls-tree -r --name-only FETCH_HEAD \| grep ':' \| sed 's\/\^\/!\/'; \} > \/tmp\/loom-sparse-patterns\n\s+git sparse-checkout set --no-cone --stdin < \/tmp\/loom-sparse-patterns/);
    expect(workflow).toContain('node-version: "22.23.2"');
    // .bun-version is the one Bun pin: CI installs it and asserts the installed Bun is it.
    expect(workflow).toContain("bun-version-file: .bun-version");
    expect(workflow).toContain('test "$(bun --version)" = "$(cat .bun-version)"');
    expect(workflow.match(/bun install --frozen-lockfile/g)).toHaveLength(2);
    expect(workflow).toContain("(cd engine && bun install --frozen-lockfile)");
    expect(workflow).toContain('test -x node_modules/.bin/pi');
    expect(workflow).toContain('test "$(command -v pi)" = "$GITHUB_WORKSPACE/node_modules/.bin/pi"');
  });

  it("verifies on Linux, macOS and informationally Windows, with per-OS preflights and per-OS retained logs", () => {
    // The macOS leg exists because the anchored no-follow filesystem layer
    // takes a darwin branch Linux CI never executes; the Windows leg exists
    // to measure the port — its refusals are the work list — without blocking
    // pull requests. The matrix must keep all three legs, must not let one
    // cancel another, and must retain each leg's log under its own name.
    expect(workflow).toMatch(/matrix:\s*\n\s*os: \[ubuntu-24\.04, macos-15, windows-2025\]/);
    expect(workflow).toContain("runs-on: ${{ matrix.os }}");
    expect(workflow).toContain("fail-fast: false");
    expect(workflow).toContain('test "$(id -u)" -ne 0');
    // Linux-only requirements stay named inside the Linux branch: GNU timeout
    // and Bash 4 are absent on the macOS runner by platform design.
    expect(workflow).toContain('test "$BASH_VERSINFO" -ge 4');
    expect(workflow).toContain('case "$(uname -s)" in');
    expect(workflow).toContain("command -v timeout");
    expect(workflow).toContain("timeout --version");
    expect(workflow).toContain("for tool in jq bash git node npm bun");
    // The Windows leg checks out with NTFS path protection off: 148 tracked
    // files carry the ':' artifact naming convention, which NTFS refuses.
    expect(workflow).toContain("core.protectNTFS false");
    expect(workflow).toMatch(/set -euo pipefail\n\s+npm run verify 2>&1 \| tee verification.log/);
    // The Verify step runs unconditionally: an if: here would report the
    // Windows leg green while measuring nothing, and the always()+warn upload
    // would keep the job green with no log to say so.
    expect(workflow).toMatch(/      - name: Verify\n        shell: bash\n        env:\n          LOOM_VERIFY_SLICE: \$\{\{ matrix\.slice\.value \}\}\n        run: \|/);
    expect(workflow).toContain("if: always()");
    expect(workflow).toContain("name: verification-log-${{ matrix.os }}-${{ matrix.slice.name }}");
    expect(workflow).toContain("path: verification.log");
    // The shared budget covers the macOS leg, which runs the same suite on a
    // materially slower runner.
    expect(workflow).toContain("timeout-minutes: 60");
  });

  it("runs the Change Gate on every pull request, against its own base, with the title only ever as data", () => {
    // A new title may declare a fix, and a new base asks about another change.
    expect(gate).toContain("    types: [opened, synchronize, reopened, edited]");
    // A skipped job counts as passed, so the job has no condition; only the steps that report do.
    expect(gate).not.toMatch(/^ {4}if:/m);
    expect(gate.match(/if: always\(\)/g)).toHaveLength(2);
    expect(gate).not.toContain("continue-on-error");
    expect(gate).toContain("fetch-depth: 0");
    expect(gate).toContain("BASE_REF: ${{ github.base_ref }}");
    expect(gate.match(/github\.event\.pull_request\.title/g)).toHaveLength(1);
    expect(gate).toMatch(/^ {10}PR_TITLE: \$\{\{ github\.event\.pull_request\.title \}\}$/m);
    // pipefail is what lets the gate's exit code through tee.
    expect(gate).toMatch(/set -euo pipefail\n\s+bun engine\/src\/cli\.ts helper change-check --base "origin\/\$BASE_REF" --title "\$PR_TITLE" 2>&1 \| tee "\$RUNNER_TEMP\/change-gate\.log"/);
    // A receipt inside the checkout would be part of the change the gate judges.
    expect(gate).toContain("LOOM_CHANGE_GATE_DIR: ${{ runner.temp }}/change-gate");
  });

  it("lets the gate reach its own limits before the job ends, so a slow run still leaves a receipt", () => {
    const minutes = (ms: number) => ms / 60_000;
    // Affected tests that pass take up to 30 minutes in CI, and slow runners have cut such runs off there.
    expect(minutes(CHANGE_GATE_TEST_TIMEOUT_MS)).toBe(45);
    // 20 minutes for installing, lint and typecheck.
    expect(gate).toMatch(new RegExp(`^ {4}timeout-minutes: ${minutes(CHANGE_GATE_LONGEST_MS) + 20}$`, "m"));
    expect(readFileSync(join(REPOSITORY, "docs/verification.md"), "utf8"))
      .toContain(`A test run that is still going after ${minutes(CHANGE_GATE_TEST_TIMEOUT_MS)} minutes`);
  });

  it("gives the gate the runtimes and the sandbox the Linux verify leg has", () => {
    for (const shared of ['node-version: "22.23.2"', "bun-version-file: .bun-version", "kernel.apparmor_restrict_unprivileged_userns=0", 'echo "LOOM_REQUIRE_SANDBOX=1" >> "$GITHUB_ENV"']) {
      expect(workflow).toContain(shared);
      expect(gate).toContain(shared);
    }
  });

  it("requires Seatbelt on the macOS leg, so its containment tests cannot all be skipped", () => {
    expect(workflow).toMatch(/if: runner\.os == 'macOS'\n\s+shell: bash\n\s+run: echo "LOOM_REQUIRE_SEATBELT=1" >> "\$GITHUB_ENV"/);
  });

  it("shards verify by Verify Slice, and the matrix slices together run the whole command on each OS", () => {
    expect(workflow).toContain("LOOM_VERIFY_SLICE: ${{ matrix.slice.value }}");
    const slices = [...workflow.matchAll(/- \{ name: ([a-z0-9-]+), value: "?([^"}]+?)"? \}/g)].map((match) => ({ name: match[1], value: match[2] }));
    expect(new Set(slices.map(({ name }) => name)).size).toBe(slices.length);
    const steps = slices.flatMap(({ value }) => {
      const parsed = parseVerifySlice(value);
      if (!parsed.ok) throw new Error(parsed.error);
      return verifySteps(parsed.value);
    });
    const whole = verifySteps({ kind: "all" });
    expect([...new Set(steps.map(({ script }) => script))].sort()).toEqual(whole.map(({ script }) => script).sort());
    const shards = steps.filter(({ script }) => script === "test:unit").map(({ args }) => args.join(" "));
    expect(shards.length).toBeGreaterThan(0);
    expect(shards).toEqual(shards.map((_, index) => `--shard=${index + 1}/${shards.length}`));
    expect(steps.filter(({ script }) => script !== "test:unit")).toHaveLength(whole.length - 1);
  });
});
