/**
 * DeepSeek Harness host discovery and module loading.
 *
 * The standalone launcher uses exactly one DeepSeek Harness installation:
 *   - an explicit selection — `--dsh-path` / `DSH_PATH` / `DSH_ACP_HOST`: a
 *     `dsh` binary path, the `@deepseek-ai/dsh` package directory, an npm
 *     prefix, or any directory whose `node_modules` carries the
 *     `@deepseek-ai` scope (the literal value {@link BUNDLED_HOST} names the
 *     packaged runtime explicitly);
 *   - otherwise, the package's own pinned, integrity-checked standalone
 *     runtime — acquired on demand and cached, always, no matter who
 *     launched the process.
 *
 * Implicit discovery (a `dsh` on PATH, in the invoking directory, or in
 * global npm) is deliberately absent: an unrelated or stale install must
 * never hijack the runtime an embedder shipped (Martty issue #157). When
 * dsh-acp is mounted as a Cordis plugin instead — Martty's plugin-mode
 * launch — `src/plugin.ts` makes the mounting host the runtime, checking it
 * against the same range.
 *
 * Every selected installation is checked against the `@deepseek-ai/dsh`
 * floor declared in `engines.dsh`; a selection below it
 * fails with a message naming the version found, where it came from, and
 * the supported range.
 *
 * Modules are imported from the resolved tree with Node's ascending
 * `node_modules` walk, honoring package `exports` maps (including subpaths
 * such as `@deepseek-ai/dsh-session/invariant`). Every runtime value comes
 * from the host tree — including cordis itself, so plugin/service identity is
 * never split across two cordis copies.
 */

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

import { dshVersionSupported, dshVersionUntested, refusalMessage, supportedDshRange, untestedMessage } from "./compat.ts";
import { logDebug, logWarn } from "./log.ts";
import { resolveStandaloneRuntime, RuntimeUnavailableError } from "./runtime.ts";

export { supportedDshRange };

/**
 * The explicit `--dsh-path`/`DSH_PATH`/`DSH_ACP_HOST` value that names the
 * packaged standalone runtime — also the default when nothing is selected.
 */
export const BUNDLED_HOST = "bundled";

/** A resolved DeepSeek Harness installation. */
export interface HarnessHost {
    /** Directory from which `@deepseek-ai/*` modules resolve (ascending walk). */
    base: string;
    /** Version of the anchor package the host was validated against. */
    version: string | undefined;
    /** Version of the `@deepseek-ai/dsh` launcher, checked for compatibility. */
    dshVersion: string | undefined;
    /** How the host was found (for diagnostics). */
    source: string;
}

export class HarnessNotFoundError extends Error {
    constructor(probed: string[], explicit?: string, detail?: string) {
        super(
            explicit !== undefined
                ? [
                      "could not find a usable DeepSeek Harness runtime.",
                      "",
                      "The DeepSeek Harness named by --dsh-path/DSH_PATH is missing or invalid:",
                      `    ${explicit}`,
                      "Point it at an existing installation (dsh binary, package dir, or npm root),",
                      "or use the packaged runtime instead:",
                      "    dsh-acp --dsh-path bundled",
                  ].join("\n")
                : [
                      "could not find a usable DeepSeek Harness runtime.",
                      "",
                      "The pinned standalone DeepSeek Harness runtime could not be acquired.",
                      ...(detail !== undefined ? ["", detail] : []),
                      "",
                      "Acquire it once, with network access:",
                      "    dsh-acp --prefetch-runtime",
                      "or point at a local runtime archive:",
                      "    DSH_ACP_RUNTIME_TARBALL=/path/to/dsh-runtime.tgz dsh-acp",
                      "or use an existing installation:",
                      "    DSH_PATH=/path/to/dsh dsh-acp        (dsh binary, package dir, or npm root)",
                      "",
                      probed.length > 0
                          ? `Looked at:\n${probed.map((p) => `    ${p}`).join("\n")}`
                          : "",
                  ]
                      .join("\n")
                      .trimEnd(),
        );
    }
}

/** A discovered installation below the supported `@deepseek-ai/dsh` floor. */
export class HarnessCompatibilityError extends Error {
    constructor(
        public readonly host: HarnessHost,
        public readonly supported: string,
    ) {
        super(
            [
                refusalMessage(host.dshVersion ?? "unknown version", host.source, supported),
                "",
                "Upgrade it (npm install -g @deepseek-ai/dsh@latest), remove it,",
                "or use the packaged runtime instead:",
                "    dsh-acp --dsh-path bundled",
            ].join("\n"),
        );
        this.name = "HarnessCompatibilityError";
    }
}

