/**
 * llm-dump — 临时调试扩展:把每个 LLM 请求与返回原样落盘(JSONL)。
 *
 * 为什么:排查 thinking/reasoning 参数、payload 组装等请求侧问题时,
 * 需要看到 provider 收到的完整 payload 与归一化后的最终消息,
 * 而不是 pi 日志里的摘要。
 *
 * 记录三类事件(每个 provider 请求一组,seq 配对;重试会重新计数):
 *   request  — before_provider_request:最终发出的完整 payload
 *              (含全部 messages、tools、thinking/effort 参数)
 *   response — after_provider_response:HTTP 状态码 + headers
 *              (含错误响应与重试,因此一个请求可能有多条)
 *   message  — message_end(assistant):归一化后的最终消息
 *              (content、stopReason、usage)
 *
 * 落盘:~/.pi/agent/llm-dump/dump-<时间>-pid<进程>.jsonl(一行一个 JSON 事件)。
 * 每个进程(含子代理)各一份文件,互不干扰。
 * /llmdump          — 查看当前状态与文件路径
 * /llmdump off|on   — 关闭/恢复记录(扩展加载时默认开启)
 */

import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	const dumpDir = join(homedir(), ".pi", "agent", "llm-dump");
	const file = join(
		dumpDir,
		`dump-${new Date().toISOString().replace(/[:.]/g, "-")}-pid${process.pid}.jsonl`,
	);
	let enabled = true;
	let seq = 0;

	const write = (entry: Record<string, unknown>) => {
		if (!enabled) return;
		try {
			mkdirSync(dumpDir, { recursive: true });
			// 同步追加:保证 request/response/message 严格按发生顺序落盘
			appendFileSync(file, JSON.stringify(entry) + "\n", "utf8");
		} catch {
			// 落盘失败不影响正常对话
		}
	};

	pi.on("before_provider_request", (event) => {
		// 重试会再次触发本钩子,seq 自然重新配对到最新一次尝试
		seq += 1;
		write({ ts: Date.now(), seq, type: "request", model: event.payload?.model, payload: event.payload });
	});

	pi.on("after_provider_response", (event) => {
		write({ ts: Date.now(), seq, type: "response", status: event.status, headers: event.headers });
	});

	pi.on("message_end", (event) => {
		if (event.message.role !== "assistant") return;
		write({ ts: Date.now(), seq, type: "message", message: event.message });
	});

	pi.registerCommand("llmdump", {
		description: "LLM 请求/返回落盘开关(llm-dump 扩展)",
		handler: (args, ctx) => {
			const arg = args.trim().toLowerCase();
			if (arg === "off") {
				enabled = false;
				ctx.ui.notify("llm-dump: 已停止记录", "info");
			} else if (arg === "on") {
				enabled = true;
				ctx.ui.notify(`llm-dump: 记录中 → ${file}`, "info");
			} else {
				ctx.ui.notify(
					`llm-dump: ${enabled ? "记录中" : "已停止"}\n${file}`,
					"info",
				);
			}
		},
	});
}
