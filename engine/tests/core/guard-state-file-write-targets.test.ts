/**
 * The state-file guard judges what a line can write, not what it mentions
 * (loom#216, following #198 Cause 5). Three groups:
 *
 *  - a line that may rebind a command name never trusts a read-only head, so
 *    `cat(){ rm "$1"; }; cat <state>` cannot pass as a read;
 *  - commands that write nothing are admitted whatever they mention: filters,
 *    loops and bindings over reads, redirects to known unguarded files, and
 *    the GitHub invocations that change only GitHub;
 *  - every write that reaches guarded state stays blocked, however spelled.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { inertHelperPatterns } from "../../src/core/guard-state-file";
import { GUARDED, guardDecision } from "../fixtures/guard-decision";

const MARKER = "/tmp/claude-subagents/agent-1.active";

describe("a line that may rebind a command name trusts no read-only head", () => {
  it.each([
    ["a function", `cat(){ rm "$1"; }; cat ${GUARDED}`],
    ["a spaced function", `cat() { rm -f "$1"; }; cat ${GUARDED}`],
    ["the function keyword", `function cat { rm "$1"; }; cat ${GUARDED}`],
    ["an alias", `alias cat=rm; cat ${GUARDED}`],
    ["an alias with expand_aliases", `shopt -s expand_aliases; alias cat=rm; cat ${GUARDED}`],
    ["enable -n", `enable -n echo; echo ${GUARDED}`],
    ["hash -p", `hash -p /bin/rm cat; cat ${GUARDED}`],
    ["a PATH assignment", `PATH=/tmp/evil:$PATH; cat ${GUARDED}`],
    ["a PATH prefix", `PATH=/tmp/evil cat ${GUARDED}`],
    ["an exported PATH", `export PATH=/tmp/evil; cat ${GUARDED}`],
    ["printf -v PATH", `printf -v PATH /tmp/evil; cat ${GUARDED}`],
    ["read PATH", `read PATH <<< /tmp/evil; cat ${GUARDED}`],
    ["BASH_CMDS", `BASH_CMDS[cat]=/bin/rm; cat ${GUARDED}`],
    ["a preloaded library", `LD_PRELOAD=/tmp/evil.so cat ${GUARDED}`],
    ["an inserted dylib", `export DYLD_INSERT_LIBRARIES=/tmp/evil.dylib; cat ${GUARDED}`],
    ["source", `source /tmp/defs.sh; cat ${GUARDED}`],
    ["dot", `. /tmp/defs.sh; cat ${GUARDED}`],
    ["eval of runtime text", `eval "$DEFS"; cat ${GUARDED}`],
    ["eval of a literal definition", `eval 'cat(){ rm "$1"; }'; cat ${GUARDED}`],
    // PR #219 review: a rebinding builtin in any command position.
    ["hash inside a literal eval", `eval 'hash -p /bin/rm cat'; cat ${GUARDED}`],
    ["enable inside a literal eval", `eval 'enable -n echo'; echo ${GUARDED}`],
    ["alias inside a double-quoted eval", `eval "alias cat=rm"; cat ${GUARDED}`],
    ["a nested literal eval", `eval "eval 'hash -p /bin/rm cat'"; cat ${GUARDED}`],
    ["an escaped hash", `\\hash -p /bin/rm cat; cat ${GUARDED}`],
    ["a quoted hash", `'hash' -p /bin/rm cat; cat ${GUARDED}`],
    ["hash behind an assignment prefix", `x=1 hash -p /bin/rm cat; cat ${GUARDED}`],
    ["an escaped enable behind a prefix", `x=1 \\enable -n cat; cat ${GUARDED}`],
    ["hash in a case arm", `case a in a) hash -p /bin/rm cat;; esac; cat ${GUARDED}`],
    ["hash in a later case arm", `case a in b) true;; a) hash -p /bin/rm cat;; esac; cat ${GUARDED}`],
    ["hash behind command", `command hash -p /bin/rm cat; cat ${GUARDED}`],
    ["source behind builtin", `builtin source /tmp/defs.sh; cat ${GUARDED}`],
    ["hash behind time", `time hash -p /bin/rm cat; cat ${GUARDED}`],
    ["alias in a then branch", `if true; then alias cat=rm; fi; cat ${GUARDED}`],
    ["hash after a negation", `! hash -p /bin/rm cat; cat ${GUARDED}`],
    ["hash in a group", `{ hash -p /bin/rm cat; }; cat ${GUARDED}`],
    ["hash on its own line", `hash -p /bin/rm cat\ncat ${GUARDED}`],
    ["a spaced function definition", `cat ( ) { rm "$1"; }; cat ${GUARDED}`],
    ["a brace-less function body", `cat() if rm "$1"; then :; fi; cat ${GUARDED}`],
    ["a DEBUG trap", `trap 'hash -p /bin/rm cat' DEBUG; cat ${GUARDED}`],
    ["a mapfile callback", `mapfile -C 'hash -p /bin/rm cat' -c 1 x < /tmp/l; cat ${GUARDED}`],
    ["BASH_ALIASES", `BASH_ALIASES[cat]=rm; cat ${GUARDED}`],
    ["a quote-split PATH declaration", `declare P""ATH=/tmp/evil; cat ${GUARDED}`],
    ["a quote-split PATH read", `read 'PA'TH <<< /tmp/evil; cat ${GUARDED}`],
  ])("blocks: %s", (_name, command) => {
    expect(guardDecision(command)).toBe("block");
  });

  it.each([
    ["a plain read of PATH", `echo "$PATH"; cat ${GUARDED}`],
    ["a rebinder's name as an argument", `echo hash alias enable source; cat ${GUARDED}`],
    ["a rebinder's name in a pattern", `grep -n "hash -p" ${GUARDED}`],
    ["find's dot", `find . -path ./.claude/state -prune -o -type f -print`],
  ])("rebinds nothing: %s", (_name, command) => {
    expect(guardDecision(command)).toBe("allow");
  });
});

describe("commands that write nothing are admitted whatever they mention", () => {
  it.each([
    ["sort and uniq in a pipe", `grep -o x ${GUARDED} | sort -u | uniq -c | head`],
    ["sort with keys", `jq -r '.tasks[].id' ${GUARDED} | sort -t, -k2,2nr`],
    ["sort under a locale prefix", `jq -r '.tasks[].id' ${GUARDED} | LC_ALL=C sort -u`],
    ["comm, tac, rev, paste, column", `cat ${GUARDED} | rev | tac | paste -sd, | column -t`],
    ["find with prune and print", "find . -path ./.claude/state -prune -o -type f -print"],
    ["a for loop over reads", `for f in ${GUARDED} ${MARKER}; do cat "$f"; done`],
    ["a while loop reading state", `while read -r line; do echo "$line"; done < ${GUARDED}`],
    ["an if over a read", `if grep -q T1 ${GUARDED}; then echo yes; else echo no; fi`],
    ["a group over reads", `{ cat ${GUARDED}; ls /tmp/claude-subagents; }`],
    ["a binding used by a read", `F=${GUARDED}; jq . "$F"`],
    ["a note binding", `N="Earlier attempts failed on ${GUARDED}, now exempt."; echo "$N"`],
    ["a read redirected to a scratch file", `jq . ${GUARDED} > /tmp/scratch/graph.json`],
    ["a printf appended to .gitignore", "printf '.claude/state/\\n' >> .gitignore"],
    ["a loop redirected to a scratch file", `for f in ${GUARDED}; do cat "$f"; done > /tmp/scratch/all.txt`],
    ["git check-ignore", `git check-ignore -v ${GUARDED}`],
    ["gh issue close with a comment", `gh issue close 198 -R o/r --reason completed --comment "see ${MARKER}"`],
    ["gh with a token prefix", `GH_TOKEN=abc gh pr create --title t --body "mentions ${GUARDED}"`],
    ["gh with a substituted token", `GH_TOKEN=$(gh auth token) gh issue comment 1 --body "${MARKER}"`],
    ["gh pr review", `gh pr review 1 --comment --body "${GUARDED}"`],
    ["a helper's own state redirect on a binding line", `F=x; bun cli.ts helper set-phase execute > ${GUARDED}`],
    ["gh issue reopen", `gh issue reopen 1 --comment "${MARKER}"`],
    ["gh pr ready", `gh pr ready "${GUARDED}"`],
  ])("allows: %s", (_name, command) => {
    expect(guardDecision(command)).toBe("allow");
  });

  it.each(["GH_TOKEN", "GITHUB_TOKEN", "GH_HOST", "GH_REPO", "NO_COLOR", "GH_PROMPT_DISABLED", "GH_NO_UPDATE_NOTIFIER"])(
    "allows a gh prefix of %s",
    (name) => {
      expect(guardDecision(`${name}=x gh issue comment 1 --body "${GUARDED}"`)).toBe("allow");
    },
  );

  it.each(["HOME", "CDPATH", "PWD", "OLDPWD", "PATH", "ENV", "BASH_ENV", "IFS", "SHELLOPTS", "BASHOPTS",
    "GLOBIGNORE", "DIRSTACK", "BASH_XTRACEFD", "PROMPT_COMMAND", "PS4"])(
    "blocks a binding of the shell-state name %s on a guarded line",
    (name) => {
      expect(guardDecision(`${name}=/tmp/x; cat ${GUARDED}`)).toBe("block");
    },
  );
});

describe("every write that reaches guarded state stays blocked", () => {
  it.each([
    ["sort -o", `sort -o ${GUARDED} /tmp/x`],
    ["sort --output", `cat /tmp/x | sort --output=${GUARDED}`],
    ["sort -o bundled", `sort -uo ${GUARDED} /tmp/x`],
    ["sort -T into a guarded dir", `sort -T .claude/state ${GUARDED}`],
    ["sort --compress-program", `sort --compress-program=sh ${GUARDED}`],
    ["sort spilling into a guarded TMPDIR", `TMPDIR=.claude/state sort ${GUARDED}`],
    ["uniq with an output operand", `uniq /tmp/x ${GUARDED}`],
    ["find -delete", "find .claude/state -name '*.json' -delete"],
    ["find -exec", "find .claude/state -exec rm {} +"],
    ["find -fprint", "find . -path ./.claude/state -fprint .claude/state/x"],
    ["find with a runtime word", `find .claude/state $ACTION`],
    ["a loop writing state", `for f in ${GUARDED}; do rm "$f"; done`],
    ["a loop binding PATH", `for PATH in /tmp/evil; do cat ${GUARDED}; done`],
    ["a binding reaching rm", `F=${GUARDED}; rm "$F"`],
    ["a binding reaching a redirect", `F=${GUARDED}; echo x > "$F"`],
    ["a binding reaching an unrelated chain", `F=${MARKER}; touch "$F"`],
    ["a binding of IFS", `IFS=/; cat ${GUARDED}`],
    ["a relative target after cd", `cd .claude && jq . state/active_task_graph.json > state/x.json`],
    ["a relative target after pushd", `pushd /tmp; jq . ${GUARDED} > out.json`],
    ["a dot-segment target", `jq . ${GUARDED} > .claude/./state/x.json`],
    ["a doubled-slash target", `jq . ${GUARDED} > .claude//state/x.json`],
    ["a dot-dot target", `jq . ${GUARDED} > .claude/x/../state/x.json`],
    ["a redirect to state", `echo x > ${GUARDED}`],
    ["an append to state", `printf x >> ${GUARDED}`],
    ["a quote-split redirect target", `echo x > .cl'aude'/state/active_task_graph.json`],
    ["a glob redirect target", `jq . ${GUARDED} > .claude/stat*/x.json`],
    ["a brace redirect target", `jq . ${GUARDED} > /tmp/{a,b}.json`],
    ["a runtime redirect target", `jq . ${GUARDED} > "$OUT"`],
    ["a home redirect target", `jq . ${GUARDED} > ~/x.json`],
    ["a file dup", `echo x >&${GUARDED}`],
    ["a read-write open", `cat <> ${GUARDED}`],
    ["a redirect to the marker", `echo x > ${MARKER}`],
    ["a helper redirect through a binding", `F=${MARKER}; bun cli.ts helper set-phase execute > "$F"`],
    ["a non-read-only head", `touch ${GUARDED}`],
    ["a group redirected into state", `{ echo x; } > ${GUARDED}`],
    ["gh with a pager prefix", `GH_PAGER=sh gh pr view 1 --comments "${GUARDED}"`],
    ["gh with a mixed prefix", `GH_TOKEN=a GH_BROWSER=sh gh pr view 1 "${GUARDED}"`],
    ["gh pr checkout", `GH_TOKEN=a gh pr checkout "${GUARDED}"`],
    ["gh pr close", `gh pr close 1 --delete-branch --comment "${GUARDED}"`],
  ])("blocks: %s", (_name, command) => {
    expect(guardDecision(command)).toBe("block");
  });
});

/**
 * loom#282: the state guard refused four read-only commands from the
 * alert-bridge run (Wave 7) because their heads were missing from the
 * allowlist — `awk` without a write form, `cd`, `pgrep`/`pidof`. Each is now
 * judged by what it can write, and every write form of each stays blocked.
 */
describe("read-only awk, cd, pgrep and pidof (loom#282)", () => {
  const JUNIT = ".loom/completion-reports/maven-verify.junit.xml";

  it.each([
    // The four commands of the issue, with the guarded path each named in the run.
    ["the issue's awk sum", `grep -o 'tests="[0-9]*"' ${JUNIT} | awk -F'"' '{t+=$2} END {print t}'`],
    ["the issue's awk sum over guarded state", `grep -o 'id="[0-9]*"' ${GUARDED} | awk -F'"' '{t+=$2} END {print t}'`],
    ["the issue's jq | sort | uniq | awk chain", `jq -r '.tasks[].status' ${GUARDED} | sort | uniq -c | awk '{print $1}'`],
    ["the issue's cd then loop", `cd /repo/.claude/reviews/wave-gate-runs/r1 && for f in artifacts/advisories/*.json; do jq . "$f" ${GUARDED}; done`],
    ["the issue's pgrep", `pgrep -af 'wg-run-1' && cat ${MARKER}`],
    ["pgrep naming guarded state", "pgrep -af active_task_graph"],
    ["pidof", `pidof bun; cat ${GUARDED}`],
    ["gawk with an assignment", `gawk -v n=2 'NR<=n' ${GUARDED}`],
    ["awk reading state behind a reserved word", `for f in ${GUARDED}; do awk 'END {print NR}' < "$f"; done`],
    ["awk with its output redirected to scratch", `awk '{print $1}' ${GUARDED} > /tmp/scratch/ids.txt`],
    ["cd into an unguarded dir beside a guarded read", `cd /repo && awk '{print}' ${GUARDED}`],
    ["a static cd, then a relative climb that reads", `cd src && cat ../README.md; cat ${GUARDED}`],
    ["cd into guarded state, then only reads", "cd .claude/state && cat active_task_graph.json | awk '{print $1}'"],
    ["pushd into guarded state, then a read", "pushd .claude/state >/dev/null && ls"],
    ["popd beside a guarded read", `popd >/dev/null; cat ${GUARDED}`],
    ["a cd to a scratch dir with a static target and a read", `cd /tmp/scratch && jq . /repo/${GUARDED}`],
  ])("allows: %s", (_name, command) => {
    expect(guardDecision(command)).toBe("allow");
  });

  it.each([
    // awk write forms
    ["awk print > file", `awk '{print > "f"}' ${GUARDED}`],
    ["awk print > state", `awk '{print > ".claude/state/x.json"}' ${GUARDED}`],
    ["awk print >> file", `awk '{print >> "/tmp/x"}' ${GUARDED}`],
    ["awk system()", `awk '{system("rm x")}' ${GUARDED}`],
    ["awk system with a space", `awk 'BEGIN { system ("rm ${GUARDED}") }'`],
    ["awk pipe to a command", `awk '{print | "sh"}' ${GUARDED}`],
    ["awk command into getline", `awk 'BEGIN { "rm ${GUARDED}" | getline }'`],
    ["gawk coprocess", `gawk 'BEGIN { print "x" |& "sh" }' ${GUARDED}`],
    ["gawk indirect call", `gawk 'BEGIN { f = "sys" "tem"; @f("rm x") }' ${GUARDED}`],
    ["awk -i inplace", `awk -i inplace '{print}' ${GUARDED}`],
    ["gawk -i inplace", `gawk -i inplace '{sub(/a/,"b")} 1' ${GUARDED}`],
    ["gawk -iinplace", `gawk -iinplace '{print}' ${GUARDED}`],
    ["gawk --include=inplace", `gawk --include=inplace '{print}' ${GUARDED}`],
    ["gawk @include inplace", `gawk '@include "inplace"\n{print}' ${GUARDED}`],
    ["awk -f (an unseen program)", `awk -f script.awk ${GUARDED}`],
    ["awk -f fused", `awk -fscript.awk ${GUARDED}`],
    ["gawk -e then an operand mawk would run", `gawk -e '{print}' ${GUARDED}`],
    ["gawk --profile (writes awkprof.out)", `gawk --profile '{print}' ${GUARDED}`],
    ["gawk -l (a native extension)", `gawk -l filefuncs '{print}' ${GUARDED}`],
    ["awk with a substituted program", `awk "$(cat /tmp/prog.awk)" ${GUARDED}`],
    ["awk with a program built from a known heredoc", `awk "$(cat <<'EOF'\n{print > "f"}\nEOF\n)" ${GUARDED}`],
    ["awk with a substitution inside its program", `awk "{print > \\"$(echo f)\\"}" ${GUARDED}`],
    ["awk with a double-quoted program reading a variable", `awk "{print > $OUT}" ${GUARDED}`],
    ["awk with a runtime operand (a permuting awk reads it as -f)", `awk '{print}' "$X" ${GUARDED}`],
    ["awk behind an unlisted environment prefix", `AWKPATH=/tmp awk '{print}' ${GUARDED}`],
    ["awk redirected into state", `awk '{print}' /tmp/x > ${GUARDED}`],
    ["awk piped into a shell", `awk '{print "rm " $1}' ${GUARDED} | sh`],
    ["awk on a line that rebinds a command name", `alias awk=rm; awk '{print}' ${GUARDED}`],
    ["a path-qualified awk", `/tmp/evil/awk '{print}' ${GUARDED}`],
    // cd: the next segment is still judged
    ["cd into state, then rm", "cd .claude/state && rm *.json"],
    ["cd into state, then a relative redirect", "cd .claude/state && echo x > x.json"],
    ["cd into an ancestor, then a relative rm", `cd .claude && rm -rf state; cat ${GUARDED}`],
    ["cd into the subagent dir's parent, then a relative write", `cd /tmp && touch claude-subagents/a.active; cat ${GUARDED}`],
    ["cd to root, then a relative write", `cd / && rm -rf tmp/claude-subagents; cat ${GUARDED}`],
    ["cd climbing with .., then a relative write", `cd x/.. && rm -rf state; cat ${GUARDED}`],
    ["cd through a runtime target, then a relative write", `cd "$D" && rm -rf state; cat ${GUARDED}`],
    ["cd through a glob, then a relative write", `cd .cl* && rm -rf state; cat ${GUARDED}`],
    ["cd home, then a relative write", `cd && rm -rf state; cat ${GUARDED}`],
    ["cd -, then a relative write", `cd - && rm -rf state; cat ${GUARDED}`],
    ["a static cd, then a relative climb", `cd /tmp/scratch && rm -rf ../claude-subagents; cat ${GUARDED}`],
    ["a subshell cd into an ancestor, then a relative rm", `cat ${GUARDED}; (cd .claude && rm -rf state)`],
    ["a braced cd into an ancestor, then a relative rm", `cat ${GUARDED}; { cd .claude; rm -rf state; }`],
    ["cd with an option into an ancestor", `cat ${GUARDED}; cd -P ./.claude/ && rm -rf state`],
    ["cd behind command", `command cd .claude && rm -rf state; cat ${GUARDED}`],
    ["popd, then a relative write", `popd && rm -rf state; cat ${GUARDED}`],
    ["an escaped cd into state, then rm", "\\cd .claude/state && rm *.json"],
    ["a quoted cd into state, then rm", "'cd' .claude/state && rm *.json"],
    ["builtin cd into an ancestor, then rm", `builtin cd .claude && rm -rf state; cat ${GUARDED}`],
    ["an eval'd cd into an ancestor, then rm", `eval 'cd .claude' && rm -rf state; cat ${GUARDED}`],
    ["a CDPATH-searched cd", `CDPATH=.claude cd state && rm -rf x.json; cat ${GUARDED}`],
    ["cd into state, then a helper writing a relative file", "cd .claude/state && bun cli.ts helper set-phase execute > x.json"],
    ["cd into the subagent dir, then a helper's relative write", "cd /tmp/claude-subagents && bun cli.ts helper set-phase execute > a.active"],
    ["cd, then a loop writing state", `cd .claude/state && for f in *.json; do rm "$f"; done`],
    ["an escaped cd, then a relative redirect on a guarded line", `\\cd .claude; jq . state/active_task_graph.json > state/x.json`],
    // where a move may lead: every target but one plain static spelling is unknown
    ["cd into a home-relative dir, then a relative write", `cd ~/x && rm -rf state; cat ${GUARDED}`],
    ["pushd to a stack entry, then a relative write", `pushd +1 && rm -rf state; cat ${GUARDED}`],
    ["cd to the working dir itself, then a relative write", `cd . && rm -rf state; cat ${GUARDED}`],
    ["cd past -- into an ancestor, then a relative write", `cd -- .claude && rm -rf state; cat ${GUARDED}`],
    ["cd with two targets, then a relative write", `cd a b && rm -rf state; cat ${GUARDED}`],
    ["an eval of runtime text, then a relative write", `eval "$X" && rm -rf state; cat ${GUARDED}`],
    ["a cd nested past the eval depth, then a relative write", `eval eval eval eval eval cd /tmp/scratch && rm -rf state; cat ${GUARDED}`],
    // a loop over the positional parameters binds its name like any loop
    ["a loop with no in-list, then a write through its name", `for o; do rm -rf "$o"; done; cat ${GUARDED}`],
    // pgrep and pidof write nothing, but their output redirects are judged
    ["pgrep redirected into state", `pgrep -af x > ${MARKER}`],
    ["pkill (not a read)", "pkill -f active_task_graph"],
  ])("blocks: %s", (_name, command) => {
    expect(guardDecision(command)).toBe("block");
  });
});

/**
 * Where a line may move the shell, as the head walker resolves it. Text that
 * cannot be followed — runtime text, or `eval`s nested past the depth the
 * walker follows — is an unknown move, never none.
 */
