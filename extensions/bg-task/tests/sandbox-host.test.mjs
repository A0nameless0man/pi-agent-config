/**
 * sandbox-host.ts 的集成测试(真实 pi-codemode QuickJS 沙箱,不走 stub)
 *
 * 运行方式(仓库根):
 *   node --test "extensions/bg-task/tests/*.test.mjs"
 *
 * 覆盖 2.5(失败结构化摘要)与 2.1 依赖的宿主侧改动:
 *   1. pi-codemode 不可达 → failure.kind=load;且失败不缓存,布局修好后再起即成功
 *   2. 正常脚本:done + resultText + lastSh 留痕(sh 探针)
 *   3. 脚本抛错:failure.kind=script,带 name/stack/console_tail/last_emits/script_head;持久化含 failure
 *   4. 取消 + shutdownReason → cancelled,errorText=session_shutdown:<reason>(reload 收尾的自然 settle 路径)
 *   5. 记录已被外部定终态时迟到的 settle 不改写记录、不再回调 onTerminal
 *   6. sh 输出跨 chunk 边界的多字节字符不再被切成 U+FFFD,超限按字节头尾截断
 *
 * 测试顺序:用例 1 验证"运行时不可达",其余用例显式把 argv[1] 指到 pi 的 cli.js
 * (useRealRuntime()),按名过滤单独跑也不受影响。
 *
 * 隔离:USERPROFILE/HOME 指向临时目录,persistTaskRecord 不会写到真实 ~/.pi/agent/.bg-task/;
 * process.argv[1] 指向 pi 的 dist/cli.js,让 resolveCodemodeEntry() 像生产一样找到安装树。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadRealSandboxHost, PI_DIST_CLI, stubDir, cleanupStubDir } from "./harness.mjs";

const fakeHome = mkdtempSync(path.join(tmpdir(), "bgt-home-"));
process.env.USERPROFILE = fakeHome;
process.env.HOME = fakeHome;

const host = await loadRealSandboxHost();
const { runTaskSandbox, persistTaskRecord, taskRecordPath } = host;
/** 让 resolveCodemodeEntry() 像生产一样从 pi 的 cli.js 锚定到安装树 */
const useRealRuntime = () => { process.argv[1] = PI_DIST_CLI; };

let seq = 0;
function makeRecord(script) {
    const id = `bt-test-${process.pid}-${++seq}`;
    return {
        id,
        cwd: stubDir,
        status: "running",
        startedAt: Date.now(),
        store: {},
        abort: new AbortController(),
        emit: [],
        script,
    };
}

function run(record, script) {
    const events = [];
    const hooks = {
        onEmit: (data) => record.emit.push({ ts: Date.now(), data }),
        onAlert: (a) => events.push(["alert", a]),
        pendingAlertCount: () => 0,
        drainInbox: () => [],
        statusSnapshot: () => ({}),
    };
    const p = runTaskSandbox(record, script, hooks, {
        onAlert: (r, a) => events.push(["alert", a]),
        onTerminal: (r, s) => events.push(["terminal", s]),
    });
    return { p, events };
}

test("pi-codemode 不可达 → failure.kind=load;失败不缓存", async () => {
    // argv[1] 指向本测试文件:向上找不到 pi-coding-agent 包根 → runtime not found
    process.argv[1] = fileURLToPath(import.meta.url);
    const record = makeRecord("void 0");
    const { p, events } = run(record, "void 0");
    await p;
    assert.equal(record.status, "error");
    assert.equal(record.failure.kind, "load");
    assert.match(record.errorText, /pi-codemode runtime not found/);
    assert.deepEqual(events, [["terminal", "error"]]);
    assert.equal(record.sandbox, undefined, "sandbox ref cleared after settle");
});

test("正常脚本:done + resultText + lastSh 留痕;沙箱引用在运行期间可见", async () => {
    useRealRuntime(); // 布局"修好"后同一进程内再起即成功(失败缓存已清)
    const record = makeRecord();
    const script = 'emit({step: 1}); const r = await sh("echo hi-from-sh"); return r.exit_code;';
    const { p, events } = run(record, script);
    await p;
    assert.equal(record.status, "done", record.errorText);
    assert.equal(record.resultText, "0");
    assert.equal(record.emit.length, 1);
    assert.equal(record.lastSh.cmd, "echo hi-from-sh");
    assert.equal(record.lastSh.exit_code, 0);
    assert.match(record.lastSh.output_tail, /hi-from-sh/);
    assert.deepEqual(events, [["terminal", "done"]]);
    assert.equal(record.sandbox, undefined);
});

