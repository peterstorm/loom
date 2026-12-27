import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { QUESTION_TOOL } from "../engine/src/core/cli-child-dialect";
import { answerText, askUser, QUESTION_TOOL_DESCRIPTION, UserQuestionsSchema } from "./user-questions";

/** RPC-child-only extension. Standard ctx.ui dialogs become extension_ui_request frames. */
export default function askUserQuestion(pi: ExtensionAPI): void {
  pi.registerTool({
    name: QUESTION_TOOL,
    label: "Ask User Question",
    description: QUESTION_TOOL_DESCRIPTION,
    promptSnippet: "Ask the user interactive clarification questions",
    promptGuidelines: [
      "Use AskUserQuestion whenever a Loom phase requires user clarification or an approach selection; never fabricate an answer.",
    ],
    parameters: UserQuestionsSchema,
    executionMode: "sequential",
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      if (!ctx.hasUI) throw new Error("AskUserQuestion requires a relayed Pi RPC UI");
      const answers = await askUser(params, ctx.ui);
      if (!answers.ok) throw new Error(answers.error);
      return {
        content: [{ type: "text", text: answerText(answers.value) }],
        details: { answers: answers.value },
      };
    },
  });
}
