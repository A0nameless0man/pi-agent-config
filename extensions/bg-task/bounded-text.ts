/**
 * bounded-text.ts — 出沙箱数据的字节有界工具(纯函数,无依赖)
 *
 * emit/result/console 都是模型自己写的脚本产出,长度不可控;进入模型上下文
 * (bg_task_status 返回体、failure 摘要)前必须按**字节**而非字符截断:字符截断
 * 会切开多字节 UTF-8 序列(一个汉字 3 字节),解码端出现 U+FFFD。这里的所有
 * 截断都回退到序列边界,被截掉的只是完整字符。
 *
 * 独立成模块而非放进 sandbox-host.ts:测试需要直接装载这些函数
 * (sandbox-host 在测试里被 stub 掉),且它们不依赖任何运行时状态。
 */

export interface BoundedText {
    text: string;
    truncated: boolean;
}

export function utf8ByteLength(text: string): number {
    return Buffer.byteLength(text, "utf8");
}

function isContinuationByte(byte: number): boolean {
    return (byte & 0xc0) === 0x80;
}

/** 保留前 maxBytes 字节;切点落在多字节序列内部时回退到该序列的起始字节。 */
export function truncateUtf8End(text: string, maxBytes: number): string {
    if (maxBytes <= 0) return "";
    if (utf8ByteLength(text) <= maxBytes) return text;
    const buf = Buffer.from(text, "utf8");
    let end = maxBytes;
    // buf[end] 是 continuation byte ⟺ 切点落在一个序列内部,回退到它的 lead byte
    while (end > 0 && isContinuationByte(buf[end])) end--;
    return buf.subarray(0, end).toString("utf8");
}

/** 保留最后 maxBytes 字节;窗口起点落在多字节序列内部时跳到下一个序列边界。 */
export function utf8Tail(text: string, maxBytes: number): string {
    if (maxBytes <= 0) return "";
    const buf = Buffer.from(text, "utf8");
    if (buf.length <= maxBytes) return text;
    let start = buf.length - maxBytes;
    while (start < buf.length && isContinuationByte(buf[start])) start++;
    return buf.subarray(start).toString("utf8");
}

const MIDDLE_HEAD_RATIO = 0.6;

/**
 * 中间截断:保留头 60% / 尾 40%,中间插一行标记说明省略了多少字节。
 * 标记本身不计入预算(几十字节,固定上界),调用方按"约 maxBytes"理解。
 * 头尾都保留是因为排错时开头(上下文)和结尾(崩溃点)都有用。
 */
export function truncateUtf8Middle(text: string, maxBytes: number): BoundedText {
    if (maxBytes <= 0) return { text: "", truncated: true };
    const total = utf8ByteLength(text);
    if (total <= maxBytes) return { text, truncated: false };
    const head = Math.floor(maxBytes * MIDDLE_HEAD_RATIO);
    const tail = maxBytes - head;
    const marker = `\n... [truncated ${total - maxBytes} bytes] ...\n`;
    return { text: truncateUtf8End(text, head) + marker + utf8Tail(text, tail), truncated: true };
}

/**
 * 任意值 → 有界文本。JSON.stringify 对 undefined/函数返回 undefined、对循环引用
 * 抛错,这两种情况退回 String();序列化结果超限则截中间。
 */
export function serializeBounded(value: unknown, maxBytes: number): BoundedText {
    let text: string;
    try {
        text = JSON.stringify(value) ?? String(value);
    } catch {
        text = String(value);
    }
    return truncateUtf8Middle(text, maxBytes);
}
