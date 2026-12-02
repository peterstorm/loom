# ADR-0120: Both Bash guards read every directory move through one resolver

## Status
Accepted (2026-12-02). Amends ADR-0113 (how the state guard detects and admits `cd`, `pushd` and `popd`) and
ADR-0067 (how the subagent authority guard walks where each segment runs). loom#286 item 2. The verdicts it moved
are justified by the neutral-respelling standard of ADR-0117.

## Context
Both Bash guards must know where a line's relative paths resolve. The state-file guard asks it to decide which
chains a move puts in scope. The subagent authority guard asks it to walk the directories each segment runs in.
Before this change each guard answered the question its own way:

- **The state guard** found moves with directoryChanges in `shell-command-head.ts`. It placed a target through
  its own option filter (MOVE_OPTION). It admitted a segment that moves and writes nothing only when the
  segment's literal first word was `cd`, `pushd` or `popd` (isPlainDirectoryChange). A regex backstop,
  CHANGES_DIRECTORY, marked every relative redirect target unknown when any `cd` word appeared on the line, even
  as an argument (`echo cd`).
- **The authority guard** had its own `directoryMove`. It stripped `builtin`/`command` words and treated every other
  wrapper as moving nothing. It used a static operand with its quotes still on (resolvedCdTarget). It never
  followed `eval`. It admitted a segment by the head walker's head (DIRECTORY_CHANGE_HEADS). A third regex, in
  `readsOnlyPlainly`, decided whether a `cd` made a variable non-inert.

