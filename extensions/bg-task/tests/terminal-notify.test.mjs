/**
 * 终态通知(bg-task-terminal 消息)与消息渲染器的单元测试
 *
 * 运行方式(仓库根):
 *   node --test "extensions/bg-task/tests/*.test.mjs"
 *
 * stub 只捕获 record/deps,由测试手动把任务推到终态:
 *   1. 无 join、会话 idle:error → triggerTurn:true 唤醒;done/cancelled → triggerTurn:false 仅展示
 *   2. join 正在监控:不发消息,join 以 terminal 返回并在返回体带出终态摘要
 *   3. mid-turn(idle=false)到达的终态不立即发,agent_settled 后补发
 *   4. 显式 bg_task_status 查过终态后不再补发
 *   5. join 的 no-tasks 路径也把未送达终态带出
 *   6. 渲染器:折叠一行摘要 / 展开全文,按 sev/status 取色
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, startOneRunningTask, fakeTheme, cleanupStubDir } from "./harness.mjs";

function captureSandbox(captured) {
    return (record, _script, _hooks, deps) => {
        captured.record = record;
        captured.deps = deps;
    };
}

function settle(captured, status, extra = {}) {
    Object.assign(captured.record, extra);
    captured.record.status = status;
    captured.deps.onTerminal(captured.record, status);
}

const terminalMessages = (m) => m.sentMessages.filter((s) => s.message.customType === "bg-task-terminal");

test("idle 且无 join:error 终态 → bg-task-terminal 消息 triggerTurn:true,带 error/persisted/paths 与 guidance", async () => {
    const captured = {};
    const { m, start, makeCtx } = await setup({ sandboxImpl: captureSandbox(captured) });
    const taskId = await startOneRunningTask(start, makeCtx(), "void 0");

    settle(captured, "error", { errorText: "ReferenceError: foo is not defined", failure: { kind: "script", message: "ReferenceError: foo is not defined" } });

    const msgs = terminalMessages(m);
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].options.triggerTurn, true);
    assert.equal(msgs[0].options.deliverAs, "followUp");
    assert.equal(msgs[0].message.display, true);
    assert.deepEqual(msgs[0].message.details, {
        task_id: taskId,
        name: undefined,
        status: "error",
        error: "ReferenceError: foo is not defined",
        persisted: `/fake/.bg-task/${taskId}.json`,
        paths: [`/fake/.bg-task/${taskId}.json`],
    });
    const text = msgs[0].message.content;
    assert.match(text, new RegExp(`bg-task terminal: ${taskId} error`));
    assert.match(text, /error: ReferenceError/);
    assert.match(text, /guidance: .*no need to re-check with bg_task_status/);
    assert.equal(captured.record.terminalNotified, true);
});

test("idle 且无 join:done → triggerTurn:false(仅展示,不开新轮);cancelled(agent 自己取消的)同样仅展示", async () => {
    const captured = {};
    const { m, start, makeCtx } = await setup({ sandboxImpl: captureSandbox(captured) });
    await startOneRunningTask(start, makeCtx());

    settle(captured, "done", { resultText: "42" });
    let msgs = terminalMessages(m);
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].options.triggerTurn, false);
    assert.match(msgs[0].message.content, /result: 42/);

    // cancelled 只可能来自 agent 自己的 bg_task_cancel,唤醒新轮只是白烧一次请求
    settle(captured, "cancelled", { errorText: "This operation was aborted" });
    msgs = terminalMessages(m);
    assert.equal(msgs.length, 2);
    assert.equal(msgs[1].options.triggerTurn, false);
    assert.equal(msgs[1].message.details.status, "cancelled");
});

test("join 正在监控该任务:不发消息,join 以 terminal 返回并带出终态摘要", async () => {
    const captured = {};
    const { m, start, join, makeCtx } = await setup({ sandboxImpl: captureSandbox(captured) });
    const taskId = await startOneRunningTask(start, makeCtx());

    const joinPromise = join("tc2", { timeout_ms: 30_000 }, undefined, undefined, makeCtx());
    await new Promise((r) => setTimeout(r, 10));
    settle(captured, "error", { errorText: "boom", resultText: "partial output" });
    const res = await joinPromise;

    assert.equal(res.details.reason, "terminal");
    assert.equal(res.details.terminal.length, 1);
    assert.equal(res.details.terminal[0].id, taskId);
    assert.equal(res.details.terminal[0].status, "error");
    assert.equal(res.details.terminal[0].error, "boom");
    assert.match(res.content[0].text, /terminal \(1\) — persisted, no need to re-check/);
    assert.match(res.content[0].text, new RegExp(`${taskId}: error\\n    error: boom`));
    assert.equal(terminalMessages(m).length, 0, "join delivered it; no separate notification");
});

test("mid-turn 到达的终态不立即发;agent_settled 后补发(error 唤醒 / done 仅展示),与告警兜底一起排水", async () => {
    const captured = {};
    const { m, start, makeCtx } = await setup({ idle: false, sandboxImpl: captureSandbox(captured) });
    await startOneRunningTask(start, makeCtx());

    settle(captured, "error", { errorText: "boom" });
    assert.equal(terminalMessages(m).length, 0, "agent is mid-turn: defer");
    await m.fire("agent_settled", {}, makeCtx());
    let msgs = terminalMessages(m);
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].options.triggerTurn, true);
    assert.equal(captured.record.terminalNotified, true);

    // 再起一个任务,done 终态在 mid-turn 到达 → agent_settled 补发且不开新轮
    const taskId2 = await startOneRunningTask(start, makeCtx());
    settle(captured, "done", { resultText: "ok" });
    assert.equal(terminalMessages(m).length, 1);
    await m.fire("agent_settled", {}, makeCtx());
    msgs = terminalMessages(m);
    assert.equal(msgs.length, 2);
    assert.equal(msgs[1].options.triggerTurn, false);
    assert.equal(msgs[1].message.details.task_id, taskId2);

    // 终态全部送达后,再 settle 不再重复发
    await m.fire("agent_settled", {}, makeCtx());
    assert.equal(terminalMessages(m).length, 2);
});

test("显式 bg_task_status 查过终态 → 视为已送达,agent_settled 不再补发", async () => {
    const captured = {};
    const { m, start, status, makeCtx, session } = await setup({ idle: false, sandboxImpl: captureSandbox(captured) });
    const taskId = await startOneRunningTask(start, makeCtx());

    settle(captured, "done", { resultText: "ok" });
    const res = await status("tc2", { task_id: taskId }, undefined, undefined, makeCtx());
    assert.equal(res.details.status, "done");
    assert.equal(res.details.persisted, `/fake/.bg-task/${taskId}.json`);
    session.state.idle = true;
    await m.fire("agent_settled", {}, makeCtx());
    assert.equal(terminalMessages(m).length, 0);
});

test("join 的 no-tasks 路径把未送达终态带出(不再另发通知)", async () => {
    const captured = {};
    const { m, start, join, makeCtx, session } = await setup({ idle: false, sandboxImpl: captureSandbox(captured) });
    const taskId = await startOneRunningTask(start, makeCtx());

    settle(captured, "error", { errorText: "boom" });
    session.state.idle = true;
    const res = await join("tc2", {}, undefined, undefined, makeCtx());
    assert.equal(res.details.reason, "no-tasks");
    assert.equal(res.details.terminal[0]?.id, taskId);
    assert.match(res.content[0].text, /error: boom/);
    await m.fire("agent_settled", {}, makeCtx());
    assert.equal(terminalMessages(m).length, 0);
});

test("渲染器:bg-task-alert 折叠一行按 sev 取色,展开显示全文;bg-task-terminal 按 status 取色", async () => {
    const { m } = await setup();
    const renderAlert = m.renderers.get("bg-task-alert");
    const renderTerminal = m.renderers.get("bg-task-terminal");
    assert.ok(renderAlert && renderTerminal, "both renderers registered");

    const colors = [];
    const theme = { fg: (c, t) => { colors.push(c); return `<${c}>${t}</>`; }, bg: (_c, t) => t, bold: (t) => t };
    const alertMessage = {
        customType: "bg-task-alert",
        content: "bg-task alert (x2):\n[watch] critical stalled: no output\n  paths: /a.log\n[watch] warn slow: x",
        display: true,
        details: { alerts: [{ taskId: "t1", taskName: "watch", code: "stalled", sev: "critical", msg: "no output", paths: ["/a.log"], repeat: 1 }, { taskId: "t1", taskName: "watch", code: "slow", sev: "warn", msg: "x", repeat: 1 }] },
    };
    const collapsed = renderAlert(alertMessage, { expanded: false, outputPad: 1 }, theme);
    const lines = collapsed.render(120);
    assert.equal(lines.filter((l) => l.trim()).length, 1, "collapsed = one line");
    assert.match(lines.join("\n"), /<error>bg-task alert<\/> \[watch\] critical stalled: no output<muted> \(\+1 more\)<\/>/);
    assert.ok(colors.includes("error"), "critical → error color");
    const expanded = renderAlert(alertMessage, { expanded: true, outputPad: 1 }, theme).render(120).join("\n");
    assert.match(expanded, /\[watch\] warn slow: x/);
    assert.match(expanded, /paths: \/a\.log/);

    colors.length = 0;
    const done = renderTerminal({ customType: "bg-task-terminal", content: "bg-task terminal: t1 done\npaths: /p", details: { task_id: "t1", status: "done" } }, { expanded: false, outputPad: 1 }, theme).render(120).join("\n");
    assert.match(done, /<success>bg-task terminal<\/> t1 <success>done<\/>/);
    const err = renderTerminal({ customType: "bg-task-terminal", content: "bg-task terminal: t2 error\nerror: ReferenceError: foo", details: { task_id: "t2", name: "watch", status: "error" } }, { expanded: false, outputPad: 1 }, theme).render(120).join("\n");
    assert.match(err, /<error>bg-task terminal<\/> watch \(t2\) <error>error<\/>: ReferenceError: foo/);
});

test.after(() => cleanupStubDir());
