# Remediation: a CLI child starts on every Pi Loom supports (loom#571)

Source review: `rf-571a1`, one critical, upheld by two lenses, one undecided.

## Root cause

`openCliChildSession` calls Pi's `emitBeforeAgentStart` itself. That call has had three forms, and the upgrade to Pi
1.10.0 replaced one form by another, while Loom's declared range stays `*`. On an older Pi every `claude` and `agy`
child would have failed to open.

## Invariant

`startAgentRun` in `pi/agent-start-call.ts` is the only caller. It uses the form in which a listener on a second runner
hears both the prompt and the system prompt, before the extension hears of the run. A Pi that takes none is refused.

## Siblings

Every other Pi call the upgrade touched was compared with the sources of 0.84.2: the runner's constructor, `emit`,
`emitToolCall`, `emitToolResult`, `onError`, the resource loader, the session manager and the return value of `on`.
None breaks one way.