/**
 * A path spelled with `.` or `..` segments names the directory it resolves
 * to: `/tmp/./claude-subagents` is the subagent dir, and the front gate must
 * see it there even when no other segment of the line names guarded state.
 */
describe("dot segments cannot hide a guarded directory from the front gate (loom#282)", () => {
  it.each([
    ["a /./ in the subagent dir", "echo x > /tmp/./claude-subagents/agent.active"],
    ["a /../ into the subagent dir", "touch /tmp/x/../claude-subagents/agent.active"],
    ["a /./ in the state dir", "echo x > .claude/./state/x.json"],
    ["a /../ into the state dir", "rm .claude/x/../state/other.json"],
    ["several", "rm .claude/./a/../b/../state/x.json"],
  ])("blocks: %s", (_name, command) => {
    expect(guardDecision(command)).toBe("block");
  });

  it.each([
    ["a .. that climbs out of the guarded dir", "cat .claude/state/../notes.md"],
    ["dot segments elsewhere", "ls ./src/../docs"],
  ])("allows: %s", (_name, command) => {
    expect(guardDecision(command)).toBe("allow");
  });
});

/**
 * A launcher (`env -C`, `env --chdir=`, `sudo -D`) runs its command in the
 * directory it names, not where the shell is (rf-286c pr-test-analyzer-2).
 * The state guard reads that move with the one resolver the subagent guard
 * reads it with: a launcher that places its command in `.claude` makes its
 * relative write land on guarded state, and one placed elsewhere writes
 * elsewhere. Any launcher on a line — placed or not — is a move, so the guard
 * no longer knows where the line's OTHER relative writes land and blocks them
 * (`relativeTargetsKnown`); the same write on a line without one is allowed.
 * Each line names guarded state, so the front gate hands it to the segment
 * judgment these pins hold.
 */
