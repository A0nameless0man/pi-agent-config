/**
 * 跨会话消息投递唤醒 join 的单元测试(DESIGN.md §5.6 兼容性缺口的修复验证)
 *
 * 运行方式(仓库根或本目录):
 *   node --test extensions/bg-task/tests/incoming-message-wake.test.mjs
 *
 * 背景:pi-sessions 的 incoming message(peer 会话消息/子代理报告)投递走
 * TurnMessageDelivery → pi.sendMessage({deliverAs:"steer"}) → sendCustomMessage
 * 流式分支 → core steeringQueue,不触发扩展 input 事件;生产者侧(pi-sessions
 * fork)在 flush 成功后 emit pi-sessions:turn_message,本扩展监听唤醒 join。
 *
 * 验证四条路径(与 subagent-wake.test.mjs 同构):
 *   1. join 阻塞中收到 pi-sessions:turn_message → 立即以 "incoming" 唤醒
 *   2. 事件落在 join 注册前的间隙 → pending 标志使下一次 join 立即返回
 *   3. turn_start 清除 pending 标志 → 之后的 join 正常阻塞(超时才退)
 *   4. subagent 通道回归:subagents:completed 仍以 "subagent" 唤醒(互不串扰)
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

// --- 加载被测模块:jiti 直接转译 index.ts,sandbox-host.js 换成 stub
//    (runTaskSandbox no-op → 任务记录保持 running;persistTaskRecord no-op);
//    typebox 与 jiti 均从 pi 安装树解析(bg-task 生产环境同样由 pi 的 jiti 装载)
//    PI_PKG 解析顺序:全局 npm 安装 → 本机 pi 托管安装(新版本优先)——
//    两类安装形态并存,Windows 本机只有托管安装(全局骨架无 node_modules) ---

import { readdirSync, existsSync } from "node:fs";
const PI_INSTALL_ROOT = "C:/Users/hugua/.pi/agent/install/releases";
function resolvePiPkg() {
    const candidates = [
        path.join("C:/Users/hugua/AppData/Roaming/npm/node_modules/@earendil-works/pi-coding-agent/package.json"),
        ...readdirSync(PI_INSTALL_ROOT)
            .filter((d) => existsSync(path.join(PI_INSTALL_ROOT, d, "node_modules/@earendil-works/pi-coding-agent/package.json")))
            .sort()
            .reverse()
            .map((d) => path.join(PI_INSTALL_ROOT, d, "node_modules/@earendil-works/pi-coding-agent/package.json")),
    ];
    for (const c of candidates) {
        try {
            createRequire(c).resolve("jiti");
            return c;
        } catch { /* 该安装无 jiti(如空壳全局包),试下一个 */ }
    }
    throw new Error("no pi-coding-agent install with jiti found");
}
const PI_PKG = resolvePiPkg();
const { createJiti } = createRequire(PI_PKG)("jiti");

const stubDir = mkdtempSync(path.join(tmpdir(), "bgtask-test-"));
mkdirSync(path.join(stubDir, "stub"), { recursive: true });
const stubHost = path.join(stubDir, "stub", "sandbox-host.js");
writeFileSync(
    stubHost,
    `export async function runTaskSandbox() {}
export function persistTaskRecord() {}
`,
);

const jiti = createJiti(import.meta.url, {
    alias: {
        "./sandbox-host.js": stubHost,
        typebox: createRequire(PI_PKG).resolve("typebox"),
    },
});
const { default: bgTaskExtension } = await jiti.import("../index.ts");

// --- 最小 pi mock ---

function makeMockPi() {
    const eventHandlers = new Map();
    const listeners = []; // pi.on 的生命周期事件
    const tools = new Map();
    const sentMessages = [];
    const pi = {
        registerTool(def) {
            tools.set(def.name, def);
        },
        on(event, handler) {
            listeners.push({ event, handler });
            return () => {};
        },
        events: {
            on(channel, handler) {
                if (!eventHandlers.has(channel)) eventHandlers.set(channel, new Set());
                eventHandlers.get(channel).add(handler);
                const off = () => eventHandlers.get(channel)?.delete(handler);
                return off;
            },
            emit(channel, data) {
                for (const h of eventHandlers.get(channel) ?? []) h(data);
            },
        },
        sendMessage(message, options) {
            sentMessages.push({ message, options });
        },
    };
    return {
        pi,
        tools,
        listeners,
        sentMessages,
        fire(event, arg) {
            for (const l of listeners) if (l.event === event) l.handler(arg);
        },
    };
}

