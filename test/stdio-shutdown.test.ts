import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";

import { bindStdioShutdown, type StdioInput } from "../src/stdio-shutdown.ts";

class FakeStdin extends EventEmitter implements StdioInput {
    readableEnded = false;
    destroyed = false;
}

function createAppReady() {
    let ready = false;
    const listeners = new Set<() => void>();
    return {
        service: {
            onReady(listener: () => void) {
                if (ready) {
                    listener();
                    return () => {};
                }
                listeners.add(listener);
                return () => {
                    listeners.delete(listener);
                };
            },
        },
        commit() {
            if (ready) return;
            ready = true;
            for (const listener of [...listeners]) listener();
            listeners.clear();
        },
    };
}

function createFakeContext(options: {
    services?: Record<string, unknown>;
    root?: unknown;
    rootProperty?: "symbol" | "legacy";
} = {}) {
    const cleanups: Array<() => void> = [];
    const services = options.services ?? {};
    const ctx: Record<PropertyKey, unknown> = {
        get(name: string) {
            return services[name];
        },
        effect(factory: () => () => void) {
            cleanups.push(factory());
        },
    };
    if (options.root !== undefined) {
        if (options.rootProperty === "legacy") {
            ctx["root"] = options.root;
        } else {
            ctx[Symbol.for("cordis.root")] = options.root;
        }
    }
    return {
        ctx: ctx as never,
        disposeAll() {
            for (const fn of cleanups.splice(0)) fn();
        },
    };
}

afterEach(() => {
    vi.useRealTimers();
});

