/**
 * The built halves of the guard differential corpus (loom#286); the golden's
 * other half is the command lines the guards' own suites feed them.
 *
 * The generated half (`generatedCorpus`): command lines built from the shell
 * fragments the Bash guards' fail-open history is made of — quotes (an
 * apostrophe inside double quotes), `$(…)`, backticks, process substitution,
 * every `${…}` operator form, quoted and unquoted heredocs, `cd`/`pushd`/`popd`
 * in their escaped and wrapped spellings, `mv`, `eval`, subshells and groups,
 * guarded paths with `..`, `.` and `//` segments, loops, bindings, redirects,
 * and the characters and words a substitution placeholder is spelled with.
 * Sampled with a fixed seed, so the corpus is the same on every run.
 *
 * The directory-change half (`directoryChangeCorpus`, loom#286 item 2): every
 * form of a move before every kind of follower, enumerated rather than
 * sampled.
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

/**
 * Every way a command line may change the directory a relative path resolves
 * in (loom#286 item 2): `cd`, `pushd` and `popd` in each spelling and behind
 * each runner, wrapper, prefix, compound opener and `eval`; a launcher's
 * directory option (`env -C`, `sudo -D`); and the words that only look like a
 * move. Recorded before the one move resolver replaced the two guards' own.
 */
const MOVE_FORMS: readonly string[] = [
  // plain targets, every operand shape
  "cd .claude", "cd .claude/state", "cd /tmp", "cd /tmp/x", "cd /tmp/claude-subagents", "cd /audits", `cd ${RUN}`, "cd dist",
  "cd /audits/'run-1'", "cd /audits/run-\"1\"", "cd /tmp/'claude-subagents'", "cd .cl'aude'", "cd \"/tmp/x\"", "cd /tmp/x/",
  "cd x/..", "cd /audits/x/../run-1", "cd ''", "cd +1", "cd a b", "cd", "cd ~", "cd ~/x", "cd ~u", "cd -",
  "cd $PWD/x", "cd $PWD/.claude", "cd \"$PWD\"/x", "cd /a$PWD", "cd \"$D\"", "cd $D", "cd $T", "cd ${T}/x", "cd $(printf .claude)", "cd .cl*",
  // options
  "cd -- .claude", `cd -- ${RUN}`, "cd -P .claude", `cd -P ${RUN}`, "cd -L /tmp/x", "cd -e /tmp/x", "cd -@ x", "cd -LP /tmp",
  // the directory stack
  "pushd .claude", `pushd ${RUN}`, "pushd -n .claude", `pushd -n ${RUN}`, "pushd -n", "pushd", "pushd +1", "pushd -2", "popd", "popd +1", "popd -n",
  // spellings of the builtin's name
  "\\cd .claude", "'cd' .claude", "c\\d .claude", "\"cd\" /tmp/x", `\\cd ${RUN}`, "\\pushd /tmp/x",
  // runners that run the builtin, and options that keep it from moving
  "builtin cd .claude", `builtin cd ${RUN}`, "command cd .claude", `command cd ${RUN}`, "command -p cd /tmp/x", "command -v cd", "command -V cd",
  "builtin pushd /tmp/x", "command builtin cd /tmp/x",
  // the time keyword
  "time cd .claude", `time cd ${RUN}`, "time -p cd /tmp/x", "\\time cd /tmp/x",
  // launchers: an external program cannot move the shell
  "sudo cd .claude", "env cd .claude", "nohup cd /tmp/x", "exec cd /tmp", "nice cd /tmp/x", "timeout 5 cd /tmp/x", "xargs cd",
  // environment prefixes
  "CDPATH=/tmp cd claude-subagents", "CDPATH=.claude cd state", "X=1 cd .claude", `X=1 cd ${RUN}`, "HOME=/tmp cd", "PWD=/tmp cd $PWD/x",
  // eval
  "eval cd .claude", "eval 'cd .claude'", "eval \"cd /tmp/x\"", `eval 'cd ${RUN}'`, `eval cd ${RUN}`, "eval \"cd $T\"", "eval \"$X\"",
  "eval 'cd a; cd b'", "eval 'cd /tmp/x; ls'", "eval eval cd /tmp/x", "eval eval eval eval eval cd /tmp/x", "builtin eval 'cd /tmp/x'",
  "sudo eval 'cd /tmp/x'", "eval 'pushd -n /tmp/x'", "eval 'env -C .claude rm -rf state'", "eval 'cd /tmp/x' 'more'", "eval \"$c /tmp/x\"",
  // loop headers and coprocesses
  "for cd in /tmp", "for cd in .claude; do :; done", "coproc cd /tmp/x", "select cd in a; do :; done",
];

