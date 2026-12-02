/**
 * Pi OpenViking Extension
 *
 * Integrates pi with an OpenViking context database for persistent,
 * cross-session memory. Syncs conversation turns to OV, recalls
 * relevant memories on each prompt, and commits sessions for long-term
 * memory extraction.
 *
 * Design informed by: OpenClaw (synchronous recall), Claude Code plugin
 * (most mature, production-hardened), Hermes (anti-pattern: stale prefetch).
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { loadConfigFromModuleUrl, type OVConfig } from "./config.js";
import { OVClient } from "./client.js";
import { RecallManager } from "./recall.js";
import { SyncManager } from "./sync.js";
import { buildProfileBlock } from "./shared/profile-inject.mjs";
import { guardVikingUriToolCall } from "./lib/uri-guard-adapter.mjs";
import { registerTools } from "./tools.js";
import { createTakeoverManager } from "./takeover.js";

export default async function (pi: ExtensionAPI) {
  // --- Load config ---
  const config = loadConfigFromModuleUrl(import.meta.url);
  if (!config.enabled) return;

  // Env overrides

  // --- Initialize modules ---
  const client = new OVClient(config);
  const sync = new SyncManager(client, config);
  const recall = new RecallManager(client, config, () => sync.sessionId);
  const debugLog = (message: string) => {
    const file = process.env.OV_DEBUG_LOG;
    if (!file) return;
    try {
      mkdirSync(dirname(file), { recursive: true });
      appendFileSync(file, `${new Date().toISOString()} ${message}\n`);
    } catch {
      // Best effort; logging must never affect pi.
    }
  };
  const takeover = createTakeoverManager({ pi, client, sync, config, log: debugLog });

  // Session state
  let connected = false;
  let bypassed = false;
  let profileBlock = "";
  let archiveOverview = "";
  let toolsRegistered = false;
  let compacted = false;
  let started = false;
  let startPromise: Promise<void> | null = null;

  // LOCAL PATCH (hugua, 2026-10-08): OV sync must never block a pi turn.
  // Root cause it guards: when the OV commit queue jams (session_commit requeue
  // storm, see PI-DEV.md), every message POST stalls the full 10s client timeout.
  // turn_end used to await syncBranch -> N x 10s with the spinner spinning and no
  // model request ever dispatched (pi looked hung for 13+ minutes). Sync now runs
  // in the background, guarded against re-entry, with a failure cooldown breaker.
  let syncInFlight = false;
  let syncCooldownUntil = 0;
  let syncFailStreak = 0;
  const SYNC_COOLDOWN_BASE_MS = 120_000;
  const SYNC_COOLDOWN_MAX_MS = 15 * 60_000;

  const runSyncInBackground = (branch: any[], ctx: any, label: string): void => {
    if (syncInFlight) return;
    if (Date.now() < syncCooldownUntil) return;
    syncInFlight = true;
    void (async () => {
      try {
        const result = await sync.syncBranch(branch);
        debugLog(`${label}: synced ${result.added} entries, ~${result.tokens} tokens`);
        await takeover.onTurnSynced(result.tokens);
        if (result.added > 0 && !result.allDelivered) {
          throw new Error("payloads enqueued, not delivered");
        }
        syncFailStreak = 0;
        syncCooldownUntil = 0;
        updateStatus(ctx, connected, result.added, sync.sessionId, config, takeover.state);
      } catch (err) {
        syncFailStreak += 1;
        syncCooldownUntil =
          Date.now() + Math.min(SYNC_COOLDOWN_MAX_MS, SYNC_COOLDOWN_BASE_MS * 2 ** (syncFailStreak - 1));
        debugLog(
          `${label}: sync failed (${String(err)}); pausing sync ${Math.round((syncCooldownUntil - Date.now()) / 1000)}s`,
        );
      } finally {
        syncInFlight = false;
      }
    })();
  };

  // ================================================================
  // Event Handlers
  // ================================================================

  const start = async (ctx: any): Promise<void> => {
    if (started) return;
    if (startPromise) return startPromise;

    startPromise = (async () => {
      // Bypass check
      const cwd = process.cwd();
      for (const pattern of config.bypassPatterns) {
        if (matchBypass(cwd, pattern)) {
          bypassed = true;
          started = true;
          return;
        }
      }

      // LOCAL PATCH (hugua, 2026-08-24): capture session-bound data BEFORE any
      // network await. pi >=0.84.2 asserts ctx freshness on every access, and
      // if another /reload or session replacement lands while we're awaiting
      // the OV server (health/ensureSession/profile can take seconds), the
      // later ctx.sessionManager/ctx.ui access throws "stale ctx" (error seen
      // on irail at index.ts:99). Plain values captured here survive
      // replacement safely; if ctx is ALREADY stale, a newer runner's
      // session_start will redo this work — bail out.
      let piSessionId: string;
      let initialBranch: any[] = [];
      try {
        piSessionId = ctx.sessionManager.getSessionId();
        initialBranch = typeof ctx.sessionManager.getBranch === "function"
          ? ctx.sessionManager.getBranch()
          : [];
      } catch {
        return;
      }

      // Health check
      connected = await client.health();
      if (!connected) {
        if (config.logLevel === "info") {
          safeNotify(ctx, "OpenViking: server not reachable", "warning");
        }
        return;
      }

      // Ensure OV session
      const ok = await sync.ensureSession(piSessionId);
      if (!ok) {
        if (config.logLevel !== "silent") {
          safeNotify(ctx, "OpenViking: failed to create session", "error");
        }
        return;
      }
      // LOCAL PATCH (hugua, 2026-10-08): never await the replay loop. It posts up to
      // OPENVIKING_PENDING_REPLAY_LIMIT (50) items at a 10s timeout each, so a jammed
      // OV server blocked session start for minutes before the first prompt ran.
      void sync.replayPending().catch((err) => debugLog(`replayPending: ${String(err)}`));

      // Profile injection
      profileBlock = await buildSessionProfileBlock(client, config);

      const branch = initialBranch;
      if (config.takeoverEnabled) {
        takeover.restore(branch);
        sync.restoreWatermark(takeover.state.syncedEntryCount);
      } else if (sync.sessionId) {
        // Resume rehydration — fetch archive overview if session was previously committed.
        archiveOverview = await fetchArchiveOverview(client, sync.sessionId, config);
      }

      // Register tools (also needed for pi -c continuations).
      if (!toolsRegistered) {
        registerTools(pi, client, sync);
        toolsRegistered = true;
      }
      updateStatus(ctx, connected, 0, sync.sessionId, config, takeover.state);

      started = true;
      if (config.logLevel === "info") {
        safeNotify(ctx, `OpenViking connected (${piSessionId.slice(0, 8)}...)`, "info");
      }
    })().finally(() => {
      startPromise = null;
    });

    return startPromise;
  };

  // --- session_start ---
  pi.on("session_start", async (event, ctx) => {
    await start(ctx);
  });

  // --- before_agent_start ---
  pi.on("before_agent_start", async (event, ctx) => {
    // session_start doesn't fire for pi -c continuations.
    await start(ctx);

    if (!connected || bypassed) return;

    // Queue recall for the context hook. Pi renders the user message before
    // that hook, so recall latency does not delay the message appearing.
    recall.queueSearch(event.prompt);

    // Compose system prompt additions
    const parts: string[] = [];
    if (profileBlock) parts.push(profileBlock);
    if (!config.takeoverEnabled && archiveOverview && (compacted || archiveOverview.trim())) {
      parts.push(archiveOverview);
    }
    parts.push("OpenViking tools: viking_search, viking_read, viking_browse, viking_remember, viking_forget, viking_add_resource, viking_archive_expand.");

    const additions = parts.join("\n\n");
    if (!additions) return;

    return {
      systemPrompt: event.systemPrompt + "\n\n" + additions,
    };
  });

  // --- context ---
  pi.on("context", async (event, _ctx) => {
    if (!connected || bypassed) return;

    // Keep recall synchronous with the provider request so the current prompt
    // still receives current-query memory, without blocking user-message UI.
    await recall.searchPending();

    const afterTakeover = config.takeoverEnabled
      ? takeover.transformContext(event.messages as any)
      : event.messages;
    const messages = recall.injectRecall(afterTakeover);
    return { messages };
  });

  // --- tool_call ---
  pi.on("tool_call", async (event, _ctx) => {
    const decision = guardVikingUriToolCall(event);
    if (!decision) return;
    return decision;
  });

  // --- turn_end ---
  pi.on("turn_end", async (_event, ctx) => {
    if (!connected || bypassed || !config.syncTurns) return;

    // LOCAL PATCH (hugua, 2026-10-08): capture the branch synchronously, sync off the
    // turn path. An awaited sync here is what froze pi whenever OV stalled.
    const branch = ctx.sessionManager.getBranch();
    runSyncInBackground(branch, ctx, "turn_end");
  });

  // --- session_before_compact ---
  pi.on("session_before_compact", async (event, _ctx) => {
    if (!connected || bypassed) return;

    if (config.takeoverEnabled) {
      const prep = (event as any)?.preparation ?? {};
      return await takeover.handleBeforeCompact({
        firstKeptEntryId: prep.firstKeptEntryId,
        tokensBefore: prep.tokensBefore ?? 0,
      });
    }

    const archiveId = await sync.commit();
    compacted = true;

    // Cache archive overview for rehydration after compaction
    if (archiveId && sync.sessionId) {
      archiveOverview = await fetchArchiveOverview(
        client, sync.sessionId, config,
      );
    }
    // Return nothing → pi proceeds with default compaction
  });

  // --- session_shutdown ---
  pi.on("session_shutdown", async (_event, ctx) => {
    if (!connected || bypassed) return;

    await sync.shutdown();
    if (config.takeoverEnabled) {
      await takeover.shutdown();
    } else {
      await sync.commit();
    }
  });

  // --- agent_end ---
  pi.on("agent_end", async (_event, _ctx) => {
    recall.invalidate();
    unrefOvSockets();
  });

  // ================================================================
  // LOCAL PATCH ⑥: -p/--no-session 退出挂死修复(2026-12-02)
  // ================================================================
  // OV 客户端(mypyc 编译,不可改)对 endpoint 保持 keep-alive ref'd socket;
  // headless(-p)回合结束后该句柄阻止进程退出(句柄转储实证: Socket <endpoint> ref=true,
  // Windows pi -p 退出挂起 ~50% 复现)。agent_end 时回合内 OV 调用已全部完成,
  // 此时对指向 OV endpoint 的空闲 socket unref:交互模式进程常驻不受影响,
  // headless 模式得以正常退出。 OV endpoint 变更/多实例时按 config.endpoint 动态匹配。
  const ovEndpointHost = (() => {
    try {
      const u = new URL(config.endpoint);
      // IPv6 字面量 host 带[] (形如 [::1]:1933),与 remoteAddress(无[])对齐时剥掉
      return { host: u.host, hostname: u.hostname.replace(/^\[|\]$/g, "") };
    } catch {
      return { host: "", hostname: "" };
    }
  })();
  function unrefOvSockets(): void {
    if (!ovEndpointHost.host) return;
    const handles = (process as unknown as { _getActiveHandles?: () => unknown[] })._getActiveHandles?.() ?? [];
    for (const handle of handles) {
      const s = handle as { constructor?: { name?: string }; remoteAddress?: string; unref?: () => void };
      if (s?.constructor?.name !== "Socket" || !s.remoteAddress) continue;
      const peer = s.remoteAddress.replace(/^::ffff:/, "");
      if (ovEndpointHost.hostname && peer === ovEndpointHost.hostname) {
        try { s.unref(); } catch { /* 已销毁的 socket 上 unref 可能抛错,忽略 */ }
      }
    }
  }

  // ================================================================
  // Commands
  // ================================================================

  pi.registerCommand("viking", {
    description: "OpenViking status and manual operations. Use 'commit' to force a sync.",
    handler: async (args, ctx) => {
      if (!connected) {
        safeNotify(ctx, "OpenViking: not connected", "warning");
        return;
      }

      if (args?.trim() === "commit") {
        await sync.shutdown();
        // An explicit user command must not be silently suppressed by the
        // commitMaxPendingTokens guard, so force it through.
        const commitResult = config.takeoverEnabled
          ? null
          : await sync.commit({ force: true });
        const ok = config.takeoverEnabled
          ? await takeover.commitAndAdvance()
          : commitResult !== null;
        if (ok) {
          safeNotify(
            ctx,
            "OpenViking: committed successfully" +
              (commitResult?.trace_id ? ` (trace_id=${commitResult.trace_id})` : ""),
            "info",
          );
        } else {
          safeNotify(ctx, "OpenViking: commit failed", "error");
        }
        return;
      }

      // Status
      const sid = sync.sessionId ?? "none";
      const t = takeover.state;
      const takeoverInfo = config.takeoverEnabled
        ? ` | takeover: ${t.coveredUserTurns}/${t.lastSeenUserTurns} turns archived, ~${t.pendingTokens} tokens pending`
        : "";
      safeNotify(
        ctx,
        `OpenViking: ${connected ? "connected" : "disconnected"} | session: ${sid.slice(0, 12)}...${takeoverInfo}`,
        "info",
      );
    },
  });
}

