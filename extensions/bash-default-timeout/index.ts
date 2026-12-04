/**
 * bash-default-timeout — 为内置 bash 工具补一个默认超时。
 *
 * 背景：pi 的 bash 工具 timeout 参数可选且无默认值（dist/core/tools/bash.js 的
 * resolveTimeoutMs 对 undefined 直接返回 undefined），不带 timeout 的调用会一直
 * 跑到命令自然结束。全局 AGENTS.md 陷阱 11 记录过一次无 timeout 调用挂 6h45m
 * 直到手动中止的事故。本扩展在 tool_call 阶段（extensions.md 明确保证
 * "Mutations to event.input affect the actual tool execution"）注入默认值。
 *
 * 边界：
 * - 只在 timeout === undefined 时注入。显式传了任何值（含更长时长）一律不动；
 *   传了非法值（0/负数/NaN/超上限）也交给工具自身校验报错，不在此静默修正。
 * - 默认值是安全网不是上限：长命令仍按 AGENTS.md 规则显式给 timeout。
 * - codemode 等嵌套 bash 调用同样经过 tool_call 事件（extensions.md Nested calls 节），
 *   因此一并覆盖。用户 `!` bang 命令走 User Bash Events，不经本钩子（有意不覆盖）。
 */

import {
	isToolCallEventType,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";

const DEFAULT_TIMEOUT_SECONDS = 30;

export default function (pi: ExtensionAPI): void {
	pi.on("tool_call", (event) => {
		if (!isToolCallEventType("bash", event)) return;
		if (event.input.timeout === undefined) {
			event.input.timeout = DEFAULT_TIMEOUT_SECONDS;
		}
	});
}
