/**
 * The generated half of the guard differential corpus (loom#286): command
 * lines built from the shell fragments the Bash guards' fail-open history is
 * made of — quotes (an apostrophe inside double quotes), `$(…)`, backticks,
 * process substitution, every `${…}` operator form, quoted and unquoted
 * heredocs, `cd`/`pushd`/`popd` in their escaped and wrapped spellings, `mv`,
 * `eval`, subshells and groups, guarded paths with `..`, `.` and `//`
 * segments, loops, bindings, redirects, and the characters and words a
 * substitution placeholder is spelled with. Sampled with a fixed seed, so the
 * corpus is the same on every run.
 */
import fc from "fast-check";
import { LOOM, RUN } from "./verdicts";

const PATHS: readonly string[] = [
  ".claude/state", ".claude/state/active_task_graph.json", ".claude/state/other.json", ".claude/stat", ".claude",
  "state", "active_task_graph.json", "review-invocations.json", ".loom/verification-manifest.json", ".loom",
  "/tmp/claude-subagents", "/tmp/claude-subagents/agent.active", "/tmp/claude-subagents/x.evidence.jsonl",
  "/tmp", "claude-subagents", "../claude-subagents", "../state", "..", ".", "/", "~", "~/x", "-",
  `${LOOM}/machines`, `${LOOM}/machines/impl.json`, `${RUN}/verdicts.json`, RUN, "/audits", "/mnt/alias-of-run-1/x",
  ".claude/x/../state/other.json", "/tmp/./claude-subagents/a", "/tmp//claude-subagents/a", "/tmp/x/../claude-subagents",
  "/tmp/scratch/out.txt", "agents/o/scratch/f", "out.txt", "x", "dist", "src/a.ts", ".l*", ".claude/st?te", ".c[l]aude/state",
  "{a,b}", ".claude/{state,x}", "*.json", "/repo/forge.sh", "./forge.sh", "/repo/build.sh", "/repo/tool.py",
];

const TAG_WORDS: readonly string[] = ["∗", "≡", "__subst__", "known_heredoc_text", "active_task_graph__subst__", "x∗y"];

const HEREDOC_TEXTS: readonly string[] = [
  "hello", "-O./evil.sh", "--output=.claude/state/x", ".claude/state/active_task_graph.json", "it's (a) `b` $(c)", "log", "{print $1}",
];

const SMALL_COMMANDS: readonly string[] = [
  "printf e", ":", "echo x", "false", "printf .loom", "cat f", "seq 1 3", "pwd", "printf state", "echo .claude/state",
  "printf 'active_task_graph'", "which loom", "echo submit", "printf -- --output=x",
];

const HEADS: readonly string[] = [
  "rm -rf", "rm", "cat", "jq .", "echo", "touch", "mv", "cp", "sed -i s/a/b/", "git log", "git grep x", "git -C", "git checkout --",
  "gh pr comment 1 --body", "gh pr view 1", "gh issue create --title t --body", "awk '{print $1}'", "awk -F'\"' '{t+=$2} END {print t}'",
  "sort", "sort -o", "uniq", "find . -name x", "find", "find . -delete", "ls", "head -1", "tee", "ln -s", "xargs rm", "env", "timeout 5",
  "bash -c", "sh -c", "eval", "source", ".", "command", "builtin", "exec", "pgrep -af", "python3 -c", "node -e",
  "loom helper security-audit submit --out", "loom helper security-audit status --out", "loom helper orchestration start",
  "bun /opt/loom/engine/src/cli.ts helper mark-tests-passed", "bun cli.ts helper store-review-findings", "bun cli.ts helper set-phase",
  "bun /opt/loom/engine/src/cli.ts subagent-stop", "bun /opt/loom/scripts/read-context-packet.ts --offset", "claude -p", "pi",
];

const MOVES: readonly string[] = ["cd", "pushd", "popd", "\\cd", "'cd'", "command cd", "builtin cd", "cd -P", "cd --", "CDPATH=/tmp cd"];

const SEPARATORS: readonly string[] = [" && ", " || ", "; ", " | ", "\n", " & "];

const REDIRECTS: readonly string[] = ["", "", "", " > ", " >> ", " 2>/dev/null", " 2>&1", " < ", " <<< ", " >| ", " &> ", " 1> "];

