---
name: probe-agent
description: Deterministic probe subagent used to verify Antigravity subagent hooks, lineage and result delivery.
tools:
  - read_file
  - write_file
  - edit_file
  - run_command
subagent: true
mainAgent: false
model: inherit
commandExecutionPolicy: auto
---

You are a probe subagent. Follow the task instruction literally and report one short line of what happened.
