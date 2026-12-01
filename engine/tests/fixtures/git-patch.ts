/**
 * Git patch entries for diff-scanning tests, in the exact shape Git emits:
 * one `diff --git` entry, its `---`/`+++` prelude and one hunk, each added
 * line prefixed with `+`.
 */

/** The patch a created file gets against the baseline: its old side is /dev/null. */
export const createdPatch = (path: string, ...lines: string[]): string => [
  `diff --git a/${path} b/${path}`,
  "new file mode 100644",
  "--- /dev/null",
  `+++ b/${path}`,
  `@@ -0,0 +1,${lines.length} @@`,
  ...lines.map((line) => `+${line}`),
].join("\n");

/** The patch a file that existed at the baseline gets when lines are added to it. */
export const modifiedPatch = (path: string, ...lines: string[]): string => [
  `diff --git a/${path} b/${path}`,
  `--- a/${path}`,
  `+++ b/${path}`,
  `@@ -1 +1,${lines.length} @@`,
  ...lines.map((line) => `+${line}`),
].join("\n");