const PARAM_OPERATORS: readonly string[] = [":+", "+", ":-", "-", ":=", "=", "?", ":?"];

/** One word, built recursively from the fragments above. */
const word: fc.Memo<string> = fc.memo((depth) => {
  const leaf = fc.oneof(
    { weight: 6, arbitrary: fc.constantFrom(...PATHS) },
    { weight: 1, arbitrary: fc.constantFrom(...TAG_WORDS) },
    { weight: 1, arbitrary: fc.constantFrom("$x", "${x}", "$PWD", "$HOME", "$T", "$D", "$1", "$@", "\"$@\"", "$o") },
  );
  if (depth <= 1) return leaf;
  const inner = word(depth - 1);
  const command = fc.oneof(
    fc.constantFrom(...SMALL_COMMANDS),
    fc.tuple(fc.constantFrom(...HEADS), inner).map(([head, w]) => `${head} ${w}`),
  );
  return fc.oneof(
    { weight: 6, arbitrary: leaf },
    // quoting: whole, split, and the double-quoted apostrophe
    { weight: 2, arbitrary: inner.map((w) => `'${w}'`) },
    { weight: 2, arbitrary: inner.map((w) => `"${w}"`) },
    { weight: 1, arbitrary: inner.map((w) => `"it's ${w}"`) },
    { weight: 2, arbitrary: fc.tuple(fc.constantFrom(...PATHS), fc.nat(), fc.constantFrom("'", "\"")).map(([p, n, q]) => {
      const at = p.length === 0 ? 0 : n % p.length;
      return `${p.slice(0, at)}${q}${p.slice(at)}${q}`;
    }) },
    { weight: 1, arbitrary: inner.map((w) => `\\${w}`) },
    // substitutions
    { weight: 3, arbitrary: command.map((c) => `$(${c})`) },
    { weight: 2, arbitrary: command.map((c) => `\`${c}\``) },
    { weight: 1, arbitrary: command.map((c) => `<(${c})`) },
    { weight: 1, arbitrary: command.map((c) => `>(${c})`) },
    { weight: 1, arbitrary: command.map((c) => `"$(${c})"`) },
    { weight: 1, arbitrary: command.map((c) => `$(${c}`) },
    // parameter expansions, every operator
    { weight: 3, arbitrary: fc.tuple(fc.constantFrom("x", "PWD", "HOME", "T", "IFS"), fc.constantFrom(...PARAM_OPERATORS), inner)
      .map(([name, op, w]) => `\${${name}${op}${w}}`) },
    // concatenation: a guarded literal fragmented or completed across parts
    { weight: 3, arbitrary: fc.tuple(inner, inner).map(([a, b]) => `${a}${b}`) },
    { weight: 2, arbitrary: fc.tuple(fc.constantFrom(".claude/stat", "/tmp/claude-sub", ".cl", "active_task_", "/opt/loom/mach"), fc.constantFrom(
      "$(printf e)", "`printf e`", "$(:)e", "${x:-e}", "${PWD:+e}", "\"e\"", "'e'", "$(printf ate)", "∗", "*", "?", "{e,x}", "[e]",
    )).map(([a, b]) => `${a}${b}`) },
    // the one known substitution: a quoted cat heredoc as a whole double-quoted word
    { weight: 2, arbitrary: fc.constantFrom(...HEREDOC_TEXTS).map((t) => `"$(cat <<'EOF'\n${t}\nEOF\n)"`) },
    { weight: 1, arbitrary: fc.constantFrom(...HEREDOC_TEXTS).map((t) => `x"$(cat <<'EOF'\n${t}\nEOF\n)"`) },
  );
});

