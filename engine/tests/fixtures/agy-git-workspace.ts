import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

/** Initialize a Git workspace with one committed seed file for agy worktree tests. */
export function initAgyGitWorkspace(dir: string): void {
  execFileSync("git", ["init", "--quiet"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "agy-test@example.test"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Agy Test"], { cwd: dir });
  writeFileSync(join(dir, "seed.txt"), "seed\n");
  execFileSync("git", ["add", "seed.txt"], { cwd: dir });
  execFileSync("git", ["commit", "--quiet", "-m", "seed"], { cwd: dir });
}