A map of every form against both guards (loom#286) found the two readings drifting on about twenty forms. Seven
of them were fail-opens:

- a quoted target: `cd /tmp/'claude-subagents' && rm -rf ledger.jsonl` (the authority guard looked for a directory
  named with its quotes);
- `eval 'cd /tmp/x' && rm -rf ../claude-subagents` (the authority guard did not follow `eval`);
- `time cd /tmp/x && rm -rf ../claude-subagents` (the authority guard read `time` as an external wrapper);
- an assignment after a subshell or reserved-word opener, `(X=1 cd .claude && rm -rf state)`: the head walker
  stopped at the assignment, so neither guard saw the move;
- a launcher's directory option, `env -C .claude rm -rf state` and `sudo -D /tmp/x rm -rf ../claude-subagents`:
  neither guard read it as a directory;
- an escaped builtin through a variable past the authority guard's 16-spelling cap, `…; T=/tmp; \cd $T && rm -rf
  claude-subagents`: the inertness regex missed the escaped spelling;
- a quoted `cat` heredoc as the target, `cd "$(cat <<'EOF' … EOF)" && rm -rf state` with the body `.claude`:
  the state guard placed the move at the known word's tag as if it were a directory name.

The issue's own example, `(cd x`, was admitted by the authority guard and refused by the state guard.

## Options Considered

1. **One pure resolver in core that returns what a move is, and leaves where it leads to each guard (chosen).**
   - Pros: the drift came from two readings of one segment. The questions after that differ by design: the state
     guard asks whether a move may lead toward guarded state, and the authority guard walks separators, the search
     path and subshells. One reading with two judgments removes the drift and keeps each guard's policy its own.
   - Cons: each guard still turns the ADT into its own consequence, so there are two small matches over it.
2. **Make one guard's resolver canonical and call it from the other.**
   - Cons: neither reading was right on all forms. The authority guard's was wrong on quotes, `eval`, `time` and
     launchers, and the state guard's was wrong on options, `--`, runners and admission. Either would carry its
     fail-opens into the other guard.
3. **Keep both resolvers and add a differential test that they agree.**
   - Cons: it detects the drift and keeps paying for it. Every new spelling would still be taught twice.

## Decision
- **The module.** `core/shell-directory-moves.ts` is pure. `directoryMove(segment, bindings)` returns the move one
  simple command makes:
  - `stays`: the command moves nothing;
  - `moves { via, target, operand }`: a target with one static spelling;
  - `unknown { via, operand }`: a move the guard cannot place. It never guesses, and it keeps the operand it was
    written with so a guard can still name where the move may land.

  `via` says how the move is made:
  - `builtin`: `cd`, `pushd` or `popd`, also behind `builtin` or `command`;
  - `stack`: `pushd -n`, which edits only the directory stack;
  - `indirect`: an `eval` of exactly one move, or `time` or a runner option (`command -p`) in front of the builtin;
  - `launcher`: `env -C`/`--chdir`, `sudo -D`/`--chdir`. Only the launched command runs in the target.

  `MoveBindings` carries what a guard knows: the home `~` expands to, a word's one static spelling with any value
  the guard pins, and whether `$PWD` still names where the shell is. `NO_MOVE_BINDINGS` knows nothing.
- **What the resolver reads.**
  - The head walker finds the command behind reserved words, group and subshell openers, quotes and backslashes.
    It now also skips an assignment word after an opener (`(X=1 cd`, `if X=1 cd`, `case … X=1 cd`) and reports
    that the command has an assignment prefix (`prefixed`).
  - The operand is spelled from the words as written, cut as bash cuts them (`AnalyzedCommand.written`), so a
    quoted target, `${PWD}/x` and `{a,b}` are each one word.
  - Unknown is: `popd`; `pushd` alone or with `±N`; `cd -`; `~user`; `~` with no known home; an option other than
    `-L` (`-P`, `-e`, `-@`); several operands; an assignment prefix; a runtime-built, globbed or tagged operand;
    an `eval` of runtime text or of text that does more than one move; and `time` or `command -p` in front of
    the builtin. An unknown move made through `time` or `command -p` keeps the operand of the move it fronts.
  - A tagged operand is unknown even when its tag is the known-word tag. That tag stands for a heredoc's text the
    line no longer holds, and a typed `≡` cannot be told from it (ADR-0117). `landingOf` still reads the tag as
    the character it is when it names a landing, so a typed `≡` is never judged more leniently than the same word
    with `é`.
  - Stays: `command -v`/`-V`, a loop header binding the name `cd`, and the builtin behind any launcher that runs
    it in another process (`sudo cd`, `env cd`, `nohup cd`, `exec cd`).
- **The admission rule.** `changesDirectoryOnly(move)` is true for a move made by the builtin or the stack. Such a
  segment writes nothing, so both guards admit it and judge where it leads. An indirect or launched move runs
  other text too and is judged as the command it is.
- **The state guard.** It reads each segment's move once (`segmentMoves`) and keeps the policy ADR-0113 gave it:
  - Any `unknown` move puts every chain in scope, and so does a placed move whose target may lead toward guarded
    state (`mayLeadTowardGuarded`, a match over the ADT).
  - A line with any move trusts no relative redirect target.
  - CHANGES_DIRECTORY and MOVE_OPTION are deleted. The walker now reads every form the regex existed to catch,
    and the regex over-read argument words (`echo cd > out.txt`).
- **The authority guard.** It turns each move into a walk step (`stepOf`):
  - `stays`;
  - `moves` and `stacks`;
  - `launches`: the segment runs both where the shell is (its redirects) and in the target (the launched
    command);
  - `unknown`, with the landings the operand may spell given what the line and the environment bind
    (`landingOf` over each bound spelling's views).

  Its own `directoryMove`, resolvedCdTarget, cdDestination, BUILTIN_RUNNERS and the DIRECTORY_CHANGE_HEADS
  admission are deleted. The inertness check names the variables a move's operand reads through the same resolver
  (`moveOperandNames`), recursing through nested bodies and executed programs.
- **Shared names.** `MAX_EVAL_DEPTH`, `mayBindUnseenName` and `commandName` move to or are exported from
  `shell-command-head.ts`, so the resolver and both guards read one definition.
  `resolvedInterpreter` returns the launcher directories it unwrapped beside the interpreter.
- **The agreement seam.** `stateGuardLineMoves` and `authorityLineMoves` expose each guard's per-segment reading.
  A property test asserts that, given the same knowledge (no home, no working directory), the two read the same
  move (kind, via, target) on every segment of every golden line the state guard can read: 14,194 lines, none
  disagreeing. The other 463 hold an unclosed substitution that the state guard blocks unread.

## Verdict changes
The differential golden (ADR-0117) was first extended with a directory-change half: every move form before every
kind of follower, 3,489 lines enumerated in `corpus.ts`. That half was recorded at the commit before this change,
with the existing 11,164 entries unchanged. Four lines found during the change were added afterwards, and their
previous verdicts were checked against the earlier build. The golden now holds 14,657 lines. 13,506 are byte-for-
byte unchanged. 1,147 lines moved in at least one of their five verdicts:

| Verdict | state guard | authority ctx0 | authority ctx1 | authority ctx2 |
|---|---|---|---|---|
| refused → allowed | 332 | 89 | 131 | 35 |
| allowed → refused | 106 | 243 | 256 | 79 |
| same kind, message digest only | 289 | 55 | 116 | 44 |

Another 22 column moves swap one refusal rule for another. The verify-invocation column did not move.

- **Toward allow (439 lines).** Each line now gets exactly the decision kinds that the build before this change gave
  a neutral respelling: the same move spelled the way both guards already read it, or the same words with no move.
  - Respellings checked on all 439 lines:
    - `builtin`/`command` dropped;
    - `--` dropped;
    - a leading `$PWD` written as `.`;
    - an assignment-prefixed move written as `cd "$Z"`;
    - a launcher's `cd` written as the word xd (`sudo xd .claude`), and likewise `command -v xd` and `for xd in`;
    - an argument-word `cd` written as the word xd (`echo xd`);
    - `(cd` written as `( cd`, and a subshell written as a `{ …; }` group;
    - `${T}` written as `$T`.
  - For 404 lines a mechanical rewrite settled it: the line's verdict now equals the rewrite's, and the rewrite's
    verdict did not change. The other 35 were settled by hand-written pairs.
  - Most of these are admissions: a segment that only moves (`builtin cd x`, `( cd x`, `X=1 cd x`) is no longer
    judged as a writer. Others come from the regex backstop no longer reading argument words, and from
    `command -v cd` and `sudo cd`, which move nothing.
  - One existing fixture pinned such a verdict. The loom#118 test in `i6-settlement.matrix.test.ts` used
    `(cd "$(git rev-parse --show-toplevel)" && git rev-parse …)` to stand for the pilot's restore form. That line
    writes nothing and is now allowed, as its `{ …; }` respelling always was. The test now asserts the pilot's
    full form, whose writers still block, beside both write-free spellings.
- **Toward block (363 lines).** Each is one of these drift closures:
  - the seven fail-opens above;
  - `-P`, `-e` and `-@`, now unknown;
  - `cd a b` and globbed operands, now unknown;
  - `command -p cd` and `\time cd`. `\time` is the external program, which cannot move the shell, but it is read
    as `time`: this errs toward refusing;
  - an `eval` of several moves, or of runtime text;
  - a typed `≡` in a target. It cannot be told from the known-word tag (ADR-0117).
- **Digest only.** A refusal now names the real writer rather than a move segment that is newly admitted.

`tests/core/guard-differential.test.ts` pins one line per kind of move in both directions. Each toward-allow pin
sits beside its respelling. `tests/core/shell-directory-moves.test.ts` pins every form against the ADT.

## Consequences
- A new spelling of a move is taught once, in the resolver, and both guards read it.
- A form the resolver cannot place is `unknown`, which both guards treat as fail-closed. A wrong guess cannot
  reach either guard's policy.
- The authority directory property (`subagent-authority-directories.property.test.ts`) covers every spelling the
  resolver reads, and launched final commands. Before this change it failed on `cd /a && eval 'cd /b' && rm -rf .`.
- Residuals, none introduced by this change:
  - a `CDPATH` prefix leaves a bare target unknown, and its value is not searched;
  - the state guard does not judge `bash -c` text for scope;
  - a command name built at runtime that turns out to be `cd`;
  - a tool's own directory option (`git -C`, `tar -C`, `make -C`) is the tool's business;
  - in script mode, a line with an unplaced move judges no relative word;
  - an unplaced move (`cd "$X"`, `popd`) followed by a relative write that climbs out
    (`rm -rf ../claude-subagents`): the authority guard refuses such a word only when it names an audit
    authority entry.