/** The runtime package whose version describes the resolved harness tree. */
const ANCHOR = "@deepseek-ai/dsh-agent";
/** Profile boot requires the launcher package in the same resolvable tree. */
const PROFILE_LAUNCHER = "@deepseek-ai/dsh";

function packageDirFrom(base: string, name: string): string | undefined {
    // Node's ascending node_modules walk, starting at `base`.
    let dir = resolve(base);
    for (;;) {
        const candidate = join(dir, "node_modules", ...name.split("/"));
        if (existsSync(join(candidate, "package.json"))) return candidate;
        // `base` may itself be a node_modules root or a scope parent.
        const direct = join(dir, ...name.split("/"));
        if (dir.endsWith(`${sep}node_modules`) && existsSync(join(direct, "package.json"))) return direct;
        const parent = dirname(dir);
        if (parent === dir) return undefined;
        dir = parent;
    }
}

function versionOf(packageDir: string): string | undefined {
    try {
        const parsed = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")) as {
            version?: unknown;
        };
        return typeof parsed.version === "string" ? parsed.version : undefined;
    } catch {
        return undefined;
    }
}

function hostAt(base: string, source: string): HarnessHost | undefined {
    const anchor = packageDirFrom(base, ANCHOR);
    const launcher = packageDirFrom(base, PROFILE_LAUNCHER);
    if (anchor === undefined || launcher === undefined) return undefined;
    return { base: resolve(base), version: versionOf(anchor), dshVersion: versionOf(launcher), source };
}

/** Interpret an explicit --dsh-path/DSH_PATH value (binary, package dir, prefix…). */
function hostFromExplicit(explicit: string): HarnessHost | undefined {
    const path = resolve(explicit);
    const bases: string[] = [];
    let stat: "file" | "dir" | undefined;
    try {
        stat = realpathSync(path) !== undefined && existsSync(join(path, ".")) ? "dir" : "file";
    } catch {
        stat = undefined;
    }
    if (existsSync(path)) {
        // A file is taken to be the dsh launcher: resolve symlinks (npm bin
        // links live outside the package) and walk up from the real script.
        try {
            const real = realpathSync(path);
            stat = real === path && existsSync(join(path, "package.json")) ? "dir" : stat;
            bases.push(dirname(real));
        } catch {
            bases.push(dirname(path));
        }
        bases.push(path, join(path, "node_modules"), join(path, "lib", "node_modules"));
    }
    for (const base of bases) {
        const host = hostAt(base, `--dsh-path/DSH_PATH (${explicit})`);
        if (host !== undefined) return host;
    }
    return undefined;
}

/**
 * Resolve the single DeepSeek Harness installation this process uses.
 *
 * An explicit selection is validated and compatibility-checked; with no
 * selection (or the literal {@link BUNDLED_HOST}) the pinned runtime is
 * acquired on demand and cached — ambient installs are never consulted.
 *
 * @throws HarnessNotFoundError when the selection names nothing usable, or
 *         when the pinned runtime cannot be acquired.
 * @throws HarnessCompatibilityError when it names an install below the floor;
 *         one newer than any tested dsh is used with a warning.
 */
export async function resolveHost(explicit?: string): Promise<HarnessHost> {
    if (explicit !== undefined && explicit !== BUNDLED_HOST) {
        const host = hostFromExplicit(explicit);
        if (host !== undefined) {
            if (!dshVersionSupported(host.dshVersion)) throw new HarnessCompatibilityError(host, supportedDshRange());
            if (dshVersionUntested(host.dshVersion)) logWarn(untestedMessage(host.dshVersion ?? "unknown version", host.source));
            return host;
        }
        // An explicit path that does not resolve is an error, not a fallback:
        // silently using another installation would be worse than failing.
        throw new HarnessNotFoundError([`--dsh-path/DSH_PATH: ${explicit}`], explicit);
    }
    let runtime: string;
    try {
        runtime = await resolveStandaloneRuntime();
    } catch (error: unknown) {
        if (error instanceof RuntimeUnavailableError) {
            throw new HarnessNotFoundError(["bundled standalone runtime"], undefined, error.message);
        }
        throw error;
    }
    const host = hostAt(runtime, "bundled standalone runtime");
    if (host === undefined) throw new HarnessNotFoundError(["bundled standalone runtime"]);
    if (!dshVersionSupported(host.dshVersion)) throw new HarnessCompatibilityError(host, supportedDshRange());
    return host;
}