describe("bindStdioShutdown (issue #89)", () => {
    it("requests launcher appExit(0) once stdin ends after appReady", () => {
        const stdin = new FakeStdin();
        const appReady = createAppReady();
        appReady.commit();
        const appExit = vi.fn();
        const exit = vi.fn();
        const { ctx } = createFakeContext({
            services: { appReady: appReady.service, appExit },
        });

        bindStdioShutdown(ctx, { label: "acp-stdio.stdin", stdin, exit, graceMs: 0 });
        stdin.emit("end");
        stdin.emit("close");

        expect(appExit).toHaveBeenCalledTimes(1);
        expect(appExit).toHaveBeenCalledWith(0);
        expect(exit).not.toHaveBeenCalled();
    });

    it("waits for appReady when stdin closes during startup and cancels if startup fails", () => {
        const stdin = new FakeStdin();
        const appReady = createAppReady();
        const appExit = vi.fn();
        const exit = vi.fn();
        const { ctx, disposeAll } = createFakeContext({
            services: { appReady: appReady.service, appExit },
        });

        bindStdioShutdown(ctx, { label: "acp-stdio.stdin", stdin, exit, graceMs: 0 });
        stdin.emit("end");
        expect(appExit).not.toHaveBeenCalled();

        // Simulate startup failure disposing the tree before appReady commits.
        disposeAll();
        appReady.commit();
        expect(appExit).not.toHaveBeenCalled();
        expect(exit).not.toHaveBeenCalled();
    });

    it("fires appExit(0) once appReady commits after an early stdin EOF", () => {
        const stdin = new FakeStdin();
        const appReady = createAppReady();
        const appExit = vi.fn();
        const exit = vi.fn();
        const { ctx } = createFakeContext({
            services: { appReady: appReady.service, appExit },
        });

        bindStdioShutdown(ctx, { label: "acp-stdio.stdin", stdin, exit, graceMs: 0 });
        stdin.emit("end");
        expect(appExit).not.toHaveBeenCalled();

        appReady.commit();
        expect(appExit).toHaveBeenCalledTimes(1);
        expect(appExit).toHaveBeenCalledWith(0);
    });

    it("keeps the fallback exit timer alive across appExit effect disposal if a handle lingers", () => {
        vi.useFakeTimers();
        const stdin = new FakeStdin();
        const appReady = createAppReady();
        appReady.commit();
        const exit = vi.fn();
        let disposeTree!: () => void;
        const appExit = vi.fn(() => {
            // `dsh`'s shutdown disposes the Cordis tree (including acp-stdio's effect)
            // before relying on the event loop to drain naturally.
            disposeTree();
        });
        const fake = createFakeContext({
            services: { appReady: appReady.service, appExit },
        });
        disposeTree = fake.disposeAll;

        bindStdioShutdown(fake.ctx, { label: "acp-stdio.stdin", stdin, exit, graceMs: 500 });
        stdin.emit("close");

        expect(appExit).toHaveBeenCalledWith(0);
        expect(exit).not.toHaveBeenCalled();

        vi.advanceTimersByTime(499);
        expect(exit).not.toHaveBeenCalled();

        vi.advanceTimersByTime(1);
        expect(exit).toHaveBeenCalledTimes(1);
        expect(exit).toHaveBeenCalledWith(0);
    });

    it("handles abrupt close without end and already-ended stdin at bind time", async () => {
        const stdin = new FakeStdin();
        stdin.destroyed = true;
        const appExit = vi.fn();
        const { ctx } = createFakeContext({ services: { appExit } });

        bindStdioShutdown(ctx, { label: "acp-stdio.stdin", stdin, exit: vi.fn(), graceMs: 0 });
        expect(appExit).not.toHaveBeenCalled();

        await Promise.resolve();
        expect(appExit).toHaveBeenCalledTimes(1);
        expect(appExit).toHaveBeenCalledWith(0);
    });

    it("falls back to disposing Cordis root (4.2 Symbol.for and 4.1 .root) when appExit is absent", async () => {
        for (const rootProperty of ["symbol", "legacy"] as const) {
            const stdin = new FakeStdin();
            const dispose = vi.fn(async () => {});
            const exit = vi.fn();
            const { ctx } = createFakeContext({
                root: { fiber: { dispose } },
                rootProperty,
            });

            bindStdioShutdown(ctx, { label: "acp-stdio.stdin", stdin, exit, graceMs: 500 });
            stdin.emit("end");

            await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
            expect(dispose).toHaveBeenCalledTimes(1);
        }
    });

    it("forces exit after graceMs if legacy root disposal stalls", () => {
        vi.useFakeTimers();
        const stdin = new FakeStdin();
        const dispose = vi.fn(() => new Promise<void>(() => {}));
        const exit = vi.fn();
        const { ctx } = createFakeContext({
            root: { fiber: { dispose } },
            rootProperty: "symbol",
        });

        bindStdioShutdown(ctx, { label: "acp-stdio.stdin", stdin, exit, graceMs: 250 });
        stdin.emit("end");

        expect(dispose).toHaveBeenCalledTimes(1);
        expect(exit).not.toHaveBeenCalled();
        vi.advanceTimersByTime(250);
        expect(exit).toHaveBeenCalledTimes(1);
        expect(exit).toHaveBeenCalledWith(0);
    });

    it("is a no-op in standalone dsh-acp mode (dshAcpHostBaseUrl present)", () => {
        const stdin = new FakeStdin();
        const appExit = vi.fn();
        const exit = vi.fn();
        const { ctx } = createFakeContext({
            services: { dshAcpHostBaseUrl: "file:///opt/dsh/", appExit },
        });

        bindStdioShutdown(ctx, { label: "acp-stdio.stdin", stdin, exit, graceMs: 100 });
        expect(stdin.listenerCount("end")).toBe(0);
        expect(stdin.listenerCount("close")).toBe(0);
        stdin.emit("end");
        expect(appExit).not.toHaveBeenCalled();
        expect(exit).not.toHaveBeenCalled();
    });

    it("detaches stdin listeners cleanly when disposed before disconnect", () => {
        const stdin = new FakeStdin();
        const appExit = vi.fn();
        const exit = vi.fn();
        const { ctx, disposeAll } = createFakeContext({ services: { appExit } });

        bindStdioShutdown(ctx, { label: "acp-stdio.stdin", stdin, exit, graceMs: 100 });
        expect(stdin.listenerCount("end")).toBe(1);
        expect(stdin.listenerCount("close")).toBe(1);

        disposeAll();
        expect(stdin.listenerCount("end")).toBe(0);
        expect(stdin.listenerCount("close")).toBe(0);

        stdin.emit("end");
        stdin.emit("close");
        expect(appExit).not.toHaveBeenCalled();
        expect(exit).not.toHaveBeenCalled();
    });
});
