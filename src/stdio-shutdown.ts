/**
 * Process lifetime binding for stdio ACP transports (issue #89).
 *
 * When `@openma/deepseek-harness-acp` runs inside `dsh --profile acp`, the
 * bundle disables upstream `acp` / `acp-app-startup` so this package owns
 * stdout. That also disables upstream's stdin-EOF shutdown hook, so the
 * stdio adapter must request launcher shutdown itself when the client
 * disconnects (EOF / broken pipe on stdin).
 *
 * Kept strictly out of `plugin.ts` / `server.ts` so embedded hosts (which
 * manage multiple or non-stdio connections) never inherit process-exit hooks.
 */

import type { Context } from "@deepseek-ai/cordis";

const CORDIS_ROOT = Symbol.for("cordis.root");
const DEFAULT_SHUTDOWN_GRACE_MS = 5_000;

export interface StdioInput {
    readonly readableEnded?: boolean;
    readonly destroyed?: boolean;
    once(event: "end" | "close", listener: () => void): unknown;
    off(event: "end" | "close", listener: () => void): unknown;
}

export interface StdioShutdownOptions {
    label: string;
    stdin?: StdioInput;
    exit?: (code: number) => void;
    graceMs?: number;
}

type AppExit = (code: number) => void;

interface AppReady {
    onReady(callback: () => void): () => void;
}

interface DisposableRoot {
    fiber?: { dispose(): Promise<void> };
}

function resolveRootContext(ctx: Context): DisposableRoot | undefined {
    const raw = ctx as unknown as Record<PropertyKey, unknown>;
    const candidate = (raw[CORDIS_ROOT] ?? raw["root"]) as DisposableRoot | undefined;
    if (candidate !== undefined && typeof candidate.fiber?.dispose === "function") {
        return candidate;
    }
    return undefined;
}

export function bindStdioShutdown(ctx: Context, options: StdioShutdownOptions): void {
    // Standalone `dsh-acp` (src/index.ts) owns process stdin/signal shutdown.
    if (ctx.get("dshAcpHostBaseUrl") !== undefined) return;
    // Lightweight unit-test stubs without a Cordis lifecycle context.
    if (typeof ctx.effect !== "function") return;

    const stdin = options.stdin ?? process.stdin;
    const exit = options.exit ?? ((code: number) => process.exit(code));
    const graceMs = options.graceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;

    let active = true;
    let disconnected = false;
    let shuttingDown = false;
    let cancelReady: (() => void) | undefined;
    let fallbackTimer: ReturnType<typeof setTimeout> | undefined;

    const clearFallback = (): void => {
        if (fallbackTimer !== undefined) {
            clearTimeout(fallbackTimer);
            fallbackTimer = undefined;
        }
    };

    const triggerShutdown = (): void => {
        if (!active || shuttingDown) return;
        shuttingDown = true;

        const appExit = ctx.get("appExit") as AppExit | undefined;

        if (typeof appExit === "function") {
            // `dsh`'s `createProcessShutdown` sets `process.exitCode = 0` once
            // `dispose()` resolves cleanly, expecting the event loop to drain.
            // Arm an unref'd safety-net timer so a clean natural exit is never
            // delayed, while any lingering host/pipe handle (e.g. on Windows)
            // cannot keep the process alive past the grace period.
            if (graceMs > 0) {
                fallbackTimer = setTimeout(() => {
                    fallbackTimer = undefined;
                    exit(0);
                }, graceMs);
                fallbackTimer.unref?.();
            }
            appExit(0);
            return;
        }

        // Older dsh launchers without `ctx.appExit`: dispose the root fiber
        // directly and exit once teardown completes (or when the grace timer
        // fires if disposal stalls).
        let exited = false;
        const exitOnce = (): void => {
            if (exited) return;
            exited = true;
            clearFallback();
            exit(0);
        };
        if (graceMs > 0) {
            fallbackTimer = setTimeout(exitOnce, graceMs);
            fallbackTimer.unref?.();
        }
        const root = resolveRootContext(ctx);
        if (root?.fiber !== undefined) {
            void root.fiber
                .dispose()
                .catch(() => undefined)
                .finally(exitOnce);
            return;
        }
        exitOnce();
    };

    const onDisconnect = (): void => {
        if (!active || disconnected) return;
        disconnected = true;
        stdin.off("end", onDisconnect);
        stdin.off("close", onDisconnect);

        const appReady = ctx.get("appReady") as AppReady | undefined;
        if (typeof appReady?.onReady === "function") {
            cancelReady = appReady.onReady(() => {
                cancelReady = undefined;
                triggerShutdown();
            });
            return;
        }
        triggerShutdown();
    };

    ctx.effect(() => () => {
        active = false;
        stdin.off("end", onDisconnect);
        stdin.off("close", onDisconnect);
        cancelReady?.();
        cancelReady = undefined;
        // Keep the unref'd safety-net timer armed once shutdown has started:
        // `appExit(0)` itself disposes this effect while tearing down the tree.
        if (!shuttingDown) {
            clearFallback();
        }
    }, options.label);

    stdin.once("end", onDisconnect);
    stdin.once("close", onDisconnect);
    if (stdin.readableEnded || stdin.destroyed) {
        queueMicrotask(onDisconnect);
    }
}
