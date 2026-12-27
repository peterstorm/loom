/** A Wave's plan as an engine shell observes it: its path and the digest of `content`. */
import { sha256Hex } from "../../src/core/digest";
import { parseArtifactDigest } from "../../src/core/orchestration-contract";
import type { ChangedPlan } from "../../src/core/review-subject";
import type { WaveSpecCheckDocumentAuthority } from "../../src/types";
import { value } from "./parse-result";

type NamedPlan = Extract<WaveSpecCheckDocumentAuthority, Readonly<{ path: string }>>;

export const wavePlan = (path: string, content = "# Plan\n"): NamedPlan =>
  ({ path, contentDigest: value(parseArtifactDigest(sha256Hex(content))) });

export const NO_WAVE_PLAN: WaveSpecCheckDocumentAuthority = { path: null, contentDigest: null };

/** The change a review sealed to `sealed` reports once the plan is `plan`. */
export const changedPlan = (sealed: WaveSpecCheckDocumentAuthority, plan: WaveSpecCheckDocumentAuthority): ChangedPlan =>
  ({ kind: "changed", sealed, plan });
