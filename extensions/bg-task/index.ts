/**
 * bg-task — 带事件通道的后台任务(codemode 沙箱 guest)
 *
 * 设计: extensions/bg-task/DESIGN.md(2026-09-30 定案;2026-12-03 对比 pi-background-tasks 后补齐
 * 生命周期收尾/终态可见性/出沙箱上下文安全,见 DESIGN §3.3/§3.6-§3.10)
 * 核心语义:
 *   - bg_task_start 在 CodemodeSandbox(timeoutMs:Infinity)中长驻执行 js 任务脚本,
 *     脚本经沙箱工具 emit/alert/sleep/sh/status/recv 与通道交互
 *   - bg_task_join 事件驱动阻塞等待(告警/终态/输入入队/超时),静默期零 provider request
 *   - agent_before_settle 守卫:名下有存活任务时阻止无工具调用的收尾(≤3 次 veto)
 *   - 任务注册表 Symbol.for("bg-task:registry") 按会话隔离所有权(同进程共享)
 *   - 任务生命周期 = 扩展 activation 生命周期:session_shutdown(reload/new/…)即取消全部任务
 */

import type { ExtensionAPI, ExtensionContext, MessageRenderer, Theme } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Box, Text, type Component } from "@earendil-works/pi-tui";
import { serializeBounded, truncateUtf8End, utf8ByteLength } from "./bounded-text.js";
import { persistTaskRecord, runTaskSandbox, taskRecordPath } from "./sandbox-host.js";
import type { FailureSummary, LastShResult } from "./sandbox-host.js";

// ---------------------------------------------------------------------------
// 类型与常量
// ---------------------------------------------------------------------------

type Sev = "info" | "warn" | "critical";
const SEV_ORDER: Record<Sev, number> = { info: 0, warn: 1, critical: 2 };

interface AlertItem {
    taskId: string;
    taskName?: string;
    code: string;
    sev: Sev;
    msg: string;
    paths?: string[];
    ts: number;
    repeat: number;
}

interface EmitItem {
    ts: number;
    data: unknown;
}

type TaskStatus = "running" | "done" | "error" | "cancelled";

interface TaskRecord {
    id: string;
    name?: string;
    sessionId: string;
    cwd: string;
    status: TaskStatus;
    startedAt: number;
    completedAt?: number;
    emit: EmitItem[];
    emitDropped: number;
    pendingAlerts: AlertItem[];
    deliveredAlerts: number;
    /** 注入连续失败放弃后累计的未送达告警数(诊断用;告警本身仍留 pendingAlerts 可被 join 排水) */
    deliveryFailed: number;
    fold: Map<string, { item: AlertItem; firstTs: number }>;
    inbox: unknown[];
    abort: AbortController;
    cancelRequested?: boolean;
    /** 非 undefined = 取消由 session_shutdown 触发,errorText 标注 `session_shutdown:<reason>` */
    shutdownReason?: string;
    store: Record<string, unknown>;
    script?: string;
    resultText?: string;
    errorText?: string;
    failure?: FailureSummary;
    lastSh?: LastShResult;
    /** runTaskSandbox 运行期间非空;session_shutdown 有界等待超时后据此强制销毁 */
    sandbox?: { close?(): void | Promise<void> };
    /** 终态是否已经送达 agent(join 返回 / 终态通知 / 显式 status 均算送达) */
    terminalNotified?: boolean;
}

const REGISTRY_KEY = Symbol.for("bg-task:registry");
interface Registry {
    sessions: Map<string, Map<string, TaskRecord>>;
}
function getRegistry(): Registry {
    const g = globalThis as Record<symbol, Registry | undefined>;
    if (!g[REGISTRY_KEY]) g[REGISTRY_KEY] = { sessions: new Map() };
    return g[REGISTRY_KEY] as Registry;
}

const EMIT_RING_CAP = 200;
const ALERT_PENDING_CAP = 100;
const FOLD_WINDOW_MS = 60_000;
const INJECT_MIN_INTERVAL_MS = 30_000;
const GUARD_MAX_VETOES = 3;
// session_shutdown 时等 runTaskSandbox 自然 settle 的上限:abort 后 codemode 的 stop() 是
// fire-and-forget、正常毫秒级返回;超时只可能是宿主侧卡住,届时强制 close 沙箱
const SHUTDOWN_SETTLE_MS = 3_000;
const SHUTDOWN_POLL_MS = 25;
// 告警注入失败重试:100ms 间隔、最多 3 次重试(沿用 pi-background-tasks 的终态发布常量)
const DELIVERY_RETRY_MS = 100;
const DELIVERY_MAX_RETRIES = 3;
// bg_task_status 出沙箱字节预算:model 自己 emit 的数据长度不可控,返回体必须按字节有界
const STATUS_EMIT_MAX_BYTES = 16 * 1024;
const STATUS_EMIT_MAX_BYTES_MIN = 1024;
const STATUS_EMIT_MAX_BYTES_MAX = 50 * 1024;
const STATUS_EMIT_ITEM_BYTES = 2 * 1024;
const STATUS_RESULT_BYTES = 1500;
const STATUS_PREVIEW_BYTES = 200;
const STATUS_ALERTS_MAX = 20;
const STATUS_ALERT_MSG_BYTES = 500;
const STATUS_STORE_BYTES = 2 * 1024;
const STATUS_KEY = "bg-task";
const TASK_DESCRIPTION_HINT =
    "任务脚本(js,async function body,支持顶层 await)在 QuickJS 沙箱内长驻运行;" +
    "通道原语为顶层裸函数:emit(data)(信息级采样,不打扰)/await alert({code,sev,msg,paths})(唤醒 agent)/await sleep(ms)/await sh(cmd,{cwd,timeout_ms})(bash 探针,输出只留沙箱)/status()/recv(收 agent 消息)。" +
    "推荐结构:js 只做调度与告警决策,复杂检查写成 bash 脚本由 sh 驱动。" +
    "await sh(cmd) 返回对象 {exit_code, output, truncated}——stdout 取 res.output;把返回对象当字符串用(String()/模板字符串/拼接)会直接抛 TypeError(前奏已挂 Symbol.toPrimitive 守卫);alert 的 code 不可为 0 或空(falsy 判缺参直接抛错)。";

// ---------------------------------------------------------------------------
// 工厂
// ---------------------------------------------------------------------------

