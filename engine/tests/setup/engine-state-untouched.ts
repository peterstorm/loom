/**
 * Vitest setup file (registered in `vitest.config.ts`): fails a test that
 * writes state under the real `engine/` directory (`state-write-guard.ts`).
 * `afterAll` covers what a file writes outside its tests.
 */
import { afterAll, afterEach } from "vitest";
import { ENGINE_STATE_DIRECTORIES, stateWriteCheck } from "../fixtures/state-write-guard";

const check = stateWriteCheck(ENGINE_STATE_DIRECTORIES);
afterEach(check);
afterAll(check);
