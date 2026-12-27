/** A Wave's plan as an engine shell observes it: its path and the digest of `content`. */
import { sha256Hex } from "../../src/core/digest";
import { parseArtifactDigest } from "../../src/core/orchestration-contract";
import type { WaveSpecCheckDocumentAuthority } from "../../src/types";
import { value } from "./parse-result";

export type NamedPlan = Extract<WaveSpecCheckDocumentAuthority, Readonly<{ path: string }>>;

export const wavePlan = (path: string, content = "# Plan\n"): NamedPlan =>
  ({ path, contentDigest: value(parseArtifactDigest(sha256Hex(content))) });

export const NO_WAVE_PLAN: WaveSpecCheckDocumentAuthority = { path: null, contentDigest: null };
