/** Imperative shell for loading optional `agy` model-routing overrides (ADR-0233). */

import { closeSync, constants as fsConstants, fstatSync, openSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { MAX_AGY_CONFIG_BYTES } from "../core/agy-global-mcp";
import {
  AGY_MODEL_ROUTING_ENV,
  AGY_MODEL_ROUTING_RELATIVE_PATH,
  EMPTY_AGY_MODEL_ROUTING,
  parseAgyModelRoutingConfig,
  type AgyModelRoutingConfig,
} from "../core/agy-model-routing";
import { failure, success, type DomainResult } from "../core/orchestration-contract/identity";
import { describeCause } from "./describe-cause";

/** Path of the optional `agy` model-routing file for this process environment. */
export function agyModelRoutingPath(
  env: NodeJS.ProcessEnv = process.env,
  home: string = env.HOME && env.HOME !== "" ? env.HOME : homedir(),
): string {
  const override = env[AGY_MODEL_ROUTING_ENV];
  return override !== undefined && override.trim() !== ""
    ? resolve(override.trim())
    : resolve(home, AGY_MODEL_ROUTING_RELATIVE_PATH);
}

const hasExplicitAgyRoutingOverride = (env: NodeJS.ProcessEnv): boolean => {
  const raw = env[AGY_MODEL_ROUTING_ENV];
  return raw !== undefined && raw.trim() !== "";
};

/**
 * Load optional `agy` model-routing overrides. Absent file = empty config
 * (catalog defaults); unreadable, non-regular, symlinked, oversize, or
 * malformed file = typed failure (fail closed at spawn validation).
 */
export function loadAgyModelRouting(
  env: NodeJS.ProcessEnv = process.env,
  home?: string,
): DomainResult<AgyModelRoutingConfig, string> {
  const path = agyModelRoutingPath(env, home);
  if (typeof fsConstants.O_NOFOLLOW !== "number" || fsConstants.O_NOFOLLOW === 0) {
    return failure(`cannot inspect ${path}: O_NOFOLLOW is unavailable on this platform`);
  }
  let fd: number;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | (fsConstants.O_NONBLOCK ?? 0));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return hasExplicitAgyRoutingOverride(env)
        ? failure(`${AGY_MODEL_ROUTING_ENV} file does not exist: ${path}`)
        : success(EMPTY_AGY_MODEL_ROUTING);
    }
    if (code === "ELOOP" || code === "EISDIR") {
      return failure(`${path} must be a regular file (not a symlink or directory)`);
    }
    return failure(`cannot read ${path}: ${describeCause(error)}`);
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return failure(`${path} must be a regular file`);
    if (stat.size > MAX_AGY_CONFIG_BYTES) {
      return failure(`${path} exceeds the ${MAX_AGY_CONFIG_BYTES}-byte configuration read limit`);
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const chunk = Buffer.allocUnsafe(16_384);
    while (total <= MAX_AGY_CONFIG_BYTES) {
      const limit = Math.min(chunk.length, MAX_AGY_CONFIG_BYTES + 1 - total);
      const read = readSync(fd, chunk, 0, limit, null);
      if (read === 0) break;
      total += read;
      if (total > MAX_AGY_CONFIG_BYTES) {
        return failure(`${path} exceeds the ${MAX_AGY_CONFIG_BYTES}-byte configuration read limit`);
      }
      chunks.push(Buffer.from(chunk.subarray(0, read)));
    }
    const parsed = parseAgyModelRoutingConfig(Buffer.concat(chunks, total).toString("utf8"));
    return parsed.ok ? parsed : failure(`${path} could not be parsed: ${parsed.error}`);
  } catch (error) {
    return failure(`cannot read ${path}: ${describeCause(error)}`);
  } finally {
    closeSync(fd);
  }
}
