/**
 * The authority digest: the identity of one implementation attempt of one
 * TaskGraph, and its one parser.
 *
 * A leaf, free of Node: the evidence ledger's own types name it through the
 * Problem Report (ADR-0178), and `implementation-completion.ts`, which computes
 * digests and re-exports the type, reads those ledger types.
 *
 * Pure.
 */

import { parseErr, parseOk, type LineParseResult } from "./parse-result";

declare const AUTHORITY_DIGEST: unique symbol;
export type ImplementationAuthorityDigest = string & { readonly [AUTHORITY_DIGEST]: true };

const SHA256_HEX = /^[0-9a-f]{64}$/;

export const parseAuthorityDigest = (raw: unknown, label: string): LineParseResult<ImplementationAuthorityDigest> =>
  typeof raw === "string" && SHA256_HEX.test(raw)
    ? parseOk(raw as ImplementationAuthorityDigest)
    : parseErr(`${label} must be a lowercase SHA-256 digest`);
