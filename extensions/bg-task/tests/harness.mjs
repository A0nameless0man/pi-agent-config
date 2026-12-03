/**
 * bg-task 测试公共装载器
 *
 * 各 *.test.mjs 由 `node --test` 各自独立进程运行,node:test 默认一文件一进程,
 * 故本文件的模块级状态(stub 记录、注册表 Symbol)互不串扰。
 *
 * 装载方式与生产一致:jiti 直接转译 index.ts,typebox / @earendil-works/pi-tui
 * 从 pi 安装树解析(pi 的扩展装载器对这两个包做了同样的 alias)。sandbox-host.js
 * 默认换成 stub:runTaskSandbox 变为可注入的 sandboxImpl(缺省 no-op → 任务记录
 * 保持 running),persistTaskRecord 记录调用,taskRecordPath 返回假路径——单元测试
 * 不写 ~/.pi/agent/.bg-task/。需要真实沙箱宿主的测试(sandbox-host.test.mjs)
 * 用 loadRealSandboxHost() 不走 stub。
 *
 * PI_PKG 解析顺序:全局 npm 安装 → 本机 pi 托管安装(版本号降序)——
 * 两类安装形态并存,Windows 本机只有托管安装(全局骨架无 node_modules)。
 */

import { mkdtempSync, writeFileSync, rmSync, mkdirSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const PI_INSTALL_ROOT = "C:/Users/hugua/.pi/agent/install/releases";

export function resolvePiPkg() {
    const candidates = [
        path.join("C:/Users/hugua/AppData/Roaming/npm/node_modules/@earendil-works/pi-coding-agent/package.json"),
        ...readdirSync(PI_INSTALL_ROOT)
            .filter((d) => existsSync(path.join(PI_INSTALL_ROOT, d, "node_modules/@earendil-works/pi-coding-agent/package.json")))
            .sort()
            .reverse()
            .map((d) => path.join(PI_INSTALL_ROOT, d, "node_modules/@earendil-works/pi-coding-agent/package.json")),
    ];
    for (const c of candidates) {
        try {
            createRequire(c).resolve("jiti");
            return c;
        } catch { /* 该安装无 jiti(如空壳全局包),试下一个 */ }
    }
    throw new Error("no pi-coding-agent install with jiti found");
}

export const PI_PKG = resolvePiPkg();
/** pi 的 dist/cli.js:sandbox-host 的 resolveCodemodeEntry() 以 process.argv[1] 锚定安装树,真实宿主测试把它设到这里 */
export const PI_DIST_CLI = path.join(path.dirname(PI_PKG), "dist", "cli.js");
const { createJiti } = createRequire(PI_PKG)("jiti");

const INDEX_URL = new URL("../index.ts", import.meta.url).href;
const SANDBOX_HOST_URL = new URL("../sandbox-host.ts", import.meta.url).href;
const BOUNDED_TEXT_URL = new URL("../bounded-text.ts", import.meta.url).href;

// --- sandbox-host stub ---

/** stub 的可观察/可注入状态(经 globalThis 交给 stub 模块) */
export const stubState = {
    /** persistTaskRecord 收到的 record 列表 */
    persisted: [],
    /** (record, script, hooks, deps) => void | Promise<void>;null = no-op(任务保持 running) */
    sandboxImpl: null,
};
globalThis.__bgtStubState__ = stubState;

export const stubDir = mkdtempSync(path.join(tmpdir(), "bgtask-test-"));
mkdirSync(path.join(stubDir, "stub"), { recursive: true });
const stubHost = path.join(stubDir, "stub", "sandbox-host.js");
writeFileSync(
    stubHost,
    `const stubState = globalThis.__bgtStubState__;
// 与真实 runTaskSandbox 一致:脚本原稿挂到 record(失败摘要的 script_head 取自此)
export async function runTaskSandbox(record, script, hooks, deps) {
    record.script = script;
    if (stubState.sandboxImpl) return stubState.sandboxImpl(record, script, hooks, deps);
}
export function persistTaskRecord(record) { stubState.persisted.push(record); }
export function taskRecordPath(id) { return "/fake/.bg-task/" + id + ".json"; }
`,
);

function jitiAliases({ stubHost: useStub }) {
    const req = createRequire(PI_PKG);
    const alias = {
        typebox: req.resolve("typebox"),
        "@earendil-works/pi-tui": req.resolve("@earendil-works/pi-tui"),
    };
    if (useStub) alias["./sandbox-host.js"] = stubHost;
    return alias;
}

let extensionPromise;
/** 装载扩展工厂(每进程一次;jiti 转译 index.ts 需 1-3s) */
export function loadExtension() {
    extensionPromise ??= (async () => {
        const jiti = createJiti(import.meta.url, { alias: jitiAliases({ stubHost: true }) });
        const mod = await jiti.import(INDEX_URL);
        return mod.default;
    })();
    return extensionPromise;
}

export async function loadRealSandboxHost() {
    const jiti = createJiti(import.meta.url, { alias: jitiAliases({ stubHost: false }) });
    return jiti.import(SANDBOX_HOST_URL);
}

export async function loadBoundedText() {
    const jiti = createJiti(import.meta.url, { alias: jitiAliases({ stubHost: true }) });
    return jiti.import(BOUNDED_TEXT_URL);
}

// --- 最小 pi mock ---

export function makeMockPi() {
    const eventHandlers = new Map();
    const listeners = []; // pi.on 的生命周期事件
    const tools = new Map();
    const renderers = new Map();
    const sentMessages = [];
    const pi = {
        /** (message, options) => void;设置后替换默认的"记录并成功",可抛错模拟发送失败 */
        sendMessageImpl: null,
        registerTool(def) {
            tools.set(def.name, def);
        },
        registerMessageRenderer(customType, renderer) {
            renderers.set(customType, renderer);
        },
        on(event, handler) {
            listeners.push({ event, handler });
            return () => {};
        },
        events: {
            on(channel, handler) {
                if (!eventHandlers.has(channel)) eventHandlers.set(channel, new Set());
                eventHandlers.get(channel).add(handler);
                return () => eventHandlers.get(channel)?.delete(handler);
            },
            emit(channel, data) {
                for (const h of eventHandlers.get(channel) ?? []) h(data);
            },
        },
        sendMessage(message, options) {
            if (pi.sendMessageImpl) return pi.sendMessageImpl(message, options);
            sentMessages.push({ message, options });
        },
    };
    return {
        pi,
        tools,
        renderers,
        listeners,
        sentMessages,
        /** 触发 pi.on 注册的事件处理器;返回全部处理器的返回值(含 Promise,可 await shutdown 这类异步 handler) */
        fire(event, arg, ctx) {
            return Promise.all(listeners.filter((l) => l.event === event).map((l) => l.handler(arg, ctx)));
        },
    };
}

let sidCounter = 0;

/**
 * 一个测试会话:同一 sid 的 ctx 工厂(start/join/status 必须用同一会话的 ctx)。
 * state.idle 可在测试中切换以模拟 mid-turn / idle。
 */
export function makeSession({ idle = true, hasUI = false } = {}) {
    const sid = `sess-test-${++sidCounter}`;
    const state = { idle };
    const statusCalls = [];
    const makeCtx = () => ({
        cwd: stubDir,
        hasUI,
        ui: { setStatus: (key, text) => statusCalls.push([key, text]) },
        isIdle: () => state.idle,
        sessionManager: { getSessionId: () => sid },
    });
    return { sid, state, statusCalls, makeCtx };
}

/** 渲染器测试用的最小 Theme:不着色,原样返回 */
export function fakeTheme() {
    return { fg: (_c, t) => t, bg: (_c, t) => t, bold: (t) => t };
}

/**
 * 装载一个干净扩展实例 + 一个新会话。返回五个工具的 execute 与 mock 句柄。
 * sandboxImpl 传给 stub 的 runTaskSandbox(见 stubState)。
 */
export async function setup({ idle = true, hasUI = false, sandboxImpl = null } = {}) {
    const ext = await loadExtension();
    stubState.sandboxImpl = sandboxImpl;
    stubState.persisted.length = 0;
    const m = makeMockPi();
    ext(m.pi);
    const session = makeSession({ idle, hasUI });
    const tool = (name) => {
        const def = m.tools.get(name);
        if (!def) throw new Error(`${name} must be registered`);
        return def.execute;
    };
    return {
        m,
        session,
        makeCtx: session.makeCtx,
        start: tool("bg_task_start"),
        join: tool("bg_task_join"),
        status: tool("bg_task_status"),
        send: tool("bg_task_send"),
        cancel: tool("bg_task_cancel"),
    };
}

export async function startOneRunningTask(start, ctx, script = "void 0") {
    const res = await start("tc1", { script }, undefined, undefined, ctx);
    return res.details.task_id;
}

export function cleanupStubDir() {
    try {
        rmSync(stubDir, { recursive: true, force: true });
    } catch { /* Windows 句柄延迟,忽略 */ }
}
