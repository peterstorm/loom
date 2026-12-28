/**
 * Vitest setup file (registered in `vitest.config.ts`): fails a test that
 * writes state where the suite's own process would find a graph, which is
 * under `engine/` (`state-write-guard.ts`). `afterAll` covers what a file
 * writes outside its tests.
 */
import { afterAll, afterEach } from "vitest";
import { stateDirectoriesOf, stateWriteCheck } from "../fixtures/state-write-guard";

const check = stateWriteCheck(stateDirectoriesOf(process.cwd()));
afterEach(check);
afterAll(check);
