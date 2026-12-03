/**
 * session_shutdown 清理的单元测试(DESIGN.md §3.3:任务生命周期 = 扩展 activation 生命周期)
 *
 * 运行方式(仓库根):
 *   node --test "extensions/bg-task/tests/*.test.mjs"
 *
 * stub 的 runTaskSandbox 由 sandboxImpl 注入行为:
 *   - abort-aware:监听 record.abort.signal,模拟真实沙箱 abort 后 settle(onTerminal)
 *   - stuck:永不 settle,只在 record.sandbox 上暴露 close() 供强制销毁
 * 验证:
 *   1. reload:abort → 自然 settle → 记录 cancelled 并持久化,注册表保留(bg_task_status 可见)
 *   2. reload + 卡死:有界等待(3s)超时 → 强制 close → 记录 cancelled、errorText=session_shutdown:reload
 *   3. quit:注册表清空(新会话看不到旧记录)
 *   4. shutdown 后旧脚本的 alert/terminal 钩子静默,不再向 stale 的 pi 注入
 *   5. 无任务 / 本会话从未用过 bg-task 时 shutdown 立即返回
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, startOneRunningTask, stubState, loadExtension, makeMockPi, cleanupStubDir } from "./harness.mjs";

/** 模拟真实沙箱:abort 信号 → 记录转 cancelled → onTerminal */
function abortAwareSandbox(captured) {
    return (record, script, hooks, deps) => {
        captured.record = record;
        captured.deps = deps;
        record.abort.signal.addEventListener("abort", () => {
            record.status = "cancelled";
            record.errorText = "This operation was aborted";
            deps.onTerminal(record, "cancelled");
        }, { once: true });
    };
}

test("reload:abort → 自然 settle → 记录 cancelled、持久化、注册表保留可查", async () => {
    const captured = {};
    const { m, start, join, status, makeCtx } = await setup({ sandboxImpl: abortAwareSandbox(captured) });
    const taskId = await startOneRunningTask(start, makeCtx(), "// long monitor");

    const t0 = Date.now();
    await m.fire("session_shutdown", { type: "session_shutdown", reason: "reload" }, makeCtx());
    assert.ok(Date.now() - t0 < 1_500, "natural settle must not wait for the 3s bound");

    assert.equal(captured.record.status, "cancelled");
    assert.equal(captured.record.shutdownReason, "reload");
    assert.equal(captured.record.terminalNotified, true, "no terminal notification during teardown");
    assert.ok(stubState.persisted.includes(captured.record), "cancelled record must be persisted");
    assert.equal(m.sentMessages.length, 0, "teardown must not inject anything into the dying session");

    // 新实例(同 sessionId)经 Symbol 注册表拿回旧记录:bg_task_status 能看到取消原因
    const res = await status("tc2", { task_id: taskId }, undefined, undefined, makeCtx());
    assert.equal(res.details.status, "cancelled");
    assert.equal(res.details.persisted, `/fake/.bg-task/${taskId}.json`);
    const joined = await join("tc3", {}, undefined, undefined, makeCtx());
    assert.equal(joined.details.reason, "no-tasks");
});

test("reload + 沙箱卡死:3s 有界等待超时 → 强制 close → 标 cancelled 并写 session_shutdown:<reason>", async () => {
    const captured = {};
    const { m, start, status, makeCtx } = await setup({
        sandboxImpl: (record) => {
            captured.record = record;
            captured.closed = 0;
            record.sandbox = { close: () => { captured.closed++; } };
        },
    });
    const taskId = await startOneRunningTask(start, makeCtx(), "const x = 1;\n// 监视循环");
    assert.equal(captured.record.abort.signal.aborted, false);

    const t0 = Date.now();
    await m.fire("session_shutdown", { type: "session_shutdown", reason: "reload" }, makeCtx());
    assert.ok(Date.now() - t0 >= 2_900, "must wait the bounded settle interval before forcing");
    assert.ok(Date.now() - t0 < 6_000, "must give up at the bound, not hang");

    assert.equal(captured.record.abort.signal.aborted, true, "abort first (same path as bg_task_cancel)");
    assert.equal(captured.closed, 1, "stuck sandbox force-closed once");
    assert.equal(captured.record.status, "cancelled");
    assert.equal(captured.record.errorText, "session_shutdown:reload");
    assert.equal(captured.record.failure?.kind, "cancelled");
    assert.equal(captured.record.failure?.script_head, "const x = 1;\n// 监视循环");
    assert.ok(stubState.persisted.includes(captured.record));
    const res = await status("tc2", { task_id: taskId }, undefined, undefined, makeCtx());
    assert.equal(res.details.error, "session_shutdown:reload");
    assert.equal(res.details.failure.kind, "cancelled");
});

test("quit:注册表清空,之后的 bg_task_status 看不到旧记录", async () => {
    const { m, start, status, makeCtx } = await setup({ sandboxImpl: abortAwareSandbox({}) });
    const taskId = await startOneRunningTask(start, makeCtx());

    await m.fire("session_shutdown", { type: "session_shutdown", reason: "quit" }, makeCtx());
    const res = await status("tc2", {}, undefined, undefined, makeCtx());
    assert.equal(res.content[0].text, "no bg-tasks in this session");
    const one = await status("tc3", { task_id: taskId }, undefined, undefined, makeCtx());
    assert.equal(one.details.error, "not found");
});

test("shutdown 后旧脚本的 alert/terminal 钩子静默:不向 stale 的 pi 注入", async () => {
    const captured = {};
    const { m, start, makeCtx } = await setup({ sandboxImpl: abortAwareSandbox(captured) });
    await startOneRunningTask(start, makeCtx());
    await m.fire("session_shutdown", { type: "session_shutdown", reason: "new" }, makeCtx());
    assert.equal(m.sentMessages.length, 0);

    // 旧 activation 的脚本若还在跑,它下一次 alert()/结束只会打到这些钩子
    assert.doesNotThrow(() => captured.deps.onAlert(captured.record, { code: "late", sev: "critical", msg: "after teardown" }));
    captured.record.status = "error";
    captured.record.errorText = "late crash";
    assert.doesNotThrow(() => captured.deps.onTerminal(captured.record, "error"));
    assert.equal(m.sentMessages.length, 0, "nothing may be sent after session_shutdown");
    // 守卫也不再介入
    const guard = await m.fire("agent_before_settle", {}, makeCtx());
    assert.equal(guard[0], undefined);
});

test("无存活任务 / 本会话从未调用 bg-task 工具:shutdown 立即返回", async () => {
    const { m, start, cancel, makeCtx } = await setup({ sandboxImpl: abortAwareSandbox({}) });
    const taskId = await startOneRunningTask(start, makeCtx());
    await cancel("tc1", { task_id: taskId }, undefined, undefined, makeCtx());
    await new Promise((r) => setTimeout(r, 20));

    const t0 = Date.now();
    await m.fire("session_shutdown", { type: "session_shutdown", reason: "reload" }, makeCtx());
    assert.ok(Date.now() - t0 < 500, "no running tasks → no bounded wait");

    // 全新实例、从未 ensureSession(mySessionId undefined)
    const ext = await loadExtension();
    const m2 = makeMockPi();
    ext(m2.pi);
    const t1 = Date.now();
    await m2.fire("session_shutdown", { type: "session_shutdown", reason: "quit" });
    assert.ok(Date.now() - t1 < 500);
});

test.after(() => cleanupStubDir());