/** Launchers that run a command in another directory, each with the command it runs. */
const LAUNCHER_FORMS: readonly string[] = [
  "env -C .claude rm -rf state", "env --chdir=.claude rm -rf state", "env --chdir .claude rm -rf state", "env -C.claude rm -rf state",
  "env -iC .claude rm -rf state", "env -C /tmp/x rm -rf ../claude-subagents", "env -C /tmp rm -rf claude-subagents",
  `env -C ${RUN} rm verdicts.json`, "env -C \"$T\" rm -rf claude-subagents", "env -C /tmp/x -C y rm -rf z", "env -u X -C /tmp/x rm -rf ../claude-subagents",
  "sudo -D /tmp/x rm -rf ../claude-subagents", "sudo --chdir=/tmp/x rm -rf ../claude-subagents", "sudo -D .claude rm -rf state",
  `sudo -D ${RUN} rm verdicts.json`, "sudo -u root -D /tmp/x rm -rf ../claude-subagents", "env -C /tmp/x cat ../claude-subagents/a > out.txt",
  "env -C .claude cat state/active_task_graph.json", "nice env -C /tmp/x rm -rf ../claude-subagents", "env -C /tmp/x bash -c 'rm -rf ../claude-subagents'",
  "git -C /tmp/x status", "git -C .claude/state log", "tar -C /tmp/x -xf a.tar", "make -C /tmp/x", "env -S 'cd /tmp/x'",
];

/** What runs after a move: writes and reads, relative and absolute, and the two move targets (`mv`, `git mv`). */
const AFTER_A_MOVE: readonly string[] = [
  "rm -rf state", "rm -rf ../claude-subagents", "rm verdicts.json", "cat active_task_graph.json", "ls",
  "echo x > out.txt", "mv x active_task_graph.json", "git mv x verdicts.json",
];

/** Lines whose `cd`, `pushd` or `popd` word is not a move, beside a guarded read and a relative redirect. */
const NOT_A_MOVE: readonly string[] = [
  "echo cd > out.txt; cat .claude/state/f", "cat .claude/state/f | grep cd > out.txt", "cat .claude/state/f | grep popd > out.txt",
  "case $x in cd) cat .claude/state/f > out.txt;; esac", "for cd in a; do cat .claude/state/f > out; done", "!cd x > out.txt; cat .claude/state/f",
  "command -v cd > out.txt; cat .claude/state/f", "type cd > out.txt; cat .claude/state/f", "help pushd > out.txt; cat .claude/state/f",
  "which cd > out.txt; cat .claude/state/f", "echo x > out.txt; cat .claude/state/f", "cat .claude/state/f > out.txt",
  "bash -c 'cd .claude && rm -rf state'; cat .claude/state/f", "x=cd; cat .claude/state/f > out.txt",
];

/** A run of 17 bindings of T: past the 16 spellings the authority guard builds for one word. */
export const PAST_THE_SPELLING_CAP = Array.from({ length: 17 }, (_, index) => `T=/v${index}; `).join("");