// ---------------------------------------------------------------------------
// Module loading
// ---------------------------------------------------------------------------

type ModuleNamespace = Record<string, unknown>;

function entryFile(packageDir: string, subpath: string | undefined): string {
    const manifest = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")) as {
        exports?: unknown;
        main?: unknown;
    };
    const key = subpath === undefined ? "." : `./${subpath}`;
    const exportsMap = manifest.exports;
    let target: unknown;
    if (typeof exportsMap === "string") {
        if (key === ".") target = exportsMap;
    } else if (exportsMap !== null && typeof exportsMap === "object") {
        const entry = (exportsMap as Record<string, unknown>)[key];
        target = entry;
    }
    // Conditional exports: prefer import > default.
    if (target !== null && typeof target === "object") {
        const conditions = target as Record<string, unknown>;
        target = conditions["import"] ?? conditions["default"] ?? conditions["node"];
        if (target !== null && typeof target === "object") {
            const nested = target as Record<string, unknown>;
            target = nested["default"] ?? nested["import"];
        }
    }
    if (typeof target !== "string" && key === "." && typeof manifest.main === "string") {
        target = manifest.main;
    }
    if (typeof target !== "string") {
        throw new Error(`cannot resolve entry ${key} of ${packageDir}`);
    }
    return join(packageDir, target);
}

/** Resolve one @deepseek-ai module through the selected Host tree. */
export function hostModuleUrl(host: HarnessHost, specifier: string): string {
    const [scope, packageName, ...rest] = specifier.split("/");
    if (scope === undefined || packageName === undefined) throw new Error(`invalid specifier: ${specifier}`);
    const name = `${scope}/${packageName}`;
    const packageDir = packageDirFrom(host.base, name);
    if (packageDir === undefined) {
        throw new Error(
            `the DeepSeek Harness installation at ${host.base} (${host.source}) does not provide ${name}`,
        );
    }
    if (rest.length === 1 && rest[0] === "package.json") {
        return pathToFileURL(join(packageDir, "package.json")).href;
    }
    return pathToFileURL(entryFile(packageDir, rest.length > 0 ? rest.join("/") : undefined)).href;
}

/**
 * Import one module from the host installation.
 *
 * @param specifier - e.g. `@deepseek-ai/dsh-llm` or `@deepseek-ai/dsh-session/invariant`.
 */
export async function loadHostModule(host: HarnessHost, specifier: string): Promise<ModuleNamespace> {
    const url = hostModuleUrl(host, specifier);
    logDebug(`loading ${specifier} from ${url}`);
    return (await import(url)) as ModuleNamespace;
}

// ---------------------------------------------------------------------------
// The kit: every harness module the composition and bridge need
// ---------------------------------------------------------------------------

/** Type-only views of the host modules (erased at build; values are dynamic). */
export interface HarnessKit {
    host: HarnessHost;
    /** Host cordis: `new kit.cordis.Context()`. */
    cordis: typeof import("@deepseek-ai/cordis");
    llm: typeof import("@deepseek-ai/dsh-llm");
    session: typeof import("@deepseek-ai/dsh-session");
    sessionStore?: typeof import("@deepseek-ai/dsh-session-store");
    sessionTitle: typeof import("@deepseek-ai/dsh-session-title");
    sandboxPolicy: typeof import("@deepseek-ai/dsh-sandbox-policy");
    /** Plugin modules keyed by short name; passed to `ctx.plugin` as-is or via `.default`. */
    plugins: Record<string, ModuleNamespace>;
}