export default function bgTaskExtension(pi: ExtensionAPI) {
    const registry = getRegistry();
    let mySessionId: string | undefined;
    let myTasks: Map<string, TaskRecord> | undefined;
    let taskCounter = 0;

    // join 状态(每会话同时最多一个 join —— agent 单线程)
    interface JoinWait {
        watched: Set<string>;
        minSev: Sev;
        resolve: (reason: string) => void;
        startedAt: number;
    }
    let activeJoin: JoinWait | undefined;
    let lastInjectionAt = 0;
    // 最新 ctx(工具执行时更新):告警注入需要判断会话 idle;mid-turn 告警留 pending 等 join 排水
    let currentCtx: ExtensionContext | undefined;
    // 扩展 activation 正在 teardown(session_shutdown 已触发):此后 hooks 闭包里的 pi/ctx 都是
    // stale 的,任何注入/通知一律静默——这是 reload 后旧脚本仍在跑时唯一正确的行为
    let shuttingDown = false;
    // 最近一条告警(footer 状态条用)
    let lastAlert: AlertItem | undefined;
    // 告警注入失败计数(连续)与重试定时器(限流窗口到期 / 失败重试共用,unref 不阻退出)
    let injectFailures = 0;
    let injectRetryTimer: NodeJS.Timeout | undefined;
    let injectRetryAt: number | undefined;
    // 已到终态但尚未送达 agent 的任务:无 join 监控时立即通知(idle)或留到 agent_settled 兜底
    const undeliveredTerminal = new Set<string>();

    // settle 守卫状态
    let guardVetoes = 0;
    let guardArmed = true;
    // 本 turn 内已有输入入队的时刻(joint 注册时消费;turn_start 清除)——
    // 修复 steer 在 join 注册前间隙到达导致唤醒信号丢失的竞态
    let inputPendingSince: number | undefined;
    // 本 turn 内已有本会话名下的顶层后台子代理 settle(subagents:completed/failed)——
    // 与 inputPendingSince 同构:事件可能落在 join 注册前的间隙(此时无 join 可唤),
    // 标志由 join 注册时消费,turn_start 清除
    let subagentSettledPending = false;
    // 本 turn 内已有跨会话 turn 消息投递(pi-sessions:turn_message —— peer 会话消息、
    // 子代理报告、恢复报告共用 TurnMessageDelivery 一条投递路径)——与上两个标志同构:
    // 事件可能落在 join 注册前的间隙,标志由 join 注册时消费,turn_start 清除(§5.6)
    let incomingMessagePending = false;

    function ensureSession(ctx: ExtensionContext): Map<string, TaskRecord> {
        const sid = ctx.sessionManager.getSessionId();
        if (mySessionId === sid && myTasks) return myTasks;
        mySessionId = sid;
        myTasks = registry.sessions.get(sid) ?? new Map();
        registry.sessions.set(sid, myTasks);
        return myTasks;
    }

    function aliveCountOf(sid: string | undefined): number {
        if (!sid) return 0;
        const m = registry.sessions.get(sid);
        if (!m) return 0;
        let n = 0;
        for (const t of m.values()) if (t.status === "running") n++;
        return n;
    }

    // -------------------------------------------------------------------------
    // footer 状态条(事件驱动,无定时器):running 数 / 待处理告警数 / 最近告警 code
    // -------------------------------------------------------------------------

    function updateStatus(ctx?: ExtensionContext): void {
        const c = ctx ?? currentCtx;
        if (!c || shuttingDown) return;
        try {
            if (!c.hasUI) return;
            const tasks = mySessionId ? registry.sessions.get(mySessionId) : undefined;
            let running = 0;
            let pending = 0;
            for (const t of tasks?.values() ?? []) {
                if (t.status === "running") running++;
                pending += t.pendingAlerts.length;
            }
            if (running === 0 && pending === 0) {
                c.ui.setStatus(STATUS_KEY, undefined);
                return;
            }
            const parts = [`${running} running`, `${pending} alert${pending === 1 ? "" : "s"}`];
            if (lastAlert) parts.push(`${lastAlert.sev} ${lastAlert.code}`);
            c.ui.setStatus(STATUS_KEY, `bg-task ${parts.join(" · ")}`);
        } catch {
            // stale ctx(会话已替换):状态条随旧 UI 一起消失,无需处理
        }
    }

    // -------------------------------------------------------------------------
    // 告警管线:折叠 → join 唤醒 / 会话注入(含失败回退与重试)
    // -------------------------------------------------------------------------

    function sevRank(s: string): number {
        return s in SEV_ORDER ? SEV_ORDER[s as Sev] : SEV_ORDER.warn;
    }

    function formatAlertLine(a: AlertItem): string {
        return `[${a.taskName ?? a.taskId}] ${a.sev} ${a.code}: ${a.msg}${a.repeat > 1 ? ` (x${a.repeat})` : ""}${a.paths?.length ? `\n  paths: ${a.paths.join(", ")}` : ""}`;
    }

    function alertMessageText(drained: AlertItem[]): string {
        return `bg-task alert${drained.length > 1 ? ` (x${drained.length})` : ""}:\n${drained.map(formatAlertLine).join("\n")}`;
    }

    function drainAlerts(record: TaskRecord, minSev: Sev): AlertItem[] {
        const keep: AlertItem[] = [];
        const out: AlertItem[] = [];
        for (const a of record.pendingAlerts) {
            if (sevRank(a.sev) >= sevRank(minSev)) out.push(a);
            else keep.push(a);
        }
        record.pendingAlerts = keep;
        record.deliveredAlerts += out.length;
        return out;
    }

    function drainAll(tasks: Map<string, TaskRecord>, minSev: Sev): AlertItem[] {
        return [...tasks.values()].flatMap((t) => drainAlerts(t, minSev));
    }

    /**
     * 发送失败时把已 drain 的告警按原序放回各自记录头部并回退 deliveredAlerts。
     * markFailed = 重试耗尽:累计 deliveryFailed(bg_task_status 可见"有告警没送达"),
     * 告警本身仍留 pendingAlerts,join 仍能把它们排出来。
     */
    function restoreDrained(drained: AlertItem[], markFailed: boolean): void {
        const groups = new Map<string, AlertItem[]>();
        for (const a of drained) {
            const g = groups.get(a.taskId);
            if (g) g.push(a);
            else groups.set(a.taskId, [a]);
        }
        for (const [taskId, group] of groups) {
            const t = myTasks?.get(taskId);
            if (!t) continue;
            t.pendingAlerts.unshift(...group);
            t.deliveredAlerts -= group.length;
            if (markFailed) t.deliveryFailed += group.length;
        }
    }

    function scheduleInjectRetry(delayMs: number): void {
        const at = Date.now() + delayMs;
        // 已有更早(或同刻)的重试就不重复排:回调会把届时所有 pending 一并排水
        if (injectRetryTimer && injectRetryAt !== undefined && injectRetryAt <= at) return;
        if (injectRetryTimer) clearTimeout(injectRetryTimer);
        injectRetryAt = at;
        injectRetryTimer = setTimeout(() => {
            injectRetryTimer = undefined;
            injectRetryAt = undefined;
            tryInjectPending(true);
        }, delayMs);
        injectRetryTimer.unref?.();
    }

    /**
     * 会话 idle 且无 join 时把 pending 告警注入对话;不满足条件则原样留 pending。
     * 限流窗口内(respectRateLimit)不再像以前那样静默返回——那会让 idle 会话里的告警
     * 一直卡到 agent 下次主动 join——而是把注入排到窗口到期。
     */
    function tryInjectPending(respectRateLimit: boolean): void {
        if (shuttingDown || activeJoin || !currentCtx || !mySessionId) return;
        let idle: boolean;
        try {
            idle = currentCtx.isIdle();
        } catch {
            return;
        }
        if (!idle) return;
        const remaining = INJECT_MIN_INTERVAL_MS - (Date.now() - lastInjectionAt);
        if (respectRateLimit && remaining > 0) {
            scheduleInjectRetry(remaining);
            return;
        }
        const tasks = registry.sessions.get(mySessionId);
        if (!tasks) return;
        const drained = drainAll(tasks, "info");
        if (drained.length === 0) return;
        sendAlerts(drained);
        updateStatus();
    }

    function sendAlerts(drained: AlertItem[]): void {
        if (drained.length === 0 || shuttingDown) {
            restoreDrained(drained, false);
            return;
        }
        try {
            // pi.sendMessage 在 1.7.0 返回 void,异步失败由 pi 自己 emitError;这里兜住的是
            // 同步抛出(stale ctx 断言等)。绝不假装已送达:失败即回退计数并安排重试。
            pi.sendMessage(
                { customType: "bg-task-alert", content: alertMessageText(drained), display: true, details: { alerts: drained } },
                { triggerTurn: true, deliverAs: "followUp" },
            );
            injectFailures = 0;
            lastInjectionAt = Date.now();
        } catch (err) {
            injectFailures++;
            const giveUp = injectFailures > DELIVERY_MAX_RETRIES;
            restoreDrained(drained, giveUp);
            if (giveUp) {
                injectFailures = 0;
                console.error(
                    `[bg-task] alert delivery failed ${DELIVERY_MAX_RETRIES + 1}x, ${drained.length} alert(s) kept pending (delivery_failed in bg_task_status): ` +
                        (err instanceof Error ? err.message : String(err)),
                );
            } else {
                scheduleInjectRetry(DELIVERY_RETRY_MS);
            }
        }
    }

    function onTaskAlert(record: TaskRecord, raw: { code: string; sev: string; msg: string; paths?: string[] }): void {
        if (shuttingDown) return; // 旧 activation 的脚本在 reload 后仍可能跑;其告警不再进入对话
        const sev: Sev = raw.sev in SEV_ORDER ? (raw.sev as Sev) : "warn";
        const now = Date.now();
        const existing = record.fold.get(raw.code);
        if (existing && now - existing.firstTs < FOLD_WINDOW_MS) {
            existing.item.repeat++;
            existing.item.ts = now;
            existing.item.msg = raw.msg; // 保留最新结论
            lastAlert = existing.item;
            updateStatus();
            return; // 折叠期内不重复唤醒
        }
        const item: AlertItem = {
            taskId: record.id,
            taskName: record.name,
            code: raw.code,
            sev,
            msg: raw.msg,
            paths: raw.paths,
            ts: now,
            repeat: 1,
        };
        record.fold.set(raw.code, { item, firstTs: now });
        record.pendingAlerts.push(item);
        if (record.pendingAlerts.length > ALERT_PENDING_CAP) record.pendingAlerts.splice(0, record.pendingAlerts.length - ALERT_PENDING_CAP);
        lastAlert = item;

        // 1) join 活跃且监控该任务且严重度达标 → 唤醒 join(由 join 消费)
        if (activeJoin && activeJoin.watched.has(record.id)) {
            updateStatus();
            if (sevRank(sev) >= sevRank(activeJoin.minSev)) {
                const j = activeJoin;
                activeJoin = undefined;
                j.resolve("alert");
            }
            return;
        }
        // 2) 无 join → 仅会话 idle 时注入(mid-turn 告警留 pending,由 agent_settled / 下次 join 排水;
        //    settle 守卫保证 agent 终将在收尾前 join,不会遇漏)
        updateStatus();
        tryInjectPending(true);
    }

    // -----------------------------------------------------------------------
    // 事件:子代理完成唤醒 join
    //
    // 兼容性缺口(2026-10-24 实证,详见 DESIGN.md §5.5):pi-subagents 的完成通知走
    // pi.sendMessage({deliverAs:"steer"}) → sendCustomMessage 流式分支,直接
    // agent.steer() 进 core 级 steeringQueue——不触发扩展 input 事件(input 只在
    // AgentSession._queueUserInput 即会话级 steer/followUp/prompt 路径上发出)。
    // 阻塞在 join 里的会话因此感知不到完成通知,通知会滞留到 join 因自身任务事件
    // 退出才投递(timeout_ms=0 的长 join 下可达数小时)。补救:监听 pi.events 的
    // subagents:completed/failed 唤醒 join。作用域无需归属过滤:pi.events 是每
    // 会话独立总线(ResourceLoader 每实例 createEventBus;子会话由 pi-subagents
    // 新建 loader 时不传 bus),本 runner 收到的事件恰好就是将要投递到本会话的
    // 顶层子代理。已知盲区:嵌套孙级(owned children)完成不 emit 任何事件
    // (isTopLevelAgent 门控),join 无法被动感知,只能靠自身任务事件或
    // get_subagent_result 主动查询。
    // -----------------------------------------------------------------------
    function wakeOnSubagentSettled(): void {
        subagentSettledPending = true;
        if (activeJoin) {
            const j = activeJoin;
            activeJoin = undefined;
            j.resolve("subagent");
        }
    }
    pi.events.on("subagents:completed", wakeOnSubagentSettled);
    pi.events.on("subagents:failed", wakeOnSubagentSettled);

    // -----------------------------------------------------------------------
    // 事件:跨会话消息投递唤醒 join
    //
    // 与 §5.5 同型的兼容性缺口(2026-12-02):pi-sessions 的 incoming message
    // (peer 会话消息/子代理报告/恢复报告)投递走 TurnMessageDelivery →
    // pi.sendMessage({deliverAs:"steer"}) → sendCustomMessage 流式分支 → core
    // steeringQueue,同样不触发扩展 input 事件。会话阻塞在 join 里时消息滞留,
    // timeout_ms=0 的长 join 下 sender(report_back 时同步等待)可被卡数小时。
    // 修复分两半:pi-sessions fork 在 TurnMessageDelivery.flush 成功后 emit
    // pi-sessions:turn_message(生产者侧信号,零轮询);本扩展监听并唤醒 join。
    // pi.events 每会话独立总线,作用域正确性同 §5.5.2。events.emit 无监听者时
    // 为 no-op,任一侧未安装都无害。
    // -----------------------------------------------------------------------
    function wakeOnTurnMessage(): void {
        incomingMessagePending = true;
        if (activeJoin) {
            const j = activeJoin;
            activeJoin = undefined;
            j.resolve("incoming");
        }
    }
    pi.events.on("pi-sessions:turn_message", wakeOnTurnMessage);

    // -------------------------------------------------------------------------
    // 终态通知:无 join 监控时让 agent 知道任务已结束(error 唤醒新轮;done/cancelled 仅展示,
    // 追加进会话下一轮可见;mid-turn 到达的留到 agent_settled 兜底)
    // -------------------------------------------------------------------------

    function terminalPaths(record: TaskRecord): string[] {
        const paths = [taskRecordPath(record.id)];
        for (const a of record.pendingAlerts) for (const p of a.paths ?? []) if (!paths.includes(p)) paths.push(p);
        return paths.slice(0, 8);
    }

    function terminalMessageText(record: TaskRecord): string {
        const label = record.name ? `${record.name} (${record.id})` : record.id;
        const lines = [`bg-task terminal: ${label} ${record.status}`];
        if (record.errorText) lines.push(`error: ${truncateUtf8End(record.errorText, STATUS_PREVIEW_BYTES * 2)}`);
        if (record.resultText) lines.push(`result: ${truncateUtf8End(record.resultText, STATUS_PREVIEW_BYTES * 2)}`);
        lines.push(`paths: ${terminalPaths(record).join(", ")}`);
        lines.push("guidance: terminal state is persisted (first path above) — no need to re-check with bg_task_status; alert material, if any, is in the remaining paths.");
        return lines.join("\n");
    }

    /** 终态摘要(status/join 返回体共用;各字段有界) */
    function terminalSummary(t: TaskRecord): Record<string, unknown> {
        return {
            id: t.id,
            name: t.name,
            status: t.status,
            error: t.errorText ? truncateUtf8End(t.errorText, STATUS_PREVIEW_BYTES * 2) : undefined,
            result: t.resultText ? truncateUtf8End(t.resultText, STATUS_PREVIEW_BYTES) : undefined,
            failure: t.failure,
            persisted: taskRecordPath(t.id),
        };
    }

    function flushTerminalNotifications(): void {
        if (undeliveredTerminal.size === 0 || shuttingDown || !myTasks) return;
        for (const id of [...undeliveredTerminal]) {
            const t = myTasks.get(id);
            if (!t) {
                undeliveredTerminal.delete(id);
                continue;
            }
            if (t.status === "running") continue; // 防御
            // 只有 error 需要唤醒:cancelled 只可能来自 agent 自己的 bg_task_cancel(已知悉),
            // session_shutdown 触发的取消在 shuttingDown 下根本不会走到这里;done 同理仅展示
            const wake = t.status === "error";
            try {
                pi.sendMessage(
                    {
                        customType: "bg-task-terminal",
                        content: terminalMessageText(t),
                        display: true,
                        details: { task_id: t.id, name: t.name, status: t.status, error: t.errorText ? truncateUtf8End(t.errorText, 2000) : undefined, persisted: taskRecordPath(t.id), paths: terminalPaths(t) },
                    },
                    { triggerTurn: wake, deliverAs: "followUp" },
                );
            } catch (err) {
                // 留在集合里,下一个 agent_settled / 终态事件再试
                console.error(`[bg-task] terminal notification for ${t.id} failed: ${err instanceof Error ? err.message : String(err)}`);
                return;
            }
            t.terminalNotified = true;
            undeliveredTerminal.delete(id);
        }
    }

    /** join 返回即视为送达:取出尚未送达的终态(可选只取 watched 的),标记并返回 */
    function takeTerminalReports(watched?: Set<string>): TaskRecord[] {
        const out: TaskRecord[] = [];
        for (const id of [...undeliveredTerminal]) {
            if (watched && !watched.has(id)) continue;
            const t = myTasks?.get(id);
            undeliveredTerminal.delete(id);
            if (!t || t.status === "running") continue;
            t.terminalNotified = true;
            out.push(t);
        }
        return out;
    }

    function onTerminal(record: TaskRecord): void {
        record.completedAt = Date.now();
        persistTaskRecord(record);
        guardArmed = true; // 终态变化后重新武装守卫(0→>0 边界由 start 处理)
        updateStatus();
        if (shuttingDown) {
            // 会话 teardown 中:发不出也不必发,记录已持久化
            record.terminalNotified = true;
            return;
        }
        record.terminalNotified = false;
        undeliveredTerminal.add(record.id);
        if (activeJoin && activeJoin.watched.has(record.id)) {
            // join 返回体会把该终态带出(takeTerminalReports),不必再发通知
            const j = activeJoin;
            activeJoin = undefined;
            j.resolve("terminal");
            return;
        }
        if (!currentCtx) return;
        let idle = false;
        try {
            idle = currentCtx.isIdle();
        } catch {
            return;
        }
        if (!idle) return; // mid-turn:留到 agent_settled 兜底
        flushTerminalNotifications();
        tryInjectPending(true);
    }

    // -------------------------------------------------------------------------
    // 事件:session_shutdown —— 任务生命周期到此为止
    //
    // 任务脚本的 hooks 是捕获本实例 pi/ctx 的闭包,/reload 或会话替换后它们全是 stale 的;
    // 而注册表挂在 Symbol.for 上、同进程同 sessionId 的新实例会原样拿回旧记录——若不收尾,
    // 旧脚本继续跑(sh/sleep 定时器照常存活)、下一次 alert() 在 hook 里抛 stale 断言,僵尸
    // running 记录还会被 settle 守卫和 join 当成存活任务。所以 teardown 时统一取消:
    // abort(与 bg_task_cancel 同路径)→ 有界等待 settle → 超时强制 close 沙箱 → 未自然终态的
    // 记录标 cancelled 并持久化。reason=reload 时保留记录(新实例同 sessionId,bg_task_status
    // 能看到"被 reload 取消"),其余(quit/new/resume/fork)清掉该会话的注册表项。
    // -------------------------------------------------------------------------
    async function waitForSettle(records: TaskRecord[], timeoutMs: number): Promise<void> {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            if (records.every((t) => t.status !== "running")) return;
            await new Promise((r) => setTimeout(r, SHUTDOWN_POLL_MS));
        }
    }

    pi.on("session_shutdown", async (event) => {
        shuttingDown = true;
        if (injectRetryTimer) {
            clearTimeout(injectRetryTimer);
            injectRetryTimer = undefined;
            injectRetryAt = undefined;
        }
        undeliveredTerminal.clear();
        const sid = mySessionId;
        if (!sid) return;
        const tasks = registry.sessions.get(sid);
        if (!tasks) return;
        const running = [...tasks.values()].filter((t) => t.status === "running");
        for (const t of running) {
            t.cancelRequested = true;
            t.shutdownReason = event.reason;
            t.abort.abort();
        }
        if (running.length > 0) {
            await waitForSettle(running, SHUTDOWN_SETTLE_MS);
            for (const t of running) {
                if (t.status !== "running") continue; // 自然 settle(onTerminal 已持久化)
                // 强制销毁:codemode close() 对在飞 execution 走 abort 路径,runTaskSandbox 迟到的
                // settle 看到记录已是终态便不再改写
                void Promise.resolve(t.sandbox?.close?.()).catch(() => undefined);
                const message = `cancelled by session_shutdown:${event.reason} (sandbox force-closed after ${SHUTDOWN_SETTLE_MS}ms without settling)`;
                t.status = "cancelled";
                t.completedAt = Date.now();
                t.errorText = `session_shutdown:${event.reason}`;
                t.terminalNotified = true;
                t.failure = {
                    kind: "cancelled",
                    message,
                    script_head: t.script?.slice(0, 400),
                    last_emits: t.emit.slice(-5).map((e) => {
                        const b = serializeBounded(e.data, 512);
                        return b.truncated ? { ts: e.ts, data: b.text, truncated: true } : { ts: e.ts, data: e.data };
                    }),
                    last_sh: t.lastSh,
                };
                persistTaskRecord(t);
            }
        }
        if (event.reason !== "reload") {
            // 新会话(不同 sessionId)看不到旧记录:清掉注册表项与本实例的引用,避免僵尸记录占内存
            registry.sessions.delete(sid);
            mySessionId = undefined;
            myTasks = undefined;
        }
    });

    // -------------------------------------------------------------------------
    // 沙箱 hooks(通道侧)
    // -------------------------------------------------------------------------

    function makeHooks(record: TaskRecord) {
        return {
            onEmit: (data: unknown) => {
                record.emit.push({ ts: Date.now(), data });
                if (record.emit.length > EMIT_RING_CAP) {
                    record.emit.splice(0, record.emit.length - EMIT_RING_CAP);
                    record.emitDropped++;
                }
            },
            onAlert: (a: { code: string; sev: string; msg: string; paths?: string[] }) => onTaskAlert(record, a),
            pendingAlertCount: () => record.pendingAlerts.length,
            drainInbox: () => record.inbox.splice(0),
            statusSnapshot: () => ({
                task: record.id,
                name: record.name,
                status: record.status,
                alive_ms: Date.now() - record.startedAt,
                alerts_pending: record.pendingAlerts.length,
                alerts_delivered: record.deliveredAlerts,
                emits: record.emit.length,
                inbox_pending: record.inbox.length,
                last_emit: record.emit.length ? record.emit[record.emit.length - 1] : undefined,
            }),
        };
    }

    // -------------------------------------------------------------------------
    // 工具注册
    // -------------------------------------------------------------------------

    const namespace = {
        name: "bg-task",
        description: "后台任务通道:codemode 沙箱长驻监视/巡检脚本,事件驱动回报(alert 打扰,emit 零 token)",
    };

    pi.registerTool({
        name: "bg_task_start",
        label: "BgTask Start",
        namespace,
        description: "启动一个后台任务:js 脚本在 QuickJS 沙箱内长驻执行(无超时),立即返回 task_id。" + TASK_DESCRIPTION_HINT,
        promptSnippet: "Start a long-running monitor/orchestration script in a sandboxed background task (returns task_id immediately)",
        promptGuidelines: [
            "bg_task_start 立即返回 task_id,不等待任何结果;启动后用 bg_task_join 等待事件,不要用 bash sleep 轮询状态",
            "任务脚本只做调度与告警决策(循环节奏、阈值判断、emit/alert);复杂检查写成 bash 脚本由 sh 驱动,探针原始输出只留在沙箱内、永不进对话",
            "alert 的 msg 只放短结论(一句话),大材料先写文件再经 paths 给路径——每条 alert 都会唤醒 agent 消耗一次模型请求;同 code 60s 内自动折叠计数",
            "脚本在 try/finally 里做清理(临时文件、子进程):取消时 sleep/sh 立即中断,脚本应借此退出",
            "任务生命周期 = 扩展 activation 生命周期:会话 /reload 或切换会话即取消全部名下任务(记录保留并标 cancelled,原因 session_shutdown:<reason>);长监视期间勿 reload",
        ],
        parameters: Type.Object({
            script: Type.String({ description: "js 任务脚本(async function body,顶层 await 可用)" }),
            name: Type.Optional(Type.String({ description: "任务简称(告警与状态里显示)" })),
            store: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "注入脚本的初始 store(load() 可读)" })),
        }),
        async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
            currentCtx = ctx;
            const tasks = ensureSession(ctx);
            const id = `bt${Date.now().toString(36)}${(taskCounter++).toString(36)}`;
            const record: TaskRecord = {
                id,
                name: params.name,
                sessionId: ctx.sessionManager.getSessionId(),
                cwd: ctx.cwd,
                status: "running",
                startedAt: Date.now(),
                emit: [],
                emitDropped: 0,
                pendingAlerts: [],
                deliveredAlerts: 0,
                deliveryFailed: 0,
                fold: new Map(),
                inbox: [],
                abort: new AbortController(),
                store: (params.store as Record<string, unknown>) ?? {},
            };
            tasks.set(id, record);
            guardArmed = true;
            updateStatus(ctx);
            // 沙箱失败(如 pi-codemode 不可达)异步落到 record,工具调用本身成功
            void runTaskSandbox(record, params.script, makeHooks(record), {
                onAlert: (rec, a) => onTaskAlert(rec as TaskRecord, a),
                onTerminal: (rec) => {
                    if (rec.status === "running") return; // 防御:只接受终态写入
                    onTerminal(rec as TaskRecord);
                },
            });
            return {
                content: [
                    {
                        type: "text",
                        text:
                            `task ${id} started${params.name ? ` (name: ${params.name})` : ""}.\n` +
                            `Next: call bg_task_join to wait for events (zero provider requests while quiet). ` +
                            `Cancel with bg_task_cancel.`,
                    },
                ],
                details: { task_id: id, name: params.name },
            };
        },
    });

    // --- bg_task_status 的有界读取 -------------------------------------------------
    // emit 是模型自己写的脚本产出,单条 emit(巨型 JSON)可达数 MB;按条数切片会把整段推进
    // 上下文,所以按字节预算序列化:单条超 2KiB 截中间标 truncated,预算用完即停并报 omitted 数。
    interface BoundedEmit {
        ts: number;
        data: unknown;
        truncated?: true;
    }

    function emitWindow(items: EmitItem[], tail: boolean, maxBytes: number): { window: BoundedEmit[]; omitted: number } {
        const itemCap = Math.min(STATUS_EMIT_ITEM_BYTES, maxBytes);
        const ordered = tail ? [...items].reverse() : items; // 从要保留的一端开始装
        const out: BoundedEmit[] = [];
        let used = 0;
        for (const e of ordered) {
            const b = serializeBounded(e.data, itemCap);
            const item: BoundedEmit = b.truncated ? { ts: e.ts, data: b.text, truncated: true } : { ts: e.ts, data: e.data };
            // 预算按返回体的实际格式计(JSON.stringify(body, null, 1) 的缩进/换行开销不小)
            const cost = utf8ByteLength(JSON.stringify(item, null, 1)) + 2;
            if (out.length > 0 && used + cost > maxBytes) break;
            out.push(item);
            used += cost;
        }
        return { window: tail ? out.reverse() : out, omitted: items.length - out.length };
    }

    function boundedAlert(a: AlertItem): Record<string, unknown> {
        return { code: a.code, sev: a.sev, msg: truncateUtf8End(a.msg, STATUS_ALERT_MSG_BYTES), repeat: a.repeat, ts: a.ts, paths: a.paths };
    }

    pi.registerTool({
        name: "bg_task_status",
        label: "BgTask Status",
        namespace,
        description:
            "列出本会话全部后台任务及状态;带 task_id 时返回单任务详情:emit 窗口(按字节预算有界)、未决告警、result/error、失败摘要 failure、落盘路径 persisted。" +
            "tail=true(默认)取最近的 emit,false 取最早的;max_bytes 为 emit 窗口预算(默认 16384,范围 1024-51200)。",
        promptSnippet: "List background tasks, or read one task's bounded emit window / alerts / failure summary",
        promptGuidelines: [
            "任务终态会自动送达(join 返回或 bg-task-terminal 消息),且已持久化到 persisted 路径;不要为复核终态再调 bg_task_status,只在需要 emit 窗口、store 或 failure 摘要排错时才查",
        ],
        parameters: Type.Object({
            task_id: Type.Optional(Type.String({ description: "任务 id;省略则列出全部任务" })),
            tail: Type.Optional(Type.Boolean({ description: "emit 窗口取最近(默认 true)还是最早(false)" })),
            max_bytes: Type.Optional(Type.Integer({ minimum: STATUS_EMIT_MAX_BYTES_MIN, maximum: STATUS_EMIT_MAX_BYTES_MAX, description: "emit 窗口字节预算,默认 16384" })),
        }),
        async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
            const tasks = ensureSession(ctx);
            if (params.task_id) {
                const t = tasks.get(params.task_id);
                if (!t) return { content: [{ type: "text", text: `no such task: ${params.task_id}` }], details: { error: "not found" } };
                const maxBytes = Math.min(Math.max(Math.floor(params.max_bytes ?? 0) || STATUS_EMIT_MAX_BYTES, STATUS_EMIT_MAX_BYTES_MIN), STATUS_EMIT_MAX_BYTES_MAX);
                const tail = params.tail !== false;
                const { window, omitted } = emitWindow(t.emit, tail, maxBytes);
                const store = serializeBounded(t.store, STATUS_STORE_BYTES);
                const body: Record<string, unknown> = {
                    id: t.id,
                    name: t.name,
                    status: t.status,
                    started_at: new Date(t.startedAt).toISOString(),
                    completed_at: t.completedAt ? new Date(t.completedAt).toISOString() : undefined,
                    alive_ms: t.status === "running" ? Date.now() - t.startedAt : undefined,
                    result: t.resultText ? truncateUtf8End(t.resultText, STATUS_RESULT_BYTES) : undefined,
                    error: t.errorText,
                    failure: t.failure,
                    persisted: t.status === "running" ? undefined : taskRecordPath(t.id),
                    alerts_pending_total: t.pendingAlerts.length,
                    alerts_pending: t.pendingAlerts.slice(-STATUS_ALERTS_MAX).map(boundedAlert),
                    alerts_delivered: t.deliveredAlerts,
                    delivery_failed: t.deliveryFailed,
                    emits_total: t.emit.length + t.emitDropped,
                    emits_dropped: t.emitDropped,
                    emits_omitted: omitted,
                    [tail ? "emit_tail" : "emit_head"]: window,
                    inbox_pending: t.inbox.length,
                    store: store.truncated ? store.text : t.store,
                    ...(store.truncated ? { store_truncated: true } : {}),
                };
                if (t.status !== "running") {
                    // 显式查询即视为终态已送达,避免 agent_settled 再补一条重复通知
                    t.terminalNotified = true;
                    undeliveredTerminal.delete(t.id);
                }
                return { content: [{ type: "text", text: JSON.stringify(body, null, 1) }], details: body };
            }
            const list = [...tasks.values()].map((t) => ({
                id: t.id,
                name: t.name,
                status: t.status,
                alive_ms: t.status === "running" ? Date.now() - t.startedAt : undefined,
                alerts_pending: t.pendingAlerts.length,
                result_preview: t.resultText ? truncateUtf8End(t.resultText, STATUS_PREVIEW_BYTES) : t.errorText ? truncateUtf8End(t.errorText, STATUS_PREVIEW_BYTES) : undefined,
            }));
            return {
                content: [{ type: "text", text: list.length ? JSON.stringify(list, null, 1) : "no bg-tasks in this session" }],
                details: { tasks: list },
            };
        },
    });

    pi.registerTool({
        name: "bg_task_send",
        label: "BgTask Send",
        namespace,
        description: "向运行中的任务投递一条消息(入任务收件箱);脚本用 recv() 收取。",
        promptSnippet: "Deliver a JSON message to a running background task (the script reads it via recv())",
        parameters: Type.Object({
            task_id: Type.String(),
            payload: Type.Unknown({ description: "任意 JSON 消息" }),
        }),
        async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
            const tasks = ensureSession(ctx);
            const t = tasks.get(params.task_id);
            if (!t) return { content: [{ type: "text", text: `no such task: ${params.task_id}` }], details: { error: "not found" } };
            if (t.status !== "running") return { content: [{ type: "text", text: `task ${t.id} is ${t.status}, not running` }], details: { error: "not running" } };
            t.inbox.push(params.payload);
            return { content: [{ type: "text", text: `delivered to ${t.id} (inbox: ${t.inbox.length})` }], details: { delivered: true } };
        },
    });

    pi.registerTool({
        name: "bg_task_cancel",
        label: "BgTask Cancel",
        namespace,
        description: "取消任务:abort 信号传导进沙箱(sleep/sh 立即中断,脚本感知退出)。任务脚本应在 try/finally 中做清理。",
        promptSnippet: "Abort a background task (sleep/sh interrupt immediately; the script exits via its finally blocks)",
        parameters: Type.Object({
            task_id: Type.String(),
        }),
        async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
            const tasks = ensureSession(ctx);
            const t = tasks.get(params.task_id);
            if (!t) return { content: [{ type: "text", text: `no such task: ${params.task_id}` }], details: { error: "not found" } };
            if (t.status !== "running") return { content: [{ type: "text", text: `task ${t.id} already ${t.status}` }], details: { status: t.status } };
            t.cancelRequested = true;
            t.abort.abort();
            return { content: [{ type: "text", text: `cancel signal sent to ${t.id}` }], details: { cancelling: true } };
        },
    });

    pi.registerTool({
        name: "bg_task_join",
        label: "BgTask Join",
        namespace,
        description:
            "事件驱动阻塞等待本会话的后台任务(静默期零 provider request)。返回条件:任一监控任务产生 ≥min_sev 告警 / 任一监控任务到达终态 / " +
            "本会话有新输入入队(steer/followUp)或跨会话消息投递(peer 消息/子代理报告,立即让路) / 本会话名下后台子代理完成(subagent,通知在下一模型调用前送达) / " +
            "timeout_ms 到期(0=不限,默认 0)。返回携带送达的告警、尚未送达的终态摘要与任务状态列表。",
        promptSnippet: "Block until a background task alerts, finishes, or something needs attention (zero requests while quiet)",
        promptGuidelines: [
            "名下有存活后台任务时以 bg_task_join 等待事件,不要结束回合空转,也不要用 bash sleep 轮询",
            "join 静默期零 provider request,timeout_ms 默认 0(不限);只在需要轮换时才显式给超时",
            "join 以 subagent/incoming 返回时,完成通知/消息在下一模型调用前送达:先处理它们,再重新 join",
            "join 以 alert 返回时,告警文本已含结论与 paths:材料按需 read,不要为复核再调 bg_task_status",
            "任务终态已持久化(persisted 路径随 join 返回/终态通知给出);仅在需要 emit 窗口、store 或 failure 摘要排错时才查 status",
        ],
        parameters: Type.Object({
            timeout_ms: Type.Optional(Type.Number({ description: "最长阻塞毫秒数;0 = 不限(默认)" })),
            min_sev: Type.Optional(Type.String({ description: "唤醒所需最低告警级别:info|warn|critical(默认 info)" })),
            ids: Type.Optional(Type.Array(Type.String(), { description: "只监控这些 task_id(默认全部存活任务)" })),
        }),
        async execute(_toolCallId, params, signal, _onUpdate, ctx) {
            const tasks = ensureSession(ctx);
            const minSev: Sev = params.min_sev && params.min_sev in SEV_ORDER ? (params.min_sev as Sev) : "info";
            const alive = [...tasks.values()].filter((t) => t.status === "running" && (!params.ids || params.ids.includes(t.id)));
            if (alive.length === 0) {
                const drainedAll = [...tasks.values()].flatMap((t) => drainAlerts(t, minSev));
                const terminals = takeTerminalReports();
                updateStatus(ctx);
                return {
                    content: [{ type: "text", text: formatJoinResult("no-tasks", drainedAll, tasks, terminals) }],
                    details: { reason: "no-tasks", alerts: drainedAll, terminal: terminals.map(terminalSummary) },
                };
            }
            // 预排水:已有达标告警立即返回
            for (const t of alive) {
                const drained = drainAlerts(t, minSev);
                if (drained.length > 0) {
                    updateStatus(ctx);
                    return { content: [{ type: "text", text: formatJoinResult("alert", drained, tasks) }], details: { reason: "alert", alerts: drained } };
                }
            }
            const watched = new Set(alive.map((t) => t.id));
            // 消费 pending 输入标志:本 turn 已有 steer/followUp 入队(在 join 注册前的间隙到达),
            // 它们会在本轮工具批结束后才投递——立即返回让路,而不是阻塞 120s 把 steer 卡死在队列里
            if (inputPendingSince !== undefined) {
                inputPendingSince = undefined;
                return {
                    content: [{ type: "text", text: formatJoinResult("input", [], tasks) }],
                    details: { reason: "input", alerts: [] },
                };
            }
            // 同理消费子代理完成标志:完成事件可能在 join 注册前的间隙到达,而通知
            // 本身滞留在 steeringQueue(见 wakeOnSubagentSettled 注释),立即让路排水
            if (subagentSettledPending) {
                subagentSettledPending = false;
                return {
                    content: [{ type: "text", text: formatJoinResult("subagent", [], tasks) }],
                    details: { reason: "subagent", alerts: [] },
                };
            }
            // 同理消费跨会话消息标志:消息已 steer 进 core 队列但滞留到下一模型调用边界
            if (incomingMessagePending) {
                incomingMessagePending = false;
                return {
                    content: [{ type: "text", text: formatJoinResult("incoming", [], tasks) }],
                    details: { reason: "incoming", alerts: [] },
                };
            }
            const wakeReason = await new Promise<string>((resolve) => {
                const wait: JoinWait = { watched, minSev, resolve, startedAt: Date.now() };
                activeJoin = wait;
                // agent 侧中断(用户 interrupt / /agents stop)也要能退出
                signal?.addEventListener("abort", () => {
                    if (activeJoin === wait) {
                        activeJoin = undefined;
                        resolve("aborted");
                    }
                }, { once: true });
                if (params.timeout_ms && params.timeout_ms > 0) {
                    const timer = setTimeout(() => {
                        if (activeJoin === wait) {
                            activeJoin = undefined;
                            resolve("timeout");
                        }
                    }, params.timeout_ms);
                    timer.unref?.();
                }
            });
            const drained = [...watched].flatMap((id) => {
                const t = tasks.get(id);
                return t ? drainAlerts(t, minSev) : [];
            });
            // 本轮到达终态的任务由 join 返回体送达(无论何种原因醒来),不再另发终态通知
            const terminals = takeTerminalReports();
            updateStatus(ctx);
            return {
                content: [{ type: "text", text: formatJoinResult(wakeReason, drained, tasks, terminals) }],
                details: { reason: wakeReason, alerts: drained, terminal: terminals.map(terminalSummary) },
            };
        },
    });

    function formatJoinResult(reason: string, alerts: AlertItem[], tasks: Map<string, TaskRecord>, terminals: TaskRecord[] = []): string {
        const lines = [`join woke: ${reason}`];
        if (reason === "no-tasks") {
            lines.push("no running tasks to wait on.");
        }
        if (reason === "subagent") {
            lines.push("a background subagent of this session settled; its completion notification is queued and arrives at the next model call — handle it before rejoining.");
        }
        if (reason === "incoming") {
            lines.push("a cross-session message (peer session message or subagent report) was delivered; it is queued and arrives at the next model call — handle it before rejoining.");
        }
        if (alerts.length) {
            lines.push(`alerts (${alerts.length}):`);
            for (const a of alerts) lines.push(`  ${formatAlertLine(a)}`);
        } else {
            lines.push("no alerts (pending below min_sev or reason was input/subagent/incoming/timeout/terminal)");
        }
        if (terminals.length) {
            lines.push(`terminal (${terminals.length}) — persisted, no need to re-check with bg_task_status:`);
            for (const t of terminals) {
                const label = t.name ? `${t.name} (${t.id})` : t.id;
                const detail = t.errorText
                    ? `error: ${truncateUtf8End(t.errorText, STATUS_PREVIEW_BYTES * 2)}`
                    : t.resultText
                      ? `result: ${truncateUtf8End(t.resultText, STATUS_PREVIEW_BYTES)}`
                      : "";
                lines.push(`  ${label}: ${t.status}${t.failure ? ` [${t.failure.kind}]` : ""}${detail ? `\n    ${detail}` : ""}`);
                const paths = terminalPaths(t);
                if (paths.length > 1) lines.push(`    paths: ${paths.join(", ")}`);
            }
        }
        lines.push("tasks:");
        for (const t of tasks.values()) {
            lines.push(`  ${t.id}${t.name ? ` (${t.name})` : ""}: ${t.status}${t.status === "running" ? `, alive ${Math.round((Date.now() - t.startedAt) / 1000)}s` : ""}`);
        }
        return lines.join("\n");
    }

    // -------------------------------------------------------------------------
    // 消息渲染器:一行摘要按 sev/status 着色;展开看全文(details 不重复渲染)
    // -------------------------------------------------------------------------

    function textComponent(text: string, outputPad: number, theme: Theme): Component {
        const box = new Box(outputPad, 1, (t) => theme.bg("customMessageBg", t));
        box.addChild(new Text(text, 0, 0));
        return box;
    }

    const renderAlert: MessageRenderer<{ alerts?: AlertItem[] }> = (message, { expanded, outputPad }, theme) => {
        const alerts = message.details?.alerts ?? [];
        const first = alerts[0];
        const color = first?.sev === "critical" ? "error" : first?.sev === "info" ? "accent" : "warning";
        const text = expanded
            ? String(message.content)
            : `${theme.fg(color, theme.bold("bg-task alert"))} ${first ? formatAlertLine(first).split("\n")[0] : ""}${alerts.length > 1 ? theme.fg("muted", ` (+${alerts.length - 1} more)`) : ""}`;
        return textComponent(text, outputPad, theme);
    };
    pi.registerMessageRenderer("bg-task-alert", renderAlert);

    const renderTerminal: MessageRenderer<{ status?: TaskStatus; task_id?: string; name?: string }> = (message, { expanded, outputPad }, theme) => {
        const status = message.details?.status;
        const color = status === "error" ? "error" : status === "done" ? "success" : "warning";
        const label = message.details?.name ? `${message.details.name} (${message.details.task_id})` : message.details?.task_id;
        const errLine = String(message.content).split("\n")[1] ?? "";
        const text = expanded
            ? String(message.content)
            : `${theme.fg(color, theme.bold("bg-task terminal"))} ${label ?? ""} ${theme.fg(color, status ?? "")}${status === "error" ? `: ${truncateUtf8End(errLine.replace(/^error: /, ""), 120)}` : ""}`;
        return textComponent(text, outputPad, theme);
    };
    pi.registerMessageRenderer("bg-task-terminal", renderTerminal);

    // -------------------------------------------------------------------------
    // 事件:输入入队即退 join;settle 守卫;工具活动重置守卫计数
    // -------------------------------------------------------------------------

    pi.on("input", () => {
        // 不只唤醒当前 join:置 pending 标志。steer 可能在 join 注册前到达
        // (两个工具调用之间的间隙),那时无 join 可唤;标志由 join 注册时消费,
        // 由 turn_start 清除(已进入上下文送达的输入不再算 pending)
        inputPendingSince = Date.now();
        if (activeJoin) {
            const j = activeJoin;
            activeJoin = undefined;
            j.resolve("input");
        }
    });

    pi.on("turn_start", (_event, ctx) => {
        inputPendingSince = undefined;
        subagentSettledPending = false;
        incomingMessagePending = false;
        updateStatus(ctx);
    });

    pi.on("tool_execution_end", () => {
        guardVetoes = 0; // 任何工具活动都证明 agent 在处理,重置 veto 计数
    });

    pi.on("agent_settled", (_event, ctx) => {
        // 兜底:mid-turn 到达的告警/终态留在了 pending,但 agent 已 settle 且未 join——
        // 此刻会话 idle,注入唤醒;注入即标记送达,不会循环
        if (shuttingDown) return;
        updateStatus(ctx);
        if (activeJoin || !mySessionId) return;
        const tasks = registry.sessions.get(mySessionId);
        if (!tasks) return;
        const drained = drainAll(tasks, "info");
        if (drained.length > 0) sendAlerts(drained);
        flushTerminalNotifications();
        updateStatus(ctx);
    });

    pi.on("agent_before_settle", (_event, _ctx) => {
        const sid = mySessionId;
        if (shuttingDown || !guardArmed || !sid) return;
        const alive = aliveCountOf(sid);
        if (alive === 0) return;
        if (activeJoin) return; // 正在 join(settle 不该发生,防御)
        guardVetoes++;
        if (guardVetoes > GUARD_MAX_VETOES) {
            return; // 放行 settle;告警仍会经注入路由兜底
        }
        const aliveList = [...(registry.sessions.get(sid)?.values()) ?? []]
            .filter((t) => t.status === "running")
            .map((t) => `${t.id}${t.name ? `(${t.name})` : ""}`)
            .join(", ");
        return {
            continue: true,
            entries: [
                {
                    type: "custom_message" as const,
                    customType: "bg-task-settle-guard",
                    content:
                        `[bg-task] 名下仍有 ${alive} 个存活后台任务(${aliveList})。` +
                        `不要无工具调用地结束:调用 bg_task_join 等待事件,或 bg_task_cancel 显式取消后再收尾。` +
                        `(settle guard ${guardVetoes}/${GUARD_MAX_VETOES})`,
                    display: false,
                },
            ],
        };
    });
}
