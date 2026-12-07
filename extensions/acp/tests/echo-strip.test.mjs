// 验证 ECHO_TAG_RE_SRC 覆盖新的自闭合 id 属性式标签 + 旧配对式 + 紧邻裸 ref,
// 以及 code span(反引号/围栏)引用不被剥离(2026-12-07)
import { test } from "node:test";
import assert from "node:assert/strict";

// 与 index.ts 保持一致(手工同步;index.ts 无导出,此处复制源串)
const ECHO_TAG_RE_SRC = "(?:m\\d{1,5}\\s*)?</?msg-ref(?:\\s[^<>]*)?>(?:\\s*m\\d{1,5})?";
const PURE_REF_RE = "^(\\s*m\\d{1,5})+\\s*$";
const ECHO_TAG_RE_GI = new RegExp(ECHO_TAG_RE_SRC, "gi");

function codeSpanRanges(text) {
	const ranges = [];
	const fence = /```[\s\S]*?(?:```|$)/g;
	for (const m of text.matchAll(fence)) ranges.push([m.index, m.index + m[0].length]);
	const masked = text.replace(fence, (s) => "\uE000".repeat(s.length));
	for (const m of masked.matchAll(/`[^`\n]*`/g)) ranges.push([m.index, m.index + m[0].length]);
	ranges.sort((a, b) => a[0] - b[0]);
	return ranges;
}

const strip = (t) => {
	let out = "";
	let pos = 0;
	for (const [s, e] of codeSpanRanges(t)) {
		out += t.slice(pos, s).replace(ECHO_TAG_RE_GI, "").replace(/\n{3,}/g, "\n\n");
		out += t.slice(s, e);
		pos = e;
	}
	out += t.slice(pos).replace(ECHO_TAG_RE_GI, "").replace(/\n{3,}/g, "\n\n");
	return out;
};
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

test("code span 引用不剥离:行内反引号里的标签原样保留(2026-12-07)", () => {
	assert.equal(strip("示例 `<msg-ref id=m00502/>` 保持原样"), "示例 `<msg-ref id=m00502/>` 保持原样");
	assert.equal(strip("写法:`<msg-ref id=mNNNNN/>`"), "写法:`<msg-ref id=mNNNNN/>`");
});

test("code span 引用不剥离:围栏块原样保留", () => {
	const t = "如下:\n```\n<msg-ref id=m00502/>\n```\n后文";
	assert.equal(strip(t), t);
});

test("code span 内外互不影响:span 外的标签仍剥离", () => {
	assert.equal(strip("前<msg-ref id=m00502/>中`<msg-ref id=m00502/>`后"), "前中`<msg-ref id=m00502/>`后");
	assert.equal(strip("`m00502` <msg-ref id=m00503/>尾"), "`m00502` 尾");
});

test("大小写不敏感", () => {
	assert.equal(strip("<MSG-REF id=m00502/>x"), "x");
});

test("纯回声判定:整块只剩裸 ref(多个、夹空白均可)→ 静默替换", () => {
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
