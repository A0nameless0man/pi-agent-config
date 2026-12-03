/**
 * bg_task_status 有界读取的单元测试(出沙箱数据按字节预算进上下文)
 *
 * 运行方式(仓库根):
 *   node --test "extensions/bg-task/tests/*.test.mjs"
 *
 * stub 把 hooks 交给测试,由测试直接往 emit 环形缓冲 / pendingAlerts / store 里灌数据,
 * 验证:
 *   1. 默认 tail 窗口 16KiB:单条超 2KiB 截中间标 truncated,预算用完报 emits_omitted
 *   2. tail=false 取最早的 emit_head
 *   3. max_bytes 可调(下限 1KiB)
 *   4. 截断不切断 UTF-8 序列(emit data 与 result 均无 U+FFFD)
 *   5. alerts_pending / store 同样有界;persisted 仅终态给出;failure 透出
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, startOneRunningTask, cleanupStubDir } from "./harness.mjs";

function captureSandbox(captured) {
    return (record, _script, hooks, deps) => {
        captured.record = record;
        captured.hooks = hooks;
        captured.deps = deps;
    };
}

const bytes = (s) => Buffer.byteLength(s, "utf8");
const REPLACEMENT = "\uFFFD";

test("默认窗口:单条超 2KiB 截中间标 truncated,预算用完报 emits_omitted,返回体有界", async () => {
    const captured = {};
    const { start, status, makeCtx } = await setup({ sandboxImpl: captureSandbox(captured) });
    const taskId = await startOneRunningTask(start, makeCtx());
    for (let i = 0; i < 300; i++) captured.hooks.onEmit({ i, note: "x".repeat(200) });
    captured.hooks.onEmit({ blob: "B".repeat(100_000) }); // 100KB 单条
    assert.equal(captured.record.emit.length, 200); // 环形缓冲 200 条

    const res = await status("tc2", { task_id: taskId }, undefined, undefined, makeCtx());
    assert.ok(bytes(res.content[0].text) < 17 * 1024, `status text must be bounded, got ${bytes(res.content[0].text)}`);
    const tail = res.details.emit_tail;
    assert.ok(tail.length > 1 && tail.length < 200);
    const last = tail[tail.length - 1];
    assert.equal(last.truncated, true);
    assert.equal(typeof last.data, "string");
    assert.match(last.data, /\.\.\. \[truncated \d+ bytes\] \.\.\./);
    assert.ok(bytes(JSON.stringify(last)) <= 2048 + 160, "single item capped at ~2KiB (marker + wrapper excluded)");
    assert.equal(tail[0].data.note.length, 200, "small items pass through structurally");
    assert.equal(res.details.emits_total, 301);
    assert.equal(res.details.emits_dropped, 101);
    assert.ok(res.details.emits_omitted > 0 && res.details.emits_omitted < 200);
    assert.equal(res.details.emits_omitted + tail.length, 200);
    assert.equal(res.details.persisted, undefined, "running task has no persisted path yet");
});

test("tail=false 取最早的 emit_head;max_bytes 可调(下限 1KiB)", async () => {
    const captured = {};
    const { start, status, makeCtx } = await setup({ sandboxImpl: captureSandbox(captured) });
    const taskId = await startOneRunningTask(start, makeCtx());
    for (let i = 0; i < 50; i++) captured.hooks.onEmit({ i, pad: "y".repeat(300) });

    const head = await status("tc2", { task_id: taskId, tail: false, max_bytes: 1024 }, undefined, undefined, makeCtx());
    assert.equal(head.details.emit_head[0].data.i, 0);
    assert.ok(bytes(JSON.stringify(head.details.emit_head)) <= 1024 + 160, "window fits the requested budget");
    assert.equal(head.details.emit_head.length + head.details.emits_omitted, 50);

    const big = await status("tc3", { task_id: taskId, tail: false, max_bytes: 50_000 }, undefined, undefined, makeCtx());
    assert.equal(big.details.emit_head.length, 50);
    assert.equal(big.details.emits_omitted, 0);
    // 超范围参数被钳到 [1024, 51200]
    const clamped = await status("tc4", { task_id: taskId, max_bytes: 1 }, undefined, undefined, makeCtx());
    assert.ok(clamped.details.emit_tail.length > 0, "at least one item even when budget is tiny");
});

test("截断不切断 UTF-8 序列:emit data 与 result 按字节截且无 U+FFFD", async () => {
    const captured = {};
    const { start, status, makeCtx } = await setup({ sandboxImpl: captureSandbox(captured) });
    const taskId = await startOneRunningTask(start, makeCtx());
    captured.hooks.onEmit({ cjk: "汉".repeat(2000) }); // 6000 字节 → 截
    captured.record.resultText = "测试结果".repeat(1000); // 12000 字节

    const res = await status("tc2", { task_id: taskId }, undefined, undefined, makeCtx());
    const item = res.details.emit_tail[0];
    assert.equal(item.truncated, true);
    assert.ok(!item.data.includes(REPLACEMENT), "emit truncation must respect UTF-8 boundaries");
    assert.ok(!res.details.result.includes(REPLACEMENT), "result truncation must respect UTF-8 boundaries");
    assert.ok(bytes(res.details.result) <= 1500);
    assert.ok(!res.content[0].text.includes("\\ufffd"));
});

test("alerts_pending / store 有界;failure 透出;终态后给出 persisted", async () => {
    const captured = {};
    const { start, status, makeCtx } = await setup({ idle: false, sandboxImpl: captureSandbox(captured) });
    const taskId = await startOneRunningTask(start, makeCtx());
    for (let i = 0; i < 30; i++) captured.deps.onAlert(captured.record, { code: `c${i}`, sev: "warn", msg: `m${i}` + "汉".repeat(1000) });
    captured.record.store.big = "z".repeat(10_000);

    let res = await status("tc2", { task_id: taskId }, undefined, undefined, makeCtx());
    assert.equal(res.details.alerts_pending_total, 30);
    assert.equal(res.details.alerts_pending.length, 20);
    assert.equal(res.details.alerts_pending[0].code, "c10"); // 最后 20 条
    assert.ok(res.details.alerts_pending.every((a) => bytes(a.msg) <= 500));
    assert.ok(res.details.alerts_pending.every((a) => !a.msg.includes(REPLACEMENT)));
    assert.equal(typeof res.details.store, "string");
    assert.equal(res.details.store_truncated, true);
    assert.match(res.details.store, /\[truncated/);

    captured.record.status = "error";
    captured.record.errorText = "ReferenceError: foo is not defined";
    captured.record.failure = { kind: "script", message: "ReferenceError: foo is not defined", detail: "ReferenceError", script_head: "void 0" };
    captured.deps.onTerminal(captured.record, "error");
    res = await status("tc3", { task_id: taskId }, undefined, undefined, makeCtx());
    assert.equal(res.details.persisted, `/fake/.bg-task/${taskId}.json`);
    assert.equal(res.details.failure.kind, "script");
    assert.equal(res.details.error, "ReferenceError: foo is not defined");
});

test.after(() => cleanupStubDir());