// ================================================================
// Helper Functions
// ================================================================

/** Notify via ctx, swallowing stale-ctx throws after session replacement/reload. */
function safeNotify(ctx: any, message: string, kind: "info" | "warning" | "error"): void {
  try {
    ctx.ui.notify(message, kind);
  } catch {
    // LOCAL PATCH: ctx invalidated mid-handler by a concurrent reload/replacement;
    // losing a toast is fine — never crash the handler over UI feedback.
  }
}

/** Simple bypass pattern matching (prefix and glob). */
function matchBypass(cwd: string, pattern: string): boolean {
  if (pattern.startsWith("*")) {
    return cwd.endsWith(pattern.slice(1));
  }
  if (pattern.endsWith("*")) {
    return cwd.startsWith(pattern.slice(0, -1));
  }
  return cwd === pattern || cwd.startsWith(pattern + "/");
}

/** Build the <openviking-context> profile block. */
async function buildSessionProfileBlock(
  client: OVClient, config: OVConfig,
): Promise<string> {
  try {
    const profile = await buildProfileBlock(
      (path: string, init?: any, options?: any) => client.fetchJSON(path, init, 10000),
      config.profileTokenBudget,
      config.peerId,
    );
    if (!profile?.block) return "";
    return [
      '<openviking-context source="session-start">',
      profile.block,
      "</openviking-context>",
    ].join("\n");
  } catch {
    return "";
  }
}

