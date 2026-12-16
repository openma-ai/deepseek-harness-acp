/**
 * Self-contained harness helpers for bundle/library mounting.
 *
 * When the bridge is mounted by the dsh profile loader (a `cordis.patch.yml`
 * row naming `@openma/deepseek-harness-acp/bridge`), plugin config is plain
 * YAML — no way to inject functions. This module builds the {@link
 * BridgeHarness} from ordinary imports instead; the packages are declared as
 * regular dependencies, so the profile's pnpm install provides them. All of
 * them are pure helpers (no service identity), so a copy that differs from
 * the composition's own tree is functionally equivalent.
 *
 * The standalone CLI never loads this module: it injects host-tree functions
 * through `config.harness` (see src/harness.ts).
 */

import { createUserMessage, errorChain } from "@deepseek-ai/dsh-llm";
import { SessionId } from "@deepseek-ai/dsh-session";
import * as sessionModule from "@deepseek-ai/dsh-session";
import { foldSessionTitle } from "@deepseek-ai/dsh-session-title";
import { SANDBOX_MODES, setSandboxMode } from "@deepseek-ai/dsh-sandbox-policy";
import * as agentModule from "@deepseek-ai/dsh-agent";
import * as mcpClient from "@deepseek-ai/dsh-mcp-client";

import type { BridgeHarness } from "./index.ts";

interface SessionPluginRecords {
    appendPluginRecord?: BridgeHarness["appendPluginRecord"];
    pluginRecordOf?: BridgeHarness["pluginRecordOf"];
}

// Plugin records moved from `@deepseek-ai/dsh-session` to
// `@deepseek-ai/dsh-session-store` in dsh 0.3.0-rc.2. `appendPluginRecord` checks
// private-field brand identity on the live `Session` instance, so it must come
// from the same ESM module graph that instantiated the store (not `createRequire`).
const SESSION_STORE_SPECIFIER: string = "@deepseek-ai/dsh-session-store";
const sessionStoreModule = await (import(SESSION_STORE_SPECIFIER) as Promise<SessionPluginRecords>).catch(
    () => undefined,
);

export function selfHarness(): BridgeHarness {
    // rc builds shipped `installModelSelection` under a mangled name for a
    // while; accept either so bundle mounts work across host versions.
    const agents = agentModule as unknown as {
        installModelSelection?: BridgeHarness["installModelSelection"];
        ln?: BridgeHarness["installModelSelection"];
    };
    const installModelSelection = agents.installModelSelection ?? agents.ln;
    // Check both `@deepseek-ai/dsh-session` (pre-0.3.0-rc.2) and
    // `@deepseek-ai/dsh-session-store` (0.3.0-rc.2+) so hosts before and after
    // the split persist additionalDirectories cleanly, while hosts without
    // plugin records keep them live-only.
    const sessionRecords = sessionModule as unknown as SessionPluginRecords;
    const appendPluginRecord = sessionRecords.appendPluginRecord ?? sessionStoreModule?.appendPluginRecord;
    const pluginRecordOf = sessionRecords.pluginRecordOf ?? sessionStoreModule?.pluginRecordOf;
    return {
        createUserMessage,
        errorChain,
        sessionId: SessionId,
        foldSessionTitle,
        setSandboxMode,
        sandboxModes: SANDBOX_MODES,
        ...(installModelSelection !== undefined ? { installModelSelection } : {}),
        mcpClient: mcpClient as unknown as NonNullable<BridgeHarness["mcpClient"]>,
        ...(appendPluginRecord !== undefined ? { appendPluginRecord } : {}),
        ...(pluginRecordOf !== undefined ? { pluginRecordOf } : {}),
    };
}