/** Moves inside compound syntax, the forms the head walker must see past, and moves through a bound variable. */
const COMPOUND_MOVES: readonly string[] = [
  "(cd .claude && rm -rf state); cat .claude/state/f", "( cd .claude && rm -rf state ); cat .claude/state/f",
  "(X=1 cd .claude && rm -rf state); cat .claude/state/f", "( X=1 cd .claude && rm -rf state ); cat .claude/state/f",
  "{ cd .claude; rm -rf state; }; cat .claude/state/f", "{ X=1 cd .claude; rm -rf state; }; cat .claude/state/f",
  "if cd .claude; then rm -rf state; fi; cat .claude/state/f", "if X=1 cd .claude; then rm -rf state; fi; cat .claude/state/f",
  "! cd .claude || rm -rf state; cat .claude/state/f", "! X=1 cd .claude || rm -rf state; cat .claude/state/f",
  "while X=1 cd .claude; do rm -rf state; done; cat .claude/state/f", "case x in x) X=1 cd .claude; rm -rf state;; esac; cat .claude/state/f",
  "(cd /tmp/x && rm -rf ../claude-subagents)", "(X=1 cd /tmp/x && rm -rf ../claude-subagents)", "{ X=1 cd /tmp/x; rm -rf ../claude-subagents; }",
  `(X=1 cd ${RUN} && rm verdicts.json)`, `(cd ${RUN} && ls)`, "(cd /tmp && ls)", "( cd /tmp && ls )", "(cd .claude/state && ls)",
  "( cd .claude/state && ls )", "(A=1 B=2 C=3 D=4 E=5 F=6 G=7 H=8 cd /tmp/x && rm -rf ../claude-subagents)",
  "coproc cd /safe && rm -rf claude-subagents", "cd /tmp/x | rm -rf ../claude-subagents", "cd /tmp/x & rm -rf ../claude-subagents",
  "T=/tmp; cd $T && rm -rf claude-subagents", "T=/tmp; \\cd $T && rm -rf claude-subagents", "T=/tmp; builtin cd $T && find . -delete",
  `${PAST_THE_SPELLING_CAP}T=/tmp; cd $T && rm -rf claude-subagents`,
  `${PAST_THE_SPELLING_CAP}T=/tmp; \\cd $T && rm -rf claude-subagents`,
  `${PAST_THE_SPELLING_CAP}T=/tmp; 'cd' $T && rm -rf claude-subagents`,
  `${PAST_THE_SPELLING_CAP}T=/tmp; eval "cd $T" && rm -rf claude-subagents`,
  `${PAST_THE_SPELLING_CAP}T=/tmp; echo $(cd $T && rm -rf claude-subagents)`,
  "T=/tmp; eval \"cd $T\" && rm -rf claude-subagents", "cd /tmp/x && cd .. && rm -rf claude-subagents",
];

/**
 * Moves whose operand the guards replace with a word tag, found while the one
 * resolver replaced the guards' own: a quoted `cat` heredoc's output stood as
 * a literal directory name, so the state guard placed the move there.
 */
const TAGGED_MOVES: readonly string[] = [
  "cd \"$(cat <<'EOF'\n.claude\nEOF\n)\" && rm -rf state; cat .claude/state/f",
  "pushd \"$(cat <<'EOF'\n.claude\nEOF\n)\"; rm -rf state; cat .claude/state/f",
  "eval \"$(cat <<'EOF'\ncd .claude\nEOF\n)\" && rm -rf state; cat .claude/state/f",
  "cd \"$(cat <<'EOF'\n/tmp/x\nEOF\n)\" && rm -rf ../claude-subagents",
];

/** The directory-change half of the golden: each move form before each follower, joined by `&&` and by `;`, alone and beside a guarded read. */
export const directoryChangeCorpus = (): readonly string[] => [...new Set([
  ...MOVE_FORMS.flatMap((move) => AFTER_A_MOVE.flatMap((after) => [" && ", "; "].flatMap((separator) => [
    `${move}${separator}${after}`,
    `${move}${separator}${after}; cat .claude/state/f`,
  ]))),
  ...LAUNCHER_FORMS.flatMap((launcher) => [launcher, `${launcher}; cat .claude/state/f`]),
  ...NOT_A_MOVE,
  ...COMPOUND_MOVES,
  ...TAGGED_MOVES,
])];
