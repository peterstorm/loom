/** A PATH on which nothing but Git is found, so no bubblewrap is either. Seatbelt is found by absolute path and stays. */
import { spawnSync } from "node:child_process";
import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";

/** Make `directory`, holding only Git, and return it as such a PATH. */
export function gitOnlyPath(directory: string): string {
  const git = spawnSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  if (git === "") throw new Error("git is not on PATH");
  mkdirSync(directory, { recursive: true });
  symlinkSync(git, join(directory, "git"));
  return directory;
}
