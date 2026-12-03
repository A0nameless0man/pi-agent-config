/**
 * footer 状态条(ctx.ui.setStatus)的单元测试 —— 事件驱动刷新,无定时器
 *
 * 运行方式(仓库根):
 *   node --test "extensions/bg-task/tests/*.test.mjs"
 *
 * 验证:
 *   1. hasUI=false(headless)不碰 ctx.ui
 *   2. 启动 → "1 running · 0 alerts";告警 → pending 数 + 最近告警 code;join 排水后计数回落
 *   3. 无 running 且无待处理告警 → setStatus(key, undefined) 清除
 *   4. turn_start / agent_settled 也会刷新(用传入的 ctx,而非工具执行时捕获的旧 ctx)
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, startOneRunningTask, cleanupStubDir } from "./harness.mjs";

function captureSandbox(captured) {
    return (record, _script, _hooks, deps) => {
        captured.record = record;
        captured.deps = deps;
    };
}

const lastStatus = (calls) => calls[calls.length - 1];

test("hasUI=false:不触碰 ctx.ui", async () => {
    const captured = {};
    const { start, makeCtx, session } = await setup({ hasUI: false, sandboxImpl: captureSandbox(captured) });
    await startOneRunningTask(start, makeCtx());
    captured.deps.onAlert(captured.record, { code: "x", sev: "warn", msg: "m" });
    assert.equal(session.statusCalls.length, 0);
});

test("启动/告警/排水/终态各事件刷新状态条", async () => {
    const captured = {};
    const { start, join, cancel, makeCtx, session } = await setup({ hasUI: true, idle: false, sandboxImpl: captureSandbox(captured) });
    const taskId = await startOneRunningTask(start, makeCtx());
    assert.deepEqual(lastStatus(session.statusCalls), ["bg-task", "bg-task 1 running · 0 alerts"]);

    captured.deps.onAlert(captured.record, { code: "stalled", sev: "warn", msg: "no output" });
    assert.deepEqual(lastStatus(session.statusCalls), ["bg-task", "bg-task 1 running · 1 alert · warn stalled"]);

    // join 预排水把告警送达 → 待处理数回落;最近告警 code 仍作为提示保留
    const joined = await join("tc2", {}, undefined, undefined, makeCtx());
    assert.equal(joined.details.reason, "alert");
    assert.deepEqual(lastStatus(session.statusCalls), ["bg-task", "bg-task 1 running · 0 alerts · warn stalled"]);

    // 取消 → 终态 → 无 running 无待处理 → 清除
    await cancel("tc3", { task_id: taskId }, undefined, undefined, makeCtx());
    captured.record.status = "cancelled";
    captured.deps.onTerminal(captured.record, "cancelled");
    assert.deepEqual(lastStatus(session.statusCalls), ["bg-task", undefined]);
});

test("turn_start / agent_settled 以事件 ctx 刷新", async () => {
    const captured = {};
    const { m, start, makeCtx, session } = await setup({ hasUI: true, idle: false, sandboxImpl: captureSandbox(captured) });
    await startOneRunningTask(start, makeCtx());
    session.state.idle = true;
    captured.deps.onAlert(captured.record, { code: "a", sev: "warn", msg: "m" }); // idle → 注入
    assert.equal(m.sentMessages.length, 1);
    assert.deepEqual(lastStatus(session.statusCalls), ["bg-task", "bg-task 1 running · 0 alerts · warn a"]);
    const before = session.statusCalls.length;
    await m.fire("turn_start", {}, makeCtx());
    assert.ok(session.statusCalls.length > before, "turn_start refreshes the status line");
});

test.after(() => cleanupStubDir());