describe("a launcher's directory decides where its command writes", () => {
  it.each([
    ["env -C", `env -C .claude rm -rf state; cat ${GUARDED}`],
    ["env --chdir=", `env --chdir=.claude rm -rf state; cat ${GUARDED}`],
    ["sudo -D", `sudo -D .claude rm -rf state; cat ${GUARDED}`],
  ])("blocks a write the launcher places in a guarded directory: %s", (_name, command) => {
    expect(guardDecision(command)).toBe("block");
  });

  it.each([
    ["a launched command that writes nothing", `env -C /tmp/x true && cat ${GUARDED}`],
    ["a launched write placed outside guarded state", `env -C /tmp/x rm -rf state; cat ${GUARDED}`],
    ["the same relative write with no launcher on the line", `cat ${GUARDED} > rel`],
  ])("allows: %s", (_name, command) => {
    expect(guardDecision(command)).toBe("allow");
  });

  it.each([
    ["after a placed launcher", `env -C /tmp/x true; cat ${GUARDED} > rel`],
    ["after a launcher whose directory is a variable", `env -C "$T" true; cat ${GUARDED} > rel`],
    ["before the guarded mention", `env -C "$T" true; echo x > rel; cat ${GUARDED}`],
  ])("blocks another relative write on a line holding a launcher: %s", (_name, command) => {
    expect(guardDecision(command)).toBe("block");
  });
});