/** Fetch archive overview for rehydration using the session context API. */
async function fetchArchiveOverview(
  client: OVClient, sessionId: string, config: OVConfig,
): Promise<string> {
  try {
    const ctx = await client.getSessionContext(sessionId, config.resumeContextBudget);
    if (!ctx || !ctx.latest_archive_overview) return "";

    return [
      '<openviking-context source="session-archive">',
      "<session-archive>",
      ctx.latest_archive_overview,
      "</session-archive>",
      "</openviking-context>",
    ].join("\n");
  } catch {
    return "";
  }
}

function updateStatus(
  ctx: any,
  connected: boolean,
  added: number,
  sessionId: string | null,
  config: OVConfig,
  takeoverState?: { pendingTokens?: number; coveredUserTurns?: number },
): void {
  // LOCAL PATCH: ctx.ui getter itself asserts freshness (stale throws before
  // reaching the inner try), so guard the property access too.
  let setter: any;
  try {
    setter = ctx?.ui?.setStatus;
  } catch {
    return;
  }
  if (typeof setter !== "function") return;
  const threshold = config.takeoverEnabled
    ? config.takeoverTokenThreshold
    : config.commitTokenThreshold;
  const pending = config.takeoverEnabled && takeoverState
    ? ` · ctx ${takeoverState.coveredUserTurns ?? 0} · ~${takeoverState.pendingTokens ?? 0}/${threshold}`
    : ` · ✎ ${threshold}`;
  const status = `${connected ? "OV ✓" : "OV ✗"} · ↩${added}${pending} · ${sessionId ? sessionId.slice(0, 12) : "none"}`;
  try {
    setter(status);
  } catch {
    // Best effort; pi API shape may vary across fast-moving versions.
  }
}