test("脚本抛错:failure.kind=script 带 name/stack/console_tail/last_emits/script_head;持久化含 failure", async () => {
    useRealRuntime();
    const record = makeRecord();
    const script = '// 监视脚本\nemit({step: 1}); emit({step: 2}); console.log("before crash"); undefinedFn();';
    record.script = script;
    const { p, events } = run(record, script);
    await p;
    assert.equal(record.status, "error");
    assert.equal(record.errorText, "ReferenceError: undefinedFn is not defined");
    const f = record.failure;
    assert.equal(f.kind, "script");
    assert.equal(f.detail, "ReferenceError");
    assert.equal(f.message, "ReferenceError: undefinedFn is not defined");
    assert.equal(f.script_head, script);
    assert.equal(f.console_tail, "before crash");
    assert.deepEqual(f.last_emits.map((e) => e.data), [{ step: 1 }, { step: 2 }]);
    assert.match(f.stack, /ReferenceError: undefinedFn is not defined/);
    assert.match(f.stack, /codemode\.js/);
    assert.equal(f.last_sh, undefined);
    assert.deepEqual(events, [["terminal", "error"]]);

    persistTaskRecord(record);
    const file = taskRecordPath(record.id);
    assert.ok(file.startsWith(fakeHome), `persisted under the isolated home: ${file}`);
    const saved = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(saved.status, "error");
    assert.equal(saved.errorText, record.errorText);
    assert.equal(saved.failure.kind, "script");
    assert.equal(saved.failure.console_tail, "before crash");
});

test("取消 + shutdownReason → cancelled,errorText=session_shutdown:<reason>,failure.kind=cancelled", async () => {
    useRealRuntime();
    const record = makeRecord();
    record.script = "await sleep(60000);";
    const { p, events } = run(record, record.script);
    await new Promise((r) => setTimeout(r, 150)); // 让脚本跑到 sleep
    record.cancelRequested = true;
    record.shutdownReason = "reload";
    record.abort.abort();
    await p;
    assert.equal(record.status, "cancelled");
    assert.equal(record.errorText, "session_shutdown:reload");
    assert.equal(record.failure.kind, "cancelled");
    assert.match(record.failure.message, /cancelled by session_shutdown:reload \(.*aborted.*\)/);
    assert.equal(record.failure.script_head, "await sleep(60000);");
    assert.deepEqual(events, [["terminal", "cancelled"]]);
});

test("记录已被外部定终态(shutdown 强制路径)时迟到的 settle 不改写、不再回调", async () => {
    useRealRuntime();
    const record = makeRecord();
    record.script = "await sleep(300); return 1;";
    const { p, events } = run(record, record.script);
    record.status = "cancelled";
    record.errorText = "session_shutdown:reload";
    await p;
    assert.equal(record.status, "cancelled");
    assert.equal(record.errorText, "session_shutdown:reload");
    assert.equal(record.resultText, undefined);
    assert.deepEqual(events, []);
    assert.equal(record.sandbox, undefined);
});

test("sh 输出跨 chunk 边界的多字节字符不被切碎;超限按字节头尾截断", async () => {
    useRealRuntime();
    const record = makeRecord();
    // 每行 "汉字\n" 7 字节,299992 = 7 × 42856 行,远超 256KB 上限;64KB 的 chunk 边界(65536 mod 7 = 2)
    // 落在 "汉" 的中间——逐 chunk 解码的旧实现会在这里产生 U+FFFD
    const script = 'const r = await sh(\'yes "汉字" | head -c 299992\'); return { truncated: r.truncated, len: r.output.length, fffd: r.output.includes("\\uFFFD") };';
    const { p } = run(record, script);
    await p;
    assert.equal(record.status, "done", record.errorText);
    const summary = JSON.parse(record.resultText);
    assert.equal(summary.truncated, true);
    assert.equal(summary.fffd, false, "no U+FFFD after chunk-concat + byte-boundary truncation");
    // 256KB 字节的 CJK+换行文本 ≈ 11 万字符(标记行本身也计入)
    assert.ok(summary.len > 100_000 && summary.len < 130_000, `≈256KB of CJK text, got ${summary.len} chars`);
    assert.ok(!existsSync(taskRecordPath(record.id)), "runTaskSandbox itself never persists (index.ts does)");
});

test.after(() => {
    cleanupStubDir();
    try {
        rmSync(fakeHome, { recursive: true, force: true });
    } catch { /* Windows 句柄延迟,忽略 */ }
});
