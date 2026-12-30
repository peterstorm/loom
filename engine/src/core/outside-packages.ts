/**
 * Whether a non-relative import names something from outside the repository
 * (loom#295): a module of the runtime, a name with a scheme (`npm:x`), or a
 * package that a `package.json` above the importing file declares.
 *
 * Whatever is not shown to come from outside may be in the repository: a
 * package's own name, a `#` import, a package at `workspace:` or `file:`, an
 * alias no config that was read explains. An npm workspace declares a package
 * of the repository by a plain version, so that one passes for outside.
 *
 * Pure: the manifests arrive through a read port.
 */
import { parseJsoncText } from "./jsonc-text";
import { upwardOf } from "./owner-verification/repo-path";
import type { ReadModule } from "./owner-verification/types";
import { isRecord, type UnknownRecord } from "./plain-record";

/** The packages the manifests above a directory take from outside the repository, and why a manifest could not say. */
export type OutsidePackages = Readonly<{ names: ReadonlySet<string>; unread: readonly string[] }>;

/** Node's modules that need no `node:` before their name. The list is closed: every one Node added since is reached by the scheme alone. */
const RUNTIME_MODULES: ReadonlySet<string> = new Set([
  "assert", "assert/strict", "async_hooks", "buffer", "child_process", "cluster", "console", "constants", "crypto", "dgram",
  "diagnostics_channel", "dns", "dns/promises", "domain", "events", "fs", "fs/promises", "http", "http2", "https", "inspector",
  "inspector/promises", "module", "net", "os", "path", "path/posix", "path/win32", "perf_hooks", "process", "punycode", "querystring",
  "readline", "readline/promises", "repl", "stream", "stream/consumers", "stream/promises", "stream/web", "string_decoder", "sys",
  "timers", "timers/promises", "tls", "trace_events", "tty", "url", "util", "util/types", "v8", "vm", "wasi", "worker_threads", "zlib",
]);

/** Whether `specifier` is a module the runtime itself brings: with Node's or Bun's scheme, or one Node knows without it. */
export const isRuntimeModule = (specifier: string): boolean => /^(?:node|bun):/.test(specifier) || RUNTIME_MODULES.has(specifier);

const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] as const;
const VERSION_IN_REPOSITORY = /^(?:workspace|file|link|portal):/;
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/** Every package `manifest` declares, each with its version. */
const declaredBy = (manifest: UnknownRecord): readonly (readonly [string, string])[] => DEPENDENCY_FIELDS.flatMap((field) => {
  const declared = manifest[field];
  return isRecord(declared) ? Object.entries(declared).flatMap(([name, version]) => typeof version === "string" ? [[name, version] as const] : []) : [];
});

/** What the `package.json` of `directory` and of each directory above it declare. */
export function outsidePackagesOf(directory: string, read: ReadModule): OutsidePackages {
  const declared: (readonly [string, string])[] = [];
  const unread: string[] = [];
  for (const path of upwardOf(directory, ["package.json"])) {
    const file = read(path);
    if (file.kind === "absent") continue;
    if (file.kind === "unreadable") {
      unread.push(file.failure.detail);
      continue;
    }
    const manifest = parseJsoncText(file.text);
    if (!manifest.ok) unread.push(`${path} does not parse: ${manifest.error}`);
    else if (!isRecord(manifest.value)) unread.push(`${path} is not an object`);
    else declared.push(...declaredBy(manifest.value));
  }
  const inRepository = new Set(declared.filter(([, version]) => VERSION_IN_REPOSITORY.test(version)).map(([name]) => name));
  return { names: new Set(declared.map(([name]) => name).filter((name) => !inRepository.has(name))), unread };
}

/** The package a specifier names: its first segment, or its first two when that is a scope. */
const packageOf = (specifier: string): string => specifier.split("/", specifier.startsWith("@") ? 2 : 1).join("/");

/** Where the types of a package that brings none are published: `@acme/ui` as `@types/acme__ui`. */
const typesOf = (name: string): string => `@types/${name.replace(/^@(.+)\//, "$1__")}`;

/** Whether the non-relative `specifier` is shown to name something outside the repository. */
export function namesOutside(specifier: string, { names }: OutsidePackages): boolean {
  const name = packageOf(specifier);
  return SCHEME.test(specifier) || isRuntimeModule(specifier) || names.has(name) || names.has(typesOf(name));
}