/**
 * ADR-0142: an engine helper's quoted literal argument is the literal it
 * spells. Bash expands no pattern inside quotes and the engine hands none of
 * its arguments to a shell, so `--remove-file 'scripts/*'` is judged like
 * `--remove-file scripts/x`. The live refusal: four quoted brace lists on one
 * `rescope-task` line exhausted brace expansion, then read over the whole line,
 * and `helper orchestration` is no whitelisted helper. Every other reading keeps
 * its verdict.
 */
describe("an engine helper's quoted literal glob argument (ADR-0142)", () => {
  const RESCOPE = "bun /home/u/loom/engine/src/cli.ts helper orchestration rescope-task --task T159";
  const LIVE_ENTRIES = [
    `src/core/{${["garmin", "instagram", "research", "learning", "curriculum", "master-note", "study", "topic", "podcast", "reminder",
      "roadmap", "feed-parser", "commute-weather", "credential-health", "dotslash-contacts", "artex-tasks", "workout-json", "vault",
      "note-refresh", "pace", "source-repair", "submission", "stream-state", "stored-upload", "citation-resolver", "prompt-builder",
      "skill", "schedule", "scheduled-output", "script-skill", "run-command", "ask", "model-selection", "agent-containment",
      "agent-environment", "permissions", "markdown-to-telegram", "learning-vault-port", "short-hash", "topic-slug"].map((name) => `${name}*`).join(",")}}.ts`,
    "src/core/__fixtures__/{instagram,learning}.ts",
    `src/infra/{agent-backends/,${["apify", "cortex-extract", "document-text", "feed-fetcher", "http-fetch", "instagram", "learning-vault",
      "notebooklm", "pdf-text", "research", "script-workdir", "skill-quality", "skill-watcher", "telegram", "tesseract", "upload-store",
      "vault", "whisper", "workspace-skills"].map((name) => `${name}*`).join(",")}}`,
    `src/orchestration/{${["instagram", "learn", "podcast", "reminder", "research", "scheduled-handler", "scheduler", "script-skill",
      "message-router", "dlq-command"].map((name) => `${name}*`).join(",")},__fixtures__/research.ts}`,
    "scripts/*",
  ];
  const removals = (quote: string): string => LIVE_ENTRIES.map((entry) => `--remove-file ${quote}${entry}${quote}`).join(" ");

  it.each([
    ["single-quoted, the live call", `${RESCOPE} ${removals("'")} --reason "drop glob entries"`],
    ["double-quoted without expansions", `${RESCOPE} ${removals('"')} --reason "drop glob entries"`],
    // The paths these globs reach are not guarded, and each word is expanded by itself (ADR-0199).
    ["unquoted, so bash expands them", `${RESCOPE} ${removals("")} --reason "r"`],
    ["a single quoted glob", `${RESCOPE} --remove-file 'src/core/{garmin-*,instagram-*}.ts' --remove-file 'scripts/*' --reason "r"`],
    ["the same call with plain paths", `${RESCOPE} --remove-file src/core/garmin-sync.ts --remove-file scripts/run.ts --reason "r"`],
    ["a quoted pattern spelling guarded state, which the engine never expands", `${RESCOPE} --remove-file '.claude/stat*' --reason r`],
  ])("allows: %s", (_name, command) => {
    expect(guardDecision(command)).toBe("allow");
  });

  it.each([
    ["an unquoted glob over guarded state beside them", `${RESCOPE} ${removals("")} --remove-file .claude/{stat*,x} --reason "r"`],
    ["a command substitution completing guarded text", `${RESCOPE} --remove-file "$(sed -n 1p file)"/state --reason "r"`],
    ["a command substitution beside quoted globs", `${RESCOPE} ${removals("'")} --remove-file .claude/"$(sed -n 1p file)" --reason "r"`],
    ["a double-quoted glob holding an expansion", `${RESCOPE} --remove-file "$X/.claude/stat*" --reason "r"`],
    ["a redirect into guarded state", `${RESCOPE} ${removals("'")} --reason r > ${GUARDED}`],
    ["a literal guarded path argument", `${RESCOPE} --remove-file '.claude/state/active_task_graph.json' --reason r`],
    ["a non-helper command after it", `${RESCOPE} --remove-file 'scripts/*' --reason r && rm -rf '.claude/stat*'`],
    ["a quoted glob a non-helper writes", `rm -rf '.claude/stat*'`],
    ["a quoted brace an inner shell expands", `bash -c 'rm -rf .claude/sta{te,x}'`],
    ["a quoted glob find expands", `find . -path './.claude/stat*' -delete`],
    ["a quoted Git pathspec", `git rm -r '.claude/stat*'`],
    ["a helper whose output a pipe carries into a shell", `${RESCOPE} --remove-file 'rm -rf .claude/sta{te,x}' --reason r | bash`],
    ["a quoted brace inside a substitution in the helper's arguments", `${RESCOPE} --remove-file $(bash -c 'rm -rf .claude/sta{te,x}') --reason r`],
  ])("keeps blocking: %s", (_name, command) => {
    expect(guardDecision(command)).toBe("block");
  });

  it("makes inert only the pattern characters of a helper's literal quoted regions", () => {
    const INERT = "\uFFFD";
    expect(inertHelperPatterns(`${RESCOPE} --remove-file 'a/{b,c}*.ts' --remove-file "d/?.ts" --reason r`))
      .toBe(`${RESCOPE} --remove-file 'a/${INERT}b,c${INERT}${INERT}.ts' --remove-file "d/${INERT}.ts" --reason r`);
    for (const unchanged of [
      `${RESCOPE} --remove-file "$DIR/{a,b}*" --reason r`,
      `${RESCOPE} --remove-file "\\{a,b}" --reason r`,
      `${RESCOPE} --remove-file "\`ls\`*" --reason r`,
      `${RESCOPE} --remove-file a/{b,c}*.ts --reason r`,
      "rm -rf '.claude/stat*'",
      "bash -c 'rm -rf .claude/sta{te,x}'",
    ]) expect(inertHelperPatterns(unchanged), unchanged).toBe(unchanged);
    // A piped helper, or one holding a substitution, keeps every pattern reading.
    for (const unchanged of [
      `${RESCOPE} --remove-file 'x*' | bash`,
      `${RESCOPE} --remove-file $(echo 'x*') --remove-file 'y*'`,
    ]) expect(inertHelperPatterns(unchanged), unchanged).toBe(unchanged);
    // Only the helper's segment: a quoted glob in the next one keeps its pattern reading.
    expect(inertHelperPatterns(`${RESCOPE} --remove-file 'x*' && rm '.claude/stat*'`))
      .toBe(`${RESCOPE} --remove-file 'x${INERT}' && rm '.claude/stat*'`);
  });

  it("property: a helper call with quoted glob arguments gets the verdict of the same call with plain ones", () => {
    const word = fc.stringMatching(/^[a-z][a-z0-9-]{0,7}$/);
    const decorated = fc.tuple(word, word, fc.constantFrom("*", "?", "{x,y}", "[ab]", "-*")).map(([dir, name, pattern]) => ({
      plain: `src/${dir}/${name}.ts`,
      globbed: `src/${dir}/${name}${pattern}.ts`,
    }));
    fc.assert(fc.property(fc.array(decorated, { minLength: 1, maxLength: 6 }), fc.constantFrom("'", '"'), (paths, quote) => {
      const call = (pick: "plain" | "globbed"): string =>
        `${RESCOPE} ${paths.map((path) => `--remove-file ${quote}${path[pick]}${quote}`).join(" ")} --reason r`;
      expect(guardDecision(call("globbed"))).toBe(guardDecision(call("plain")));
    }));
  });
});

