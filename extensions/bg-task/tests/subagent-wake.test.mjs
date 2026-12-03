/**
 * 子代理完成唤醒 join 的单元测试(DESIGN.md §5.5 兼容性缺口的修复验证)
 *
 * 运行方式(仓库根):
 *   node --test "extensions/bg-task/tests/*.test.mjs"
 *
 * 机制:harness.mjs 把 index.ts 经 jiti 装载,sandbox-host.js 换成 stub
 * (runTaskSandbox no-op → 任务记录保持 running;persistTaskRecord no-op),
 * 用最小 mock 的 pi 对象驱动扩展工厂,验证五条路径:
 *   1. join 阻塞中收到 subagents:completed → 立即以 "subagent" 唤醒
 *   2. join 阻塞中收到 subagents:failed → 同样唤醒
 *   3. 事件落在 join 注册前的间隙 → pending 标志使下一次 join 立即返回
 *   4. turn_start 清除 pending 标志 → 之后的 join 正常阻塞(超时才退)
 *   5. input 入队仍按原语义唤醒(回归保障)
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, startOneRunningTask, cleanupStubDir } from "./harness.mjs";

test("join 阻塞中收到 subagents:completed → 立即以 subagent 唤醒", async () => {
    const { m, start, join, makeCtx } = await setup();
    const taskId = await startOneRunningTask(start, makeCtx());

    const joinPromise = join("tc2", { timeout_ms: 30_000 }, undefined, undefined, makeCtx());
    // join 已注册(微任务让 execute 走到 Promise 等待点)
    await new Promise((r) => setTimeout(r, 10));
    m.pi.events.emit("subagents:completed", { id: "agent-1", status: "completed" });

    const res = await joinPromise;
    assert.equal(res.details.reason, "subagent");
    assert.match(res.content[0].text, /join woke: subagent/);
    // 任务摘要仍在
    assert.match(res.content[0].text, new RegExp(taskId));
});

test("join 阻塞中收到 subagents:failed → 同样唤醒", async () => {
    const { m, start, join, makeCtx } = await setup();
    await startOneRunningTask(start, makeCtx());

    const joinPromise = join("tc1", { timeout_ms: 30_000 }, undefined, undefined, makeCtx());
    await new Promise((r) => setTimeout(r, 10));
    m.pi.events.emit("subagents:failed", { id: "agent-2", status: "error" });

    const res = await joinPromise;
    assert.equal(res.details.reason, "subagent");
});

test("事件落在 join 注册前的间隙 → pending 标志使下一次 join 立即返回", async () => {
    const { m, start, join, makeCtx } = await setup();
    await startOneRunningTask(start, makeCtx());

    // 无 join 活跃时事件到达(间隙)
    m.pi.events.emit("subagents:completed", { id: "agent-3", status: "completed" });
    // 下一次 join 注册应立即消费标志返回,而不是阻塞 30s
    const t0 = Date.now();
    const res = await join("tc1", { timeout_ms: 30_000 }, undefined, undefined, makeCtx());
    assert.equal(res.details.reason, "subagent");
    assert.ok(Date.now() - t0 < 5_000, "join must return immediately on pending subagent flag");
});

test("turn_start 清除 pending 标志 → 之后的 join 正常阻塞至超时", async () => {
    const { m, start, join, makeCtx } = await setup();
    await startOneRunningTask(start, makeCtx());

    m.pi.events.emit("subagents:completed", { id: "agent-4", status: "completed" });
    await m.fire("turn_start", {});

    const t0 = Date.now();
    const res = await join("tc1", { timeout_ms: 300 }, undefined, undefined, makeCtx());
    assert.equal(res.details.reason, "timeout");
    assert.ok(Date.now() - t0 >= 250, "join must block until timeout when flag was cleared");
});

test("input 入队仍按原语义唤醒(回归保障)", async () => {
    const { m, start, join, makeCtx } = await setup();
    await startOneRunningTask(start, makeCtx());

    const joinPromise = join("tc1", { timeout_ms: 30_000 }, undefined, undefined, makeCtx());
    await new Promise((r) => setTimeout(r, 10));
    await m.fire("input", {});

    const res = await joinPromise;
    assert.equal(res.details.reason, "input");
});

test.after(() => cleanupStubDir());
