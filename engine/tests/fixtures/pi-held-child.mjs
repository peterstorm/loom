/**
 * One Pi child session of the installed Pi, with the real Loom extension
 * loaded by Pi's own loader and Pi's fake provider as its model: no network,
 * no credentials. `child-hold-session.test.ts` starts it as a launcher does.
 *
 * usage: node pi-held-child.mjs <json|rpc> <script.json>
 * The script file holds `{ work, agentDir, extension, agent, prompt, turns }`;
 * a turn is `{ "text": … }` or `{ "write": { "path": …, "content": … } }`.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  createAgentSessionFromServices, createAgentSessionRuntime, createAgentSessionServices, ModelRuntime,
  runPrintMode, runRpcMode, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";

const [mode, scriptPath] = process.argv.slice(2);
const { work, agentDir, extension, agent, prompt, turns } = JSON.parse(readFileSync(scriptPath, "utf8"));

const faux = fauxProvider();
faux.setResponses(turns.map((turn) => turn.write === undefined
  ? fauxAssistantMessage([fauxText(turn.text)])
  : fauxAssistantMessage([fauxToolCall("write", turn.write)], { stopReason: "toolUse" })));

const modelRuntime = await ModelRuntime.create({
  authPath: join(agentDir, "auth.json"), modelsPath: null, modelsStorePath: join(agentDir, "models-store.json"), refreshOnCreate: false,
});
modelRuntime.registerNativeProvider(faux.provider);

const runtime = await createAgentSessionRuntime(async ({ cwd, sessionManager, sessionStartEvent }) => {
  const services = await createAgentSessionServices({
    cwd, agentDir, modelRuntime,
    settingsManager: SettingsManager.inMemory({ compaction: { enabled: false } }),
    resourceLoaderOptions: {
      additionalExtensionPaths: [extension], systemPrompt: `<!-- LOOM_PI_AGENT_ID:${agent} -->`,
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    },
  });
  return {
    ...(await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent, model: faux.getModel() })),
    services, diagnostics: services.diagnostics,
  };
}, { cwd: work, agentDir, sessionManager: SessionManager.inMemory(work) });

if (mode === "json") process.exitCode = await runPrintMode(runtime, { mode: "json", initialMessage: prompt });
else await runRpcMode(runtime);