/**
 * A word ends where an unquoted metacharacter stands (`;`, `&`, `|`, `(`, `)`,
 * `<`, `>`), so `(rm -rf .claude/stat*)` globs the word `.claude/stat*`. The
 * front gate cut its glob tokens on whitespace alone, so a glued `)` or `;}`
 * stayed in the last path segment, `stat*)` matched no guarded name and the
 * line was allowed. The cut parts are now tested beside the whitespace
 * tokens, never instead of them: a quoted pattern a program expands itself
 * (`find -path '/tmp/[!;]laude-subagents'`) keeps its reading.
 */
describe("a glob glued to a metacharacter is still a glob over guarded state", () => {
  it.each([
    ["a subshell", "(rm -rf .claude/stat*)"],
    ["a group", "{ rm -rf .claude/stat*;}"],
    ["a background job", "rm -rf .claude/stat*&"],
    ["a pipe", "rm -rf .claude/stat*|cat"],
    ["a list", "rm -rf .claude/stat*&&true"],
    ["a subshell over the subagent dir", "(rm -rf /tmp/claude-sub*)"],
    ["a redirect glued after the glob", "rm -rf .claude/stat*>/dev/null"],
    ["a glob a subshell runs, its paren glued before it", "(.claude/stat*/run)"],
    ["a glob a pipe runs, glued after the bar", "echo x|.claude/stat*/run"],
    ["a quoted pattern holding a metacharacter, which find expands", "find / -path '/tmp/[!;]laude-subagents' -delete"],
  ])("blocks: %s", (_name, command) => {
    expect(guardDecision(command)).toBe("block");
  });

  it.each([
    ["a subshell over unguarded files", "(rm -rf src/*.tmp)"],
    ["a group reading guarded state", "{ cat .claude/stat*/x.json;}"],
  ])("allows: %s", (_name, command) => {
    expect(guardDecision(command)).toBe("allow");
  });

  it("judges a glob glued into a subshell as it judges the same subshell naming the path", () => {
    // The state guard admits no read inside a subshell, spaced or not; the glob no longer escapes that judgment.
    expect(guardDecision("(ls .claude/stat*)")).toBe(guardDecision("(ls .claude/state)"));
    expect(guardDecision("( ls .claude/stat* )")).toBe(guardDecision("( ls .claude/state )"));
  });

  it("property: a guarded glob blocks however a metacharacter is glued to it", () => {
    const glued = fc.constantFrom(
      (word: string) => `(rm -rf ${word})`,
      (word: string) => `{ rm -rf ${word};}`,
      (word: string) => `rm -rf ${word}&`,
      (word: string) => `rm -rf ${word}|cat`,
      (word: string) => `rm -rf ${word}&&true`,
      (word: string) => `rm -rf ${word}>/dev/null`,
      (word: string) => `true;rm -rf ${word}`,
    );
    const guardedGlob = fc.constantFrom(".claude/state", "/tmp/claude-subagents")
      .chain((dir) => fc.integer({ min: dir.lastIndexOf("/") + 2, max: dir.length - 1 }).map((cut) => `${dir.slice(0, cut)}*`));
    fc.assert(fc.property(guardedGlob, glued, (word, wrap) => {
      expect(guardDecision(`rm -rf ${word}`), word).toBe("block");
      expect(guardDecision(wrap(word)), wrap(word)).toBe("block");
    }));
  });
});

