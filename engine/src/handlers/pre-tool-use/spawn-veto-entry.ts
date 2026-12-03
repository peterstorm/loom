/**
 * What one Claude Code spawn veto is: the leaf both its composition
 * (`spawn-vetoes.ts`) and its hook route (`spawnVetoRoute`, `spawn-markers.ts`)
 * build on. Each veto module declares its entry against these types, so the
 * route builder and the veto table never import each other.
 */

import type { HookHandler } from "../../types";

/** Which payload a veto judges: the expanded prompt the child receives, or
 *  the spawn request as the parent wrote it (a marker stays a marker). */
export type SpawnVetoPayload = "expanded-prompt" | "spawn-request";

/** One spawn veto: its hook route name (the hooks.json shim it mirrors), the
 *  payload it judges, and its handler, which never expands a spawn marker. */
export type SpawnVetoEntry = Readonly<{ name: string; judges: SpawnVetoPayload; handler: HookHandler }>;

/** The hook payloads of one spawn: as requested, and with every spawn marker
 *  expanded (the same bytes when there was no marker). */
export type SpawnVetoPayloads = Readonly<Record<SpawnVetoPayload, string>>;
