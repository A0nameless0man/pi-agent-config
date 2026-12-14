// 验证开头自标签暗中修正(2026-12-08 拥抱+修正策略;2026-12-14 起标签为 hash 式 `# mNNNNN`):
// - 消息开头的自标签号码错 → 对齐到真实 ref,形态归一为 hash 式
// - 旧 XML 形态仍识别(存量落盘自标签迁移),统一改写为 hash 式
// - hash 形态要求整 5 位数字:短号(# m5)与正文标题(# M3 螺栓)不误伤
// - 标签与正文同行时归一为换行分隔(hash 形态是 markdown 标题,不换行会并进标题行)
// - 围栏引文天然免疫(正则锚定文本开头);正文其余位置的标签一律不管
// - 注入端对落盘标签就地改写为当前 ref,无标签则前置注入
// (user/toolResult 只前置不改写的角色区分在 index.ts injectIdTag 内,本文件不覆盖)
// 与 index.ts 手工同步(index.ts 无导出;正则需逐字复制)
import { test } from "node:test";
import assert from "node:assert/strict";

const makeTag = (ref) => `# ${ref}`;

const LEADING_TAG_RE = new RegExp(
	"^\\s*(?:" +
		"#{1,6}\\s*[mM]\\d{5}(?!\\w)[ \\t]?(?:[ \\t]*[mM]\\d{5}(?!\\w))?" +
		"|" +
		'<msg-ref(?:\\s+id\\s*=\\s*["\']?[mM]\\d{1,5}["\']?\\s*/?\\s*|[^<>]*?)>(?:\\s*[mM]\\d{1,5})?(?:\\s*</msg-ref>)?' +
	")",
	"i",
);

const rewriteLeadingTag = (text, tag) => {
	const m = LEADING_TAG_RE.exec(text);
	if (!m) return null;
	const rest = text.slice(m[0].length).replace(/^[ \t]+/, "");
	return tag + (rest && !rest.startsWith("\n") ? "\n" : "") + rest;
};

const fixLeadingTag = (text, ref) => rewriteLeadingTag(text, makeTag(ref)) ?? text;

const injectTag = (text, ref) => {
	const rewritten = rewriteLeadingTag(text, makeTag(ref));
	return rewritten !== null ? rewritten : makeTag(ref) + (text.startsWith("\n") ? text : "\n" + text);
};

// ---- hash 式(现行形态)----

test("hash:号码错 → 暗中对齐到真实 ref", () => {
	assert.equal(fixLeadingTag("# m00019\n正文", "m00020"), "# m00020\n正文");
});

test("hash:号码已对且换行规范 → 原样(handler 零改动路径)", () => {
	const t = "# m00020\n正文";
	assert.equal(fixLeadingTag(t, "m00020"), t);
});

test("hash:同行正文归一为换行分隔(不把正文并进标题行)", () => {
	assert.equal(fixLeadingTag("# m00020 正文", "m00020"), "# m00020\n正文");
});

test("hash:形态变体收敛(无空格/多井号/大写 M/未补零)", () => {
	assert.equal(fixLeadingTag("#m00019 x", "m00020"), "# m00020\nx");
	assert.equal(fixLeadingTag("## m00019 x", "m00020"), "# m00020\nx");
	assert.equal(fixLeadingTag("# M00019 x", "m00020"), "# m00020\nx");
});

test("hash:紧邻裸 ref 吞并(自标签+回声号码)", () => {
	assert.equal(fixLeadingTag("# m00019 m00020 正文", "m00020"), "# m00020\n正文");
});

test("hash:短号/六位不认——防误伤正文标题与长数字", () => {
	assert.equal(fixLeadingTag("# M3 螺栓扭矩", "m00020"), "# M3 螺栓扭矩");
	assert.equal(fixLeadingTag("# m5 笔记", "m00020"), "# m5 笔记");
	assert.equal(fixLeadingTag("# m19 x", "m00020"), "# m19 x");
	assert.equal(fixLeadingTag("# m000195 六位", "m00020"), "# m000195 六位");
	assert.equal(fixLeadingTag("#m00019body 粘连", "m00020"), "#m00019body 粘连");
});

test("hash:前导空白消费;纯标记消息保留(修正后)", () => {
	assert.equal(fixLeadingTag("\n  # m00019 body", "m00020"), "# m00020\nbody");
	assert.equal(fixLeadingTag("# m00020", "m00020"), "# m00020");
});

// ---- 旧 XML 形态(迁移防御:存量落盘自标签就地迁移为 hash 式)----

test("XML:号码错 → 对齐并迁移为 hash 式", () => {
	assert.equal(fixLeadingTag("<msg-ref id=m00019/>正文", "m00020"), "# m00020\n正文");
});

test("XML:引号/空格/无自闭合/大小写/未补零都迁移收敛", () => {
	assert.equal(fixLeadingTag('<msg-ref id="m5" /> hi', "m00020"), "# m00020\nhi");
	assert.equal(fixLeadingTag("<msg-ref id='m5'>hi", "m00020"), "# m00020\nhi");
	assert.equal(fixLeadingTag("<MSG-REF ID=M1/>x", "m00002"), "# m00002\nx");
	assert.equal(fixLeadingTag("<msg-ref id=m1 >x", "m00020"), "# m00020\nx");
});

test("XML:旧配对式开头 → 迁移(存量格式回声收敛)", () => {
	assert.equal(fixLeadingTag("<msg-ref>m00502</msg-ref>x", "m00020"), "# m00020\nx");
});

test("XML:紧邻裸 ref 吞并(自标签+回声号码)", () => {
	assert.equal(fixLeadingTag("<msg-ref id=m1/>m00502x", "m00020"), "# m00020\nx");
});

// ---- 拥抱+不管边界 ----

test("正文中间标签不管(XML/hash 都是)", () => {
	const t1 = "前文 <msg-ref id=m999/> 后文";
	assert.equal(fixLeadingTag(t1, "m00020"), t1);
	const t2 = "前文 # m000999 后文";
	assert.equal(fixLeadingTag(t2, "m00020"), t2);
});

test("围栏/行内引文天然免疫:标签不在开头就匹配不到", () => {
	const fenced = "```\n# m00005\n<msg-ref id=m5/>\n```\n尾";
	assert.equal(fixLeadingTag(fenced, "m00020"), fenced);
	const quoted = "`# m00005` `<msg-ref id=m5/>` 正文";
	assert.equal(fixLeadingTag(quoted, "m00020"), quoted);
});

test("非标签/裸 ref/井号标题开头不管", () => {
	assert.equal(fixLeadingTag("<msgref>x", "m00020"), "<msgref>x");
	assert.equal(fixLeadingTag("m00020 开头裸 ref", "m00020"), "m00020 开头裸 ref");
	assert.equal(fixLeadingTag("# 普通标题\n正文", "m00020"), "# 普通标题\n正文");
});

// ---- 注入端 ----

test("注入:落盘 hash 标签过期 → 就地改写为当前 ref", () => {
	assert.equal(injectTag("# m00003\nold body", "m00020"), "# m00020\nold body");
});

test("注入:落盘 XML 标签 → 迁移为 hash 式", () => {
	assert.equal(injectTag("<msg-ref id=m00003/>old body", "m00020"), "# m00020\nold body");
});

test("注入:无标签 → 前置(非 \\n 开头补 \\n)", () => {
	assert.equal(injectTag("正文", "m00020"), "# m00020\n正文");
	assert.equal(injectTag("\n正文", "m00020"), "# m00020\n正文");
});