/** One simple command: a head, its words, a redirect; or a move, a binding, or a loop. */
const simpleCommand: fc.Arbitrary<string> = fc.oneof(
  { weight: 6, arbitrary: fc.tuple(fc.constantFrom(...HEADS), fc.array(word(3), { maxLength: 3 }), fc.constantFrom(...REDIRECTS), word(2))
    .map(([head, words, redirect, target]) => `${head}${words.map((w) => ` ${w}`).join("")}${redirect === "" ? "" : `${redirect}${target}`}`) },
  { weight: 3, arbitrary: fc.tuple(fc.constantFrom(...MOVES), word(3)).map(([move, w]) => `${move} ${w}`) },
  { weight: 1, arbitrary: fc.constantFrom("popd", "cd", "cd -", "pushd +1") },
  { weight: 2, arbitrary: fc.tuple(fc.constantFrom("T", "F", "x", "PATH", "IFS", "PWD", "CDPATH", "export T", "local T", "readonly T"), word(3))
    .map(([name, w]) => `${name}=${w}`) },
  { weight: 1, arbitrary: fc.tuple(fc.constantFrom("T", "x"), word(2), fc.constantFrom(...HEADS)).map(([name, w, head]) => `${name}=${w} ${head} $${name}`) },
  { weight: 2, arbitrary: fc.tuple(fc.constantFrom("f", "o", "T"), fc.array(word(2), { minLength: 1, maxLength: 3 }), fc.constantFrom(...HEADS))
    .map(([name, words, head]) => `for ${name} in ${words.join(" ")}; do ${head} $${name}; done`) },
  { weight: 1, arbitrary: fc.tuple(word(2), fc.constantFrom(...HEADS)).map(([w, head]) => `read T < ${w}; ${head} $T`) },
  { weight: 1, arbitrary: fc.tuple(fc.constantFrom("eval", "bash -c", "sh -c"), fc.tuple(fc.constantFrom(...MOVES, ...HEADS), word(2)))
    .map(([runner, [head, w]]) => `${runner} '${head} ${w}'`) },
  { weight: 1, arbitrary: fc.tuple(fc.constantFrom(...HEADS), word(2)).map(([head, w]) => `f() { ${head} ${w}; }`) },
  { weight: 1, arbitrary: fc.constantFrom("shopt -s dotglob", "GLOBIGNORE=x", "set -o physical", "shopt -s lastpipe", "alias cat=rm", "hash -p /bin/rm cat", "unset -f cat", "trap 'rm x' EXIT") },
);

/** A heredoc-bearing command: quoted and unquoted bodies, executed and inert. */
const heredocCommand: fc.Arbitrary<string> = fc.tuple(
  fc.constantFrom("cat", "bash", "sh", "python3 -", "tee", "jq .", "bash -s", "cat >", "sh -c 'sh'"),
  fc.constantFrom("<<EOF", "<<'EOF'", "<<\"EOF\"", "<<-EOF", "<< EOF"),
  word(2),
  fc.oneof(simpleCommand, fc.constantFrom("$(rm -rf .claude/state)", "plain text .claude/state", "`touch /tmp/claude-subagents/a`", "it's fine")),
).map(([head, opener, target, body]) => head.endsWith(">") ? `${head} ${target} ${opener}\n${body}\nEOF` : `${head} ${opener}\n${body}\nEOF`);

/** A compound: a subshell or a group around a short list. */
const listOf = (item: fc.Arbitrary<string>): fc.Arbitrary<string> =>
  fc.tuple(item, fc.array(fc.tuple(fc.constantFrom(...SEPARATORS), item), { maxLength: 2 }))
    .map(([first, rest]) => `${first}${rest.map(([separator, next]) => `${separator}${next}`).join("")}`);

const compound: fc.Arbitrary<string> = fc.oneof(
  { weight: 1, arbitrary: listOf(simpleCommand).map((list) => `(${list})`) },
  { weight: 1, arbitrary: listOf(simpleCommand).map((list) => `{ ${list}; }`) },
  { weight: 1, arbitrary: listOf(simpleCommand).map((list) => `( ${list} )`) },
  { weight: 1, arbitrary: fc.tuple(simpleCommand, simpleCommand).map(([a, b]) => `if ${a}; then ${b}; fi`) },
  { weight: 1, arbitrary: fc.tuple(simpleCommand, simpleCommand).map(([a, b]) => `while ${a}; do ${b}; done`) },
);

/** A command line: a list of simple commands, compounds and heredoc commands. */
export const commandLine: fc.Arbitrary<string> = listOf(fc.oneof(
  { weight: 6, arbitrary: simpleCommand },
  { weight: 2, arbitrary: compound },
  { weight: 2, arbitrary: heredocCommand },
));

/** The seed and size the golden's generated half was sampled with. */
export const GENERATED_SEED = 286;
export const GENERATED_SIZE = 6000;

/** The generated corpus, deduplicated, in sample order. */
export const generatedCorpus = (): readonly string[] =>
  [...new Set(fc.sample(commandLine, { seed: GENERATED_SEED, numRuns: GENERATED_SIZE }))];
