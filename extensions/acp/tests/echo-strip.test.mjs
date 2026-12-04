// 验证 ECHO_TAG_RE_SRC 覆盖新的自闭合 id 属性式标签 + 旧配对式 + 紧邻裸 ref
// (2026-12-03 标签格式切换的回归测试)
import { test } from "node:test";
import assert from "node:assert/strict";

// 与 index.ts 保持一致(手工同步;index.ts 无导出,此处复制源串)
const ECHO_TAG_RE_SRC = "(?:m\\d{1,5}\\s*)?</?msg-ref(?:\\s[^<>]*)?>(?:\\s*m\\d{1,5})?";
const PURE_REF_RE = "^(\\s*m\\d{1,5})+\\s*$";
const re = () => new RegExp(ECHO_TAG_RE_SRC, "gi");
const strip = (t) => t.replace(re(), "").replace(/\n{3,}/g, "\n\n");
const isPureRef = (t) => new RegExp(PURE_REF_RE).test(t);

test("新格式:自闭合 id 属性式整段剥离,ref 不残留", () => {
	assert.equal(strip("前文<msg-ref id=m00502/>后文"), "前文后文");
	assert.equal(strip("<msg-ref id=m00502/>正文"), "正文");
});

test("新格式变体:带引号属性、属性后空格", () => {
	assert.equal(strip('<msg-ref id="m00502"/>x'), "x");
	assert.equal(strip("<msg-ref id='m00502' />x"), "x");
	assert.equal(strip("<msg-ref id=m00502 >x"), "x");
});

test("旧格式:配对式仍被覆盖(存量 transcript 历史回声防御)", () => {
	assert.equal(strip("<msg-ref>m00502</msg-ref>正文"), "正文");
	assert.equal(strip("m00502<msg-ref>x"), "x");
	assert.equal(strip("<msg-ref> m00502 尾部"), " 尾部");
});

test("合法内容不误伤:普通文本、代码里的尖括号、窗口外裸 ref", () => {
	assert.equal(strip("讨论 m00100 这个 ref"), "讨论 m00100 这个 ref");
	assert.equal(strip("a < b and c > d"), "a < b and c > d");
	assert.equal(strip("Array<string> 类型"), "Array<string> 类型");
});

test("大小写不敏感", () => {
	assert.equal(strip("<MSG-REF id=m00502/>x"), "x");
});

test("纯回声判定:整块只剩裸 ref(多个、夹空白均可)→ 静默替换不提醒", () => {
	assert.ok(isPureRef("m00502"));
	assert.ok(isPureRef("  m00502  "));
	assert.ok(isPureRef("m00502 m00503"));
	assert.ok(isPureRef("\nm00502\n"));
});

test("纯回声判定:混入真实内容/标点/空串不判定", () => {
	assert.ok(!isPureRef("你好 m00502"));
	assert.ok(!isPureRef("m00502。"));
	assert.ok(!isPureRef(""));
});
