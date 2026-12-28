import type { AcceptedSource } from "../../src/core/accepted-source";
import { REFUTATION_V1 } from "./issued-emission";

/** The source of a verdict one executed emission call delivered. */
export const emissionSource = (toolCallId: string): AcceptedSource => Object.freeze({
  source: "emission-tool",
  toolCallId,
  producerKind: REFUTATION_V1.kind.kind,
  emissionSchemaVersion: REFUTATION_V1.version,
  schemaDigest: REFUTATION_V1.schemaDigest,
});