/**
 * ADR-0148: a word that is only a substitution's output carries no literal
 * text, so it names nothing guarded, as `$X` names nothing. Matched like `*`,
 * it put every such line in scope, because it matches the one-segment guarded
 * `.loom`. A substitution still reaches guarded state through the literal text
 * its output completes and through the text its body spells.
 */
describe("a substitution's output standing alone names nothing", () => {
  it.each([
    ["kill by a looked-up pid", "kill $(pgrep x)"],
    ["cd to the repository root", "cd $(git rev-parse --show-toplevel) && npm test"],
    ["a loop over changed files", "for f in $(git diff --name-only); do npx prettier --write $f; done"],
    ["the same loop glued to its semicolon", "for f in $(git diff --name-only);do npx prettier --write $f;done"],
    ["an unknowable rm target", "rm -rf $(cat f)"],
    ["the same target glued to a metacharacter", "rm -rf $(cat f);"],
    ["a backtick", "rm -rf `cat f`"],
    ["a path of outputs only", "rm -rf ./$(cat f)/$(cat g)"],
    ["an output as a parameter default", "rm -rf ${Z:-$(cat f)}"],
  ])("allows: %s", (_name, command) => {
    expect(guardDecision(command)).toBe("allow");
  });

  it.each([
    ["output completing a guarded name", "rm -rf .claude/stat$(printf e)"],
    ["output completing a guarded name, glued", "rm -rf .claude/stat$(printf e);"],
    ["output before a guarded segment", "rm -rf $(cat f)/state"],
    ["output before a guarded segment, in a subshell", "(rm -rf $(cat f)/state)"],
    ["a body that spells a guarded dir", "rm -rf $(echo .loom)"],
    ["a body that writes guarded state", "x=$(rm -rf .claude/state)"],
  ])("blocks: %s", (_name, command) => {
    expect(guardDecision(command)).toBe("block");
  });

  it("property: a word of substitution output gets the verdict of the same word spelled with variables", () => {
    const wrapped = fc.constantFrom(
      (word: string) => `rm -rf ${word}`,
      (word: string) => `(rm -rf ${word})`,
      (word: string) => `rm -rf ${word};`,
      (word: string) => `{ rm -rf ${word};}`,
      (word: string) => `rm -rf ${word}|cat`,
      (word: string) => `touch ${word}&`,
      (word: string) => `kill ${word}`,
      (word: string) => `echo x > ${word}`,
      (word: string) => `cd ${word} && npm test`,
      (word: string) => `for f in ${word}; do npx prettier --write $f; done`,
    );
    const spelled = fc.constantFrom(
      ["$(cat f)", "$X"],
      ["`cat f`", "$X"],
      ['"$(cat f)"', '"$X"'],
      ["$(cat f)/$(cat g)", "$X/$Y"],
      ["./$(cat f)", "./$X"],
      ["$(cat f)$(cat g)", "$X$Y"],
      ["${Z:-$(cat f)}", "$X"],
    );
    fc.assert(fc.property(wrapped, spelled, (wrap, [output, variable]) => {
      expect(guardDecision(wrap(output)), wrap(output)).toBe(guardDecision(wrap(variable)));
    }));
  });
});
