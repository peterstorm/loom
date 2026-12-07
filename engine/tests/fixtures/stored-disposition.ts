/**
 * A disposition record as the State File parser admits it (ADR-0090,
 * ADR-0131): how a suite builds a version 1 record without casting its wire
 * shape to the typed one.
 */
import { parseAdvisoryDispositions } from "../../src/core/advisory-disposition-wire";
import type { AdvisoryDisposition } from "../../src/core/advisory-disposition-shape";
import { value } from "./parse-result";

export function storedDisposition(raw: object): AdvisoryDisposition {
  const [record] = value(parseAdvisoryDispositions([raw])) ?? [];
  if (record === undefined) throw new Error(`the stored disposition did not parse: ${JSON.stringify(raw)}`);
  return record;
}
