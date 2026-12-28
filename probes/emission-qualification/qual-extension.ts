/**
 * FR-002 qualification probe — child extension.
 *
 * Registers EVERY emission tool of the frozen registry — its exact schema
 * bytes and the production constrained-sampling request shape
 * `strict: "prefer"` — and points the desktop-vllm provider at the driver's
 * recording proxy, so every wire request the child sends is captured verbatim
 * while the upstream server sees a normal request. Tool NAMES follow
 * `probeRegisteredToolName`: the single-version verdict kinds keep their
 * production names, while the reviewer versions (which share one production
 * name) carry a version suffix so all can register at once.
 *
 * Action methods run inside session_start (loading-time action calls are
 * refused by pi). The execute shell mirrors the production contract: append
 * the received arguments as an observable record, return a minimal
 * terminating acknowledgment, and THROW for refusals (returning never sets
 * isError).
 */

import { EMISSION_TOOL_SPECS, frozenPayloadSchemaParameters, type EmissionSchemaVersion, type EmissionToolSpec } from "../../engine/src/core/emission-tool";

/** One registry cell the probe qualifies. */
export type ProbedCell = Readonly<{
  kind: keyof typeof EMISSION_TOOL_SPECS;
  version: EmissionSchemaVersion;
  registeredToolName: string;
  schemaBytes: string;
}>;

/**
 * The name the child registers one registry cell under — the single source
 * the committed manifest (`fixture-manifest.mts`) takes its
 * `registeredToolName` from, so the driver can never look for a tool the
 * child did not register.
 */
const probeRegisteredToolName = (spec: EmissionToolSpec, version: string): string =>
  Object.keys(spec.schemaVersions).length > 1 ? `${spec.toolName}_${version}` : spec.toolName;

/**
 * Every cell of the frozen registry, in its order. Read off the registry, never
 * listed: a schema Loom can issue and this probe does not ask about would be
 * issued unqualified (ADR-0012).
 */
export const PROBED_CELLS: readonly ProbedCell[] = (Object.keys(EMISSION_TOOL_SPECS) as (keyof typeof EMISSION_TOOL_SPECS)[]).flatMap((kind) => {
  const spec: EmissionToolSpec = EMISSION_TOOL_SPECS[kind];
  return Object.entries(spec.schemaVersions).map(([version, { schemaBytes }]) => ({
    kind,
    version: version as EmissionSchemaVersion,
    registeredToolName: probeRegisteredToolName(spec, version),
    schemaBytes,
  }));
});

/** The part of Pi's extension API this child uses: one narrow port, faked by the manifest test. */
export type QualProbePi = Readonly<{
  on: (event: "session_start", handler: () => Promise<void>) => void;
  registerProvider: (name: string, config: Readonly<{ baseUrl: string }>) => void;
  registerTool: (tool: Readonly<{
    name: string;
    label: string;
    description: string;
    promptSnippet: string;
    promptGuidelines: readonly string[];
    parameters: unknown;
    constrainedSampling: Readonly<{ type: "json_schema"; strict: "prefer" }>;
    execute: (toolCallId: string, params: unknown, ...rest: readonly unknown[]) => Promise<unknown>;
  }>) => void;
  appendEntry: (customType: string, data: unknown) => void;
}>;

const proxyBaseUrl = process.env.QUAL_PROXY_BASE_URL ?? "";

export default function (pi: QualProbePi): void {
  pi.on("session_start", async () => {
    // Route override ONLY — the models catalog (incl. the served model's
    // compat flags) stays exactly as configured.
    pi.registerProvider("desktop-vllm", { baseUrl: proxyBaseUrl });

    for (const { kind, version, registeredToolName: uniqueName, schemaBytes } of PROBED_CELLS) {
      pi.registerTool({
        name: uniqueName,
        label: `Emission ${kind} ${version}`,
        description: `Emit the frozen ${kind} ${version} payload. Parameters ARE the frozen schema.`,
        promptSnippet: `Emit the structured ${kind} (${version}) payload via ${uniqueName}.`,
        promptGuidelines: [
          `Use ${uniqueName} when asked to emit the ${kind} ${version} payload; emit exactly one tool call with the requested JSON as arguments.`,
        ],
        parameters: frozenPayloadSchemaParameters(schemaBytes),
        constrainedSampling: { type: "json_schema", strict: "prefer" },
        async execute(_toolCallId, params) {
          pi.appendEntry("loom-emission-qual-args", { tool: uniqueName, kind, version, args: params });
          return {
            content: [{ type: "text", text: "payload acknowledged" }],
            details: {},
            terminate: true,
          };
        },
      });
    }
  });
}