const SID = "sess-test-1";
function makeCtx() {
    return {
        cwd: stubDir,
        isIdle: () => true,
        sessionManager: { getSessionId: () => SID },
    };
}

/** 装载一个干净扩展实例;返回 {pi, start, join} 工具的 execute */
function setup() {
    const m = makeMockPi();
    bgTaskExtension(m.pi);
    const start = m.tools.get("bg_task_start");
    const join = m.tools.get("bg_task_join");
    assert.ok(start && join, "bg_task_start/bg_task_join must be registered");
    return { m, start: start.execute, join: join.execute };
}

async function startOneRunningTask(start) {
    const res = await start("tc1", { script: "void 0" }, undefined, undefined, makeCtx());
    return res.details.task_id;
}

test("join 阻塞中收到 pi-sessions:turn_message → 立即以 incoming 唤醒", async () => {
    const { m, start, join } = setup();
    const taskId = await startOneRunningTask(start);

    const joinPromise = join("tc2", { timeout_ms: 30_000 }, undefined, undefined, makeCtx());
    await new Promise((r) => setTimeout(r, 10));
    m.pi.events.emit("pi-sessions:turn_message", { count: 1, customTypes: ["pi-sessions.session_message"] });

    const res = await joinPromise;
    assert.equal(res.details.reason, "incoming");
    assert.match(res.content[0].text, /join woke: incoming/);
    assert.match(res.content[0].text, /cross-session message/);
    // 任务摘要仍在
    assert.match(res.content[0].text, new RegExp(taskId));
});

test("事件落在 join 注册前的间隙 → pending 标志使下一次 join 立即返回", async () => {
    const { m, start, join } = setup();
    await startOneRunningTask(start);

    // 无 join 活跃时事件到达(间隙)
    m.pi.events.emit("pi-sessions:turn_message", { count: 1, customTypes: [] });
    const t0 = Date.now();
    const res = await join("tc1", { timeout_ms: 30_000 }, undefined, undefined, makeCtx());
    assert.equal(res.details.reason, "incoming");
    assert.ok(Date.now() - t0 < 5_000, "join must return immediately on pending incoming flag");
});

test("turn_start 清除 pending 标志 → 之后的 join 正常阻塞至超时", async () => {
    const { m, start, join } = setup();
    await startOneRunningTask(start);

    m.pi.events.emit("pi-sessions:turn_message", { count: 1, customTypes: [] });
    m.fire("turn_start", {});

    const t0 = Date.now();
    const res = await join("tc1", { timeout_ms: 300 }, undefined, undefined, makeCtx());
    assert.equal(res.details.reason, "timeout");
    assert.ok(Date.now() - t0 >= 250, "join must block until timeout when flag was cleared");
});

test("subagent 通道回归:新监听器并存时 subagents:completed 仍以 subagent 唤醒", async () => {
    const { m, start, join } = setup();
    await startOneRunningTask(start);

    const joinPromise = join("tc1", { timeout_ms: 30_000 }, undefined, undefined, makeCtx());
    await new Promise((r) => setTimeout(r, 10));
    m.pi.events.emit("subagents:completed", { id: "agent-1", status: "completed" });

    const res = await joinPromise;
    assert.equal(res.details.reason, "subagent");
});

test("无监听者时 emit 不影响(tasks 仍可正常 join/超时)", async () => {
    const { m, start, join } = setup();
    await startOneRunningTask(start);

    // 未触发任何事件,join 应阻塞至超时(默认路径不受影响)
    const t0 = Date.now();
    const res = await join("tc1", { timeout_ms: 200 }, undefined, undefined, makeCtx());
    assert.equal(res.details.reason, "timeout");
    assert.ok(Date.now() - t0 >= 150);
});

// 清理临时目录
test.after(() => {
    try {
        rmSync(stubDir, { recursive: true, force: true });
    } catch { /* Windows 句柄延迟,忽略 */ }
});
