/**
 * bounded-text.ts 的单元测试(出沙箱数据的字节有界截断,UTF-8 边界安全)
 *
 * 运行方式(仓库根):
 *   node --test "extensions/bg-task/tests/*.test.mjs"
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { loadBoundedText, cleanupStubDir } from "./harness.mjs";

const bt = await loadBoundedText();
const { utf8ByteLength, truncateUtf8End, utf8Tail, truncateUtf8Middle, serializeBounded } = bt;

const containsReplacementChar = (s) => s.includes("\uFFFD");

test("utf8ByteLength 按字节而非字符计数", () => {
    assert.equal(utf8ByteLength("abc"), 3);
    assert.equal(utf8ByteLength("汉字"), 6); // 每字 3 字节
    assert.equal(utf8ByteLength("😀"), 4);
});

test("truncateUtf8End 末尾截断回退到序列边界,不产生 U+FFFD", () => {
    // 7 字节预算落在第 3 个"汉"(3 字节)中间 → 回退到 6 字节 = 两个汉字
    const out = truncateUtf8End("汉字汉字汉", 7);
    assert.equal(out, "汉字");
    assert.equal(utf8ByteLength(out), 6);
    assert.ok(!containsReplacementChar(out));
    // 切点恰在边界(6)时不用回退
    assert.equal(truncateUtf8End("汉字汉字汉", 6), "汉字");
    // 预算足够原样返回;预算 ≤ 0 返回空
    assert.equal(truncateUtf8End("汉字", 100), "汉字");
    assert.equal(truncateUtf8End("汉字", 0), "");
});

test("truncateUtf8End 覆盖 2/3/4 字节序列", () => {
    // é = 2 字节,汉 = 3 字节,😀 = 4 字节;每个预算都不切开序列
    const s = "é汉😀x";
    for (let budget = 0; budget <= utf8ByteLength(s); budget++) {
        const out = truncateUtf8End(s, budget);
        assert.ok(!containsReplacementChar(out), `budget ${budget} split a sequence: ${JSON.stringify(out)}`);
        assert.ok(s.startsWith(out), `budget ${budget} must be a prefix`);
    }
});

test("utf8Tail 尾部窗口跳过起始端的 continuation byte", () => {
    // 取最后 4 字节:落在"汉字汉"(9 字节)中 → 起点跳到第 3 个"汉",得到 "汉x"
    const out = utf8Tail("汉字汉字汉x", 4);
    assert.equal(out, "汉x");
    assert.ok(!containsReplacementChar(out));
    // 每个预算都是原串的后缀且不含 U+FFFD
    const s = "aé汉😀x";
    for (let budget = 0; budget <= utf8ByteLength(s); budget++) {
        const out2 = utf8Tail(s, budget);
        assert.ok(!containsReplacementChar(out2), `budget ${budget}: ${JSON.stringify(out2)}`);
        assert.ok(s.endsWith(out2), `budget ${budget} must be a suffix`);
    }
    assert.equal(utf8Tail("abc", 100), "abc");
    assert.equal(utf8Tail("abc", 0), "");
});

test("truncateUtf8Middle 保头尾、插标记、头尾都不切断序列", () => {
    const s = "A".repeat(100) + "汉".repeat(100) + "B".repeat(100);
    const { text, truncated } = truncateUtf8Middle(s, 300);
    assert.equal(truncated, true);
    assert.ok(text.startsWith("A".repeat(100) + "汉".repeat(26)), "head = 60% of budget (180 bytes → 100 A + 26 汉)");
    assert.ok(text.endsWith("汉".repeat(6) + "B".repeat(100)), "tail = 40% of budget (120 bytes → 6 汉 + 100 B)");
    assert.match(text, /\.\.\. \[truncated 200 bytes\] \.\.\./); // 500 - 300
    assert.ok(!containsReplacementChar(text));
    // 不超限:原样返回且 truncated=false
    const ok = truncateUtf8Middle("汉字", 100);
    assert.deepEqual(ok, { text: "汉字", truncated: false });
});

test("serializeBounded 对任意值有界,循环引用不抛错", () => {
    const big = { k: "汉".repeat(10_000) };
    const r = serializeBounded(big, 2048);
    assert.equal(r.truncated, true);
    assert.ok(utf8ByteLength(r.text) < 2048 + 100, "marker excluded from budget but bounded");
    assert.ok(!containsReplacementChar(r.text));
    const small = serializeBounded({ a: 1, b: [null, "x"] }, 2048);
    assert.deepEqual(small, { text: '{"a":1,"b":[null,"x"]}', truncated: false });
    assert.equal(serializeBounded(undefined, 10).text, "undefined");
    const cyc = {};
    cyc.self = cyc;
    const c = serializeBounded(cyc, 100);
    assert.equal(c.truncated, false);
    assert.match(c.text, /object/); // String(value) 回退
});

test.after(() => cleanupStubDir());
