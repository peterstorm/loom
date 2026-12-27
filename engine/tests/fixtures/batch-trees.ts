/** Files, requests and trees as the batch tree suites write them (ADR-0181), each file through the parsers its observation uses. */
import type { BatchRequest, TreeFile } from "../../src/core/batch-tree";
import { sha256Hex } from "../../src/core/digest";
import { nonEmptyOf, parseArtifactDigest, type NonEmpty } from "../../src/core/orchestration-contract/identity";
import { parseReviewPath } from "../../src/core/review-path";
import { value } from "./parse-result";

export const treeFile = (path: string, text = path): TreeFile => ({ path: value(parseReviewPath(path)), digest: value(parseArtifactDigest(sha256Hex(text))) });
export const batchRequests = (first: string, ...others: readonly string[]): NonEmpty<BatchRequest> => {
  const request = (requestId: string): BatchRequest => ({ requestId, role: "code-reviewer" });
  return nonEmptyOf(request(first), ...others.map(request));
};