/** Plugin modules loaded for the composition, keyed by short name. */
export const PLUGIN_SPECIFIERS = {
    timer: "@deepseek-ai/cordis-plugin-timer",
    llmRuntime: "@deepseek-ai/dsh-llm",
    sessionStore: "@deepseek-ai/dsh-session",
    sessionTitle: "@deepseek-ai/dsh-session-title",
    systemPrompt: "@deepseek-ai/dsh-system-prompt",
    tools: "@deepseek-ai/dsh-tools",
    agents: "@deepseek-ai/dsh-agent",
    agentLoop: "@deepseek-ai/dsh-agent-loop",
    llmRetry: "@deepseek-ai/dsh-llm-retry",
    jobs: "@deepseek-ai/dsh-jobs-local",
    homePaths: "@deepseek-ai/dsh-home-paths",
    bashEnv: "@deepseek-ai/dsh-shell-env",
    toolBash: "@deepseek-ai/dsh-tool-bash",
    workspaceContext: "@deepseek-ai/dsh-agent-instructions",
    llmDeepseek: "@deepseek-ai/dsh-llm-deepseek",
    persistence: "@deepseek-ai/dsh-session-persistence-jsonl",
    checkpoints: "@deepseek-ai/dsh-session-checkpoint-policy",
    sandbox: "@deepseek-ai/dsh-sandbox-local",
    sandboxPolicy: "@deepseek-ai/dsh-sandbox-policy",
    subprocess: "@deepseek-ai/dsh-subprocess-local",
    bash: "@deepseek-ai/dsh-bash-sandbox",
    approval: "@deepseek-ai/dsh-user-approval",
    fs: "@deepseek-ai/dsh-fs-sandbox",
    fsObservationPolicy: "@deepseek-ai/dsh-fs-observation-policy",
    toolFs: "@deepseek-ai/dsh-tool-fs",
    toolTodo: "@deepseek-ai/dsh-tool-todo",
    tokenMeter: "@deepseek-ai/dsh-token-meter",
    compaction: "@deepseek-ai/dsh-compaction-basic",
} as const;

/** Optional host modules: mounted when the installation provides them. */
export const OPTIONAL_PLUGIN_SPECIFIERS = {
    sessionStoreModule: "@deepseek-ai/dsh-session-store",
    invariants: "@deepseek-ai/dsh-invariants",
    sessionInvariant: "@deepseek-ai/dsh-session/invariant",
    agentInvariant: "@deepseek-ai/dsh-agent/invariant",
    scopeInvariant: "@deepseek-ai/dsh-scope/invariant",
    agentLoopInvariant: "@deepseek-ai/dsh-agent-loop/invariant",
    credentials: "@deepseek-ai/dsh-credentials-local",
    credentialsSeam: "@deepseek-ai/dsh-credentials",
    mcpClient: "@deepseek-ai/dsh-mcp-client",
    attachmentLocal: "@deepseek-ai/dsh-attachment-local",
} as const;

export type PluginKey = keyof typeof PLUGIN_SPECIFIERS;

/**
 * Load every module the composition needs from the host, in parallel.
 */
export async function loadKit(host: HarnessHost): Promise<HarnessKit> {
    const keys = Object.keys(PLUGIN_SPECIFIERS) as PluginKey[];
    const optionalKeys = Object.keys(OPTIONAL_PLUGIN_SPECIFIERS) as (keyof typeof OPTIONAL_PLUGIN_SPECIFIERS)[];
    const [cordis, ...pluginModules] = await Promise.all([
        loadHostModule(host, "@deepseek-ai/cordis"),
        ...keys.map((key) => loadHostModule(host, PLUGIN_SPECIFIERS[key])),
        ...optionalKeys.map((key) =>
            loadHostModule(host, OPTIONAL_PLUGIN_SPECIFIERS[key]).catch((error: unknown) => {
                logDebug(`optional module ${OPTIONAL_PLUGIN_SPECIFIERS[key]} unavailable: ${String(error)}`);
                return undefined;
            }),
        ),
    ]);
    const plugins: Record<string, ModuleNamespace> = {};
    [...keys, ...optionalKeys].forEach((key, index) => {
        const module = pluginModules[index];
        if (module !== undefined) plugins[key] = module;
    });
    return {
        host,
        cordis: cordis as unknown as HarnessKit["cordis"],
        llm: plugins["llmRuntime"] as unknown as HarnessKit["llm"],
        session: plugins["sessionStore"] as unknown as HarnessKit["session"],
        ...(plugins["sessionStoreModule"] !== undefined
            ? { sessionStore: plugins["sessionStoreModule"] as unknown as NonNullable<HarnessKit["sessionStore"]> }
            : {}),
        sessionTitle: plugins["sessionTitle"] as unknown as HarnessKit["sessionTitle"],
        sandboxPolicy: plugins["sandboxPolicy"] as unknown as HarnessKit["sandboxPolicy"],
        plugins,
    };
}

/** `.default` when present (class/service plugins), else the namespace. */
export function pluginOf(module: ModuleNamespace): unknown {
    return module["default"] ?? module;
}
