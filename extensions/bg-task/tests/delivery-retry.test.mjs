/**
 * 告警注入失败处理(回退、重试、delivery_failed)与限流滞留修复的单元测试
 *
 * 运行方式(仓库根):
 *   node --test "extensions/bg-task/tests/*.test.mjs"
 *
 * mock pi 的 sendMessageImpl 用来模拟 pi.sendMessage 同步抛错(pi 1.7.0 的 sendMessage
 * 返回 void,异步失败由 pi 自己 emitError;扩展只能兜住同步抛出)。
 * 验证:
 *   1. 发送失败 → 已 drain 的告警按原序放回 pending、deliveredAlerts 回退 → 100ms 后重试成功
 *   2. 连续失败耗尽重试 → 放弃:delivery_failed 计数、告警仍留 pending(join 可排出)、console.error
 *   3. 限流窗口内 idle 到达的告警不再滞留:排到窗口到期后注入(mock timers)
 *   4. 回归:mid-turn 告警由 agent_settled 兜底排水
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alertMessages = (m) => m.sentMessages.filter((s) => s.message.customType === "bg-task-alert");

test("发送失败 → 告警放回 pending、delivered 回退 → 100ms 后重试成功", async () => {
    const captured = {};
    const { m, start, status, makeCtx } = await setup({ sandboxImpl: captureSandbox(captured) });
    await startOneRunningTask(start, makeCtx());
    let attempts = 0;
    m.pi.sendMessageImpl = (message, options) => {
        attempts++;
        if (attempts === 1) throw new Error("ctx is stale");
        m.sentMessages.push({ message, options });
    };

    captured.deps.onAlert(captured.record, { code: "stalled", sev: "warn", msg: "no output" });
    // 第一次发送抛错:告警必须回到 pending,计数回退,不能假装已送达
    let res = await status("tc2", { task_id: captured.record.id }, undefined, undefined, makeCtx());
    assert.equal(res.details.alerts_pending_total, 1);
    assert.equal(res.details.alerts_delivered, 0);
    assert.equal(res.details.delivery_failed, 0);
    assert.equal(attempts, 1);

    await sleep(200);
    assert.equal(attempts, 2, "one retry after 100ms");
    assert.equal(alertMessages(m).length, 1);
    assert.match(alertMessages(m)[0].message.content, /bg-task alert:\n\[.*\] warn stalled: no output/);
    res = await status("tc3", { task_id: captured.record.id }, undefined, undefined, makeCtx());
    assert.equal(res.details.alerts_pending_total, 0);
    assert.equal(res.details.alerts_delivered, 1);
});

test("连续失败耗尽重试 → 放弃:delivery_failed 计数,告警仍留 pending 供 join 排出,console.error 一次", async (t) => {
    const captured = {};
    const { m, start, status, join, makeCtx } = await setup({ sandboxImpl: captureSandbox(captured) });
    await startOneRunningTask(start, makeCtx());
    let attempts = 0;
    m.pi.sendMessageImpl = () => {
        attempts++;
        throw new Error("boom");
    };
    const errors = t.mock.method(console, "error", () => {});

    captured.deps.onAlert(captured.record, { code: "stalled", sev: "critical", msg: "no output", paths: ["/a.log"] });
    await sleep(500); // 初次 + 3 次重试(100ms 间隔)
    assert.equal(attempts, 4);
    assert.equal(alertMessages(m).length, 0);

    const res = await status("tc2", { task_id: captured.record.id }, undefined, undefined, makeCtx());
    assert.equal(res.details.delivery_failed, 1, "status exposes undelivered count");
    assert.equal(res.details.alerts_pending_total, 1);
    assert.equal(res.details.alerts_delivered, 0);
    assert.equal(errors.mock.callCount(), 1);

    // 告警仍在 pending:join 的预排水把它排出来送达 agent
    const joined = await join("tc3", {}, undefined, undefined, makeCtx());
    assert.equal(joined.details.reason, "alert");
    assert.equal(joined.details.alerts[0].code, "stalled");
    assert.match(joined.content[0].text, /paths: \/a\.log/);
});

test("限流窗口内 idle 到达的告警不再滞留:排到窗口到期后注入", async (t) => {
    const captured = {};
    const { m, start, makeCtx } = await setup({ sandboxImpl: captureSandbox(captured) });
    await startOneRunningTask(start, makeCtx());
    // 模拟时钟从真实当前时间起步(lastInjectionAt 初值 0,若 mock 从 0 起步首条告警就会被限流)
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });

    captured.deps.onAlert(captured.record, { code: "a", sev: "warn", msg: "first" });
    assert.equal(alertMessages(m).length, 1, "first alert injects immediately");
    captured.deps.onAlert(captured.record, { code: "b", sev: "warn", msg: "second" });
    assert.equal(alertMessages(m).length, 1, "second alert is rate-limited (30s window)");
    assert.equal(captured.record.pendingAlerts.length, 1, "stays pending while deferred");

    t.mock.timers.tick(31_000);
    assert.equal(alertMessages(m).length, 2, "injected once the window expires");
    assert.match(alertMessages(m)[1].message.content, /warn b: second/);
    assert.equal(captured.record.pendingAlerts.length, 0);
});

test("回归:mid-turn 告警由 agent_settled 兜底排水", async () => {
    const captured = {};
    const { m, start, makeCtx, session } = await setup({ idle: false, sandboxImpl: captureSandbox(captured) });
    await startOneRunningTask(start, makeCtx());

    captured.deps.onAlert(captured.record, { code: "x", sev: "warn", msg: "mid-turn" });
    assert.equal(alertMessages(m).length, 0);
    session.state.idle = true;
    await m.fire("agent_settled", {}, makeCtx());
    assert.equal(alertMessages(m).length, 1);
    assert.equal(alertMessages(m)[0].options.triggerTurn, true);
    assert.equal(captured.record.pendingAlerts.length, 0);
});

test.after(() => cleanupStubDir());
