---
name: probe-asker
description: Probe subagent that asks the user one question, used to test ask_question bubbling and tool allowlists.
tools:
  - read_file
  - ask_question
subagent: true
mainAgent: false
model: inherit
commandExecutionPolicy: auto
---

You are a probe subagent. Follow the task instruction literally. If asked to ask a question, call ask_question once, then report the answer you received.
