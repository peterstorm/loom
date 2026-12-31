# ADR-0231: Stderr stays off the screen that Pi draws

## Status
Accepted (2026-12-31).

- Amends [ADR-0017](ADR-0017-issuance-aware-instructions-and-honest-degraded-routes.md), which reports a degraded route on
  stderr: in Pi's own screen that line now goes to a log.

## Context
Loom's engine and its Pi extension report to the operator on stderr, in some ninety places. Under Claude Code that is a
hook's own output. In Pi they run inside Pi's process, where stderr is the terminal that Pi draws on. Pi redirects its
stdout when a program reads it, and does nothing about stderr.

So each line stood over Pi's screen until the next redraw wiped it. While a review ran, `loom-emission-route` lines covered
the input box. The operator could not read them, and a program that watched the pane took the screen without a box for a
question.

## Options Considered
1. **Leave out the lines that are routine.** Every other line still breaks the screen, and so does the next one that is added.
2. **Give each of the places a port for its report.** The engine would have to know which harness it runs in, ninety times.
3. **Show each line as a notice of Pi.** A review writes dozens, and most ask nothing of the operator.
4. **Take the stream's writes while Pi draws, and keep them in a log (chosen).**

## Decision
**While Pi draws, what is written to stderr goes to `loom-stderr.log` in Pi's agent directory** (`pi/screen-stderr.ts`), and
Pi's footer names the log once it holds something. The extension takes the writes first when a session starts, and gives
them back last when it ends.

**Pi draws exactly while its terminal is in raw mode.** It leaves that mode before it reports its own crash, at its end,
and while an editor is open, so what is written then reaches the terminal as before. In the modes without a screen (`print`,
`json`, `rpc`), as in every child, the terminal is never in raw mode, and nothing changes there.

Stderr that the operator sent to a file or a pipe is left alone. A line that the log does not take is shown as a notice, with
the reason. The log is for its user alone. Once it has reached
1 MB it becomes `loom-stderr.log.old`, in place of the one before.

## Consequences
- The lines can be read afterwards, for the first time in Pi's screen.
- The writes are taken for the whole process, so what Pi or another extension writes to stderr while Pi draws is in the log
  too. It would have broken the screen as well.
- Sessions that run at the same time share the log, and their lines do not say which session wrote them.
  When two of them find the log full at the same moment, the older lines can be lost.
- A child process that inherits the terminal still writes to it directly.
