/**
 * 跨会话消息投递唤醒 join 的单元测试(DESIGN.md §5.6 兼容性缺口的修复验证)
 *
 * 运行方式(仓库根):
 *   node --test "extensions/bg-task/tests/*.test.mjs"
 *
 * 背景:pi-sessions 的 incoming message(peer 会话消息/子代理报告)投递走
 * TurnMessageDelivery → pi.sendMessage({deliverAs:"steer"}) → sendCustomMessage
 * 流式分支 → core steeringQueue,不触发扩展 input 事件;生产者侧(pi-sessions
 * fork)在 flush 成功后 emit pi-sessions:turn_message,本扩展监听唤醒 join。
 *
 * 验证五条路径(与 subagent-wake.test.mjs 同构):
 *   1. join 阻塞中收到 pi-sessions:turn_message → 立即以 "incoming" 唤醒
 *   2. 事件落在 join 注册前的间隙 → pending 标志使下一次 join 立即返回
 *   3. turn_start 清除 pending 标志 → 之后的 join 正常阻塞(超时才退)
 *   4. subagent 通道回归:subagents:completed 仍以 "subagent" 唤醒(互不串扰)
 *   5. 无事件时 join 阻塞至超时(默认路径不受影响)
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, startOneRunningTask, cleanupStubDir } from "./harness.mjs";

test("join 阻塞中收到 pi-sessions:turn_message → 立即以 incoming 唤醒", async () => {
    const { m, start, join, makeCtx } = await setup();
    const taskId = await startOneRunningTask(start, makeCtx());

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
    const { m, start, join, makeCtx } = await setup();
    await startOneRunningTask(start, makeCtx());

    // 无 join 活跃时事件到达(间隙)
    m.pi.events.emit("pi-sessions:turn_message", { count: 1, customTypes: [] });
    const t0 = Date.now();
    const res = await join("tc1", { timeout_ms: 30_000 }, undefined, undefined, makeCtx());
    assert.equal(res.details.reason, "incoming");
    assert.ok(Date.now() - t0 < 5_000, "join must return immediately on pending incoming flag");
});

test("turn_start 清除 pending 标志 → 之后的 join 正常阻塞至超时", async () => {
    const { m, start, join, makeCtx } = await setup();
    await startOneRunningTask(start, makeCtx());

    m.pi.events.emit("pi-sessions:turn_message", { count: 1, customTypes: [] });
    await m.fire("turn_start", {});

    const t0 = Date.now();
    const res = await join("tc1", { timeout_ms: 300 }, undefined, undefined, makeCtx());
    assert.equal(res.details.reason, "timeout");
    assert.ok(Date.now() - t0 >= 250, "join must block until timeout when flag was cleared");
});

test("subagent 通道回归:新监听器并存时 subagents:completed 仍以 subagent 唤醒", async () => {
    const { m, start, join, makeCtx } = await setup();
    await startOneRunningTask(start, makeCtx());

    const joinPromise = join("tc1", { timeout_ms: 30_000 }, undefined, undefined, makeCtx());
    await new Promise((r) => setTimeout(r, 10));
    m.pi.events.emit("subagents:completed", { id: "agent-1", status: "completed" });

    const res = await joinPromise;
    assert.equal(res.details.reason, "subagent");
});

test("无监听者时 emit 不影响(tasks 仍可正常 join/超时)", async () => {
    const { start, join, makeCtx } = await setup();
    await startOneRunningTask(start, makeCtx());

    // 未触发任何事件,join 应阻塞至超时(默认路径不受影响)
    const t0 = Date.now();
    const res = await join("tc1", { timeout_ms: 200 }, undefined, undefined, makeCtx());
    assert.equal(res.details.reason, "timeout");
    assert.ok(Date.now() - t0 >= 150);
});

test.after(() => cleanupStubDir());
