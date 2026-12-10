// 验证开头自标签暗中修正(2026-12-08 拥抱+修正策略):
// - 消息开头的自标签号码错 → 对齐到真实 ref,形态归一为自闭合属性式
// - 围栏引文天然免疫(正则锚定文本开头);正文其余位置的标签一律不管
// - 注入端对落盘标签就地改写为当前 ref,无标签则前置注入
// 与 index.ts 手工同步(index.ts 无导出;正则字面量需逐字复制)
import { test } from "node:test";
import assert from "node:assert/strict";

const ID_TAG_PREFIX = `<msg-ref id=`;
const ID_TAG_SUFFIX = `/>`;

const LEADING_TAG_RE =
	/^\s*<msg-ref(?:\s+id\s*=\s*["']?m\d{1,5}["']?\s*\/?\s*|[^<>]*?)>(?:\s*m\d{1,5})?(?:\s*<\/msg-ref>)?/i;

const fixLeadingTag = (text, ref) => {
	const m = LEADING_TAG_RE.exec(text);
	if (!m) return text;
	return `${ID_TAG_PREFIX}${ref}${ID_TAG_SUFFIX}` + text.slice(m[0].length);
};

const injectTag = (text, ref) => {
	const m = LEADING_TAG_RE.exec(text);
	return m
		? `${ID_TAG_PREFIX}${ref}${ID_TAG_SUFFIX}` + text.slice(m[0].length)
		: `${ID_TAG_PREFIX}${ref}${ID_TAG_SUFFIX}` + (text.startsWith("\n") ? text : "\n" + text);
};

test("号码错 → 暗中对齐到真实 ref", () => {
	assert.equal(fixLeadingTag("<msg-ref id=m00019/>正文", "m00020"), "<msg-ref id=m00020/>正文");
});

test("号码已对且形态规范 → 原样(handler 零改动路径)", () => {
	const t = "<msg-ref id=m00020/>正文";
	assert.equal(fixLeadingTag(t, "m00020"), t);
});

test("形态归一:引号/空格/无自闭合/大小写/未补零都收敛到规范形态", () => {
	assert.equal(fixLeadingTag('<msg-ref id="m5" /> hi', "m00020"), "<msg-ref id=m00020/> hi");
	assert.equal(fixLeadingTag("<msg-ref id='m5'>hi", "m00020"), "<msg-ref id=m00020/>hi");
	assert.equal(fixLeadingTag("<MSG-REF ID=M1/>x", "m00002"), "<msg-ref id=m00002/>x");
	assert.equal(fixLeadingTag("<msg-ref id=m1 >x", "m00020"), "<msg-ref id=m00020/>x");
});

test("旧配对式开头 → 对齐(存量格式回声收敛)", () => {
	assert.equal(fixLeadingTag("<msg-ref>m00502</msg-ref>x", "m00020"), "<msg-ref id=m00020/>x");
});

test("紧邻裸 ref 吞并(自标签+回声号码)", () => {
	assert.equal(fixLeadingTag("<msg-ref id=m1/>m00502x", "m00020"), "<msg-ref id=m00020/>x");
});

test("前导空白消费;纯标签消息保留(修正后)", () => {
	assert.equal(fixLeadingTag("\n  <msg-ref id=m1/>body", "m00020"), "<msg-ref id=m00020/>body");
	assert.equal(fixLeadingTag("<msg-ref id=m7/>", "m00020"), "<msg-ref id=m00020/>");
});

test("正文中间标签不管(拥抱+不管,用户裁定 2026-12-08)", () => {
	const t = "前文 <msg-ref id=m999/> 后文";
	assert.equal(fixLeadingTag(t, "m00020"), t);
});

test("围栏/行内引文天然免疫:标签不在开头就匹配不到", () => {
	const fenced = "```\n<msg-ref id=m5/>\n```\n尾";
	assert.equal(fixLeadingTag(fenced, "m00020"), fenced);
	const quoted = "`<msg-ref id=m5/>` 正文";
	assert.equal(fixLeadingTag(quoted, "m00020"), quoted);
});

test("非标签/裸 ref 开头不管", () => {
	assert.equal(fixLeadingTag("<msgref>x", "m00020"), "<msgref>x");
	assert.equal(fixLeadingTag("m00502 开头裸 ref", "m00020"), "m00502 开头裸 ref");
});

test("注入:落盘标签过期 → 就地改写为当前 ref", () => {
	assert.equal(injectTag("<msg-ref id=m00003/>old body", "m00020"), "<msg-ref id=m00020/>old body");
});

test("注入:无标签 → 前置(非 \\n 开头补 \\n)", () => {
	assert.equal(injectTag("正文", "m00020"), "<msg-ref id=m00020/>\n正文");
	assert.equal(injectTag("\n正文", "m00020"), "<msg-ref id=m00020/>\n正文");
});
