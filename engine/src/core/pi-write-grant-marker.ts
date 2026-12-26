/**
 * The line by which a child's task carries its one-time write grant
 * (functional core: no I/O). `pi/write-grant.ts` issues and consumes the grant a
 * token names; here is only how a task holds one, so that a backend can be asked
 * whether it may write before anything is consumed.
 */

const MARKER = /<!-- LOOM_PI_WRITE_GRANT:([0-9a-f]{64}) -->/g;

export const writeGrantMarker = (token: string): string => `<!-- LOOM_PI_WRITE_GRANT:${token} -->`;

/** The tokens of every grant `task` carries, in order. */
export const writeGrantTokens = (task: string): readonly string[] => [...task.matchAll(MARKER)].map(([, token]) => token);

export const holdsWriteGrant = (task: string): boolean => writeGrantTokens(task).length > 0;
