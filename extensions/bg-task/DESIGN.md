# bg-task 后台任务通道 + watchdog 异步化 — 设计纪要

- 日期:2026-09-30(讨论起于 pi 0.99.1 升级当日;同日重开宿主运行时选型并新增 §3.5)
- 2026-12-03:对照 pi-background-tasks 2.6.12 的对比分析,补齐七项工程细节——§3.3 任务生命周期(session_shutdown 收尾)、§3.6 终态通知与渲染器、§3.7 告警送达语义、§3.8 status 有界读取、§3.9 失败摘要、§3.10 prompt 纪律、§3.11 footer 状态条
- 状态:主体定稿待实现;§2-1 宿主运行时(bash/codemode/双栈)待用户定案;尚未写任何代码
- 目标产物:`extensions/bg-task/`(新扩展)+ `skills/watchdog/scripts/watchdog.sh` 增加 `--emit jsonl` 传输模式

## 1. 背景与动机

本机(Windows 主力机)pi 已于 2026-09-30 从 0.87.1 升级到 0.99.1,冒烟全过(见 OpenViking 事件记忆)。0.99 引入 codemode(MCP + QuickJS 脚本调用工具)、工具编排 API(`exposure` 分级、`ctx.executeTool`、`prepareLoadout`)以及 SDK 层的 `AgentSession.steer()/followUp()`。

讨论始于"watchdog skill 能否改写为 codemode 实现"。起初否决(理由令日已三处崩塌,见 §2-1),但讨论收敛出一个关键原语:**带事件通道的后台任务**——任务能在单次工具调用之外存活,能向 agent 发消息,能被 agent 取消。基于这个原语,watchdog 可以从"阻塞式 bash loop"重构为"事件驱动的后台监视",多实验批量场景下的编排也随之大幅简化。2026-09-30 核实 CodemodeSandbox 可宿主化(§3.5)后,codemode 作为 guest 运行时重新入围。

## 2. 决策清单(2026-09-30 定案)

1. **宿主运行时:异步 codemode 单栈(用户 2026-09-30 定案)**——watchdog 一并改写为 bg-task 消费者(§4),理由:可移植性。原否决理由当日已逐条证伪(沙箱 timeoutMs:Infinity 官方支持;sleep 可由宿主工具提供;"30min tool call 终止"实为 GLLA,§5.3.1)。技术细节见 §3.5。
2. **采用"通道与运行时分离"的架构**:底层原语是后台任务通道(扩展实现);codemeode 沙箱是当前唯一 guest 运行时,但通道协议对 guest 透明,未来加新 guest 不动核心。
3. ~~watchdog.sh 引擎不动只换传输层~~ **已反转(2026-09-30)**:watchdog 改写为 bg-task 消费者,bash 引擎退役,重定位见 §4。业务假设:pi 可靠、agent 不猝死,不为 pi 崩溃做工程。
4. **告警双严重度**:信息级事件进缓冲零 token,只有可裁决异常才唤醒 agent。每条 alert 都是一次模型请求,协议必须自带限流折叠。alert 的 msg 只放短结论;大材料一律落文件,paths[] 给路径(与原 watchdog report 材料包契约同构)。注入边界(安全关键):只有任务脚本自己发出的结构化事件才允许进告警/steer;被监视进程的日志输出永远只落盘绝不进对话——日志是敌性输入,不守边界则监视对象可借日志向 agent 注入指令。
5. **子代理存活语义(用户 2026-09-30 提出)**:子 agent 名下有存活任务时必须视为仍在执行。收敛为 join 方案(§5.3),零 pi-subagents 改动。

## 3. bg-task 通道协议

### 3.1 工具面(2026-09-30 定案:codemode 单栈;命名统一 bg_task_* + namespace)

扩展注册五个工具,全部 `bg_task_*` 前缀 + `namespace: { name: "bg-task", description: "后台任务通道:在 codemode 沙箱中长驻执行监视/巡检脚本,事件驱动回报" }` 分组(pi 的 namespace 只影响分组展示与 codemeode 列表聚合,模型调用扁平名;MCP 生态先例 mcp__server__tool。裸名如 task_start 有冲突风险——tintinweb pi-tasks 已注册 TaskExecute/TaskOutput 同类工具):

| 工具 | 行为 |
|---|---|
| `bg_task_start <script> [--name n] [--steer-sev min_level] [--store json]` | 载荷为 js 任务脚本(CodemodeSandbox 执行,timeoutMs:Infinity,见 §3.5),立即返回 `task_id`。沙箱工具面见 §3.5(naming 见下) |
| `bg_task_status [task_id] [tail] [max_bytes]` | 无参列出全部任务及存活状态;带参拉取该任务的 emit 窗口(默认最近一端、16KiB 字节预算,见 §3.8)+ 未决告警 + result/error + 失败摘要(§3.9)+ 落盘路径 persisted |
| `bg_task_send <task_id> <payload>` | 向任务投递消息(入任务收件箱,脚本经工具/回调收取;最小实现可砍) |
| `bg_task_cancel <task_id>` | abort signal → 沙箱与工具调用感知 → 清理退出;超宽限期强制销毁沙箱 |
| `bg_task_join [--timeout N] [--sev min] [--ids ...]` | 事件驱动阻塞等待,详见 §5.3 |

**沙箱内工具面命名**(任务脚本可见;沙箱里只有 bg-task 注册的工具,无外部冲突,LLM 写脚本时的清晰度优先,故用短裸名而非再带前缀):`emit`(入环形缓冲)/`alert`(唤醒 agent)/`sleep(ms)`/`sh(cmd, opts)`(探针,cwd/timeout 约束)/`status()`(查自身任务状态)/`send_ack` 等;常用纯辅助项以 globals 暴露为顶层函数(sleep、status 适合)。描述文本里写清交互关系(alert 会唤醒 agent、emit 不打扰),renderDeclarations 自动把描述渲染成脚本文档——LLM 在沙箱里看到的就是这份声明。

所有权登记:`bg_task_start` 发生在哪个会话,任务登记在该会话名下(同进程全局注册表 `Symbol.for("bg-task:registry")`),子代理存活语义(§5)与 GLLA 豁免(§5.3.1)都查它。

### 3.2 事件面(script → agent,双严重度)

| 事件 | 语义 | 通路 |
|---|---|---|
| `{"t":"emit", ...}` | 心跳/进度采样,不打扰 | 环形缓冲,`task_status` 拉取,零 token |
| `{"t":"alert", code, msg, paths[]}` | 需要裁决的异常 | 转发进对话:会话 idle 时走 followUp 排队;活跃 turn 期间默认排队不打断,critical 级可选打断 |

配套纪律:

- **限流折叠**:同 code 告警在窗口期内合并为一条(附 repeat 次数);每分钟 steer 有上限。防告警风暴烧穿对话。
- **载荷纪律**:alert 的 `msg` 只放短结论;大材料一律落文件,`paths[]` 给路径,由 agent 按需读取——与现有 watchdog `report` 材料包契约同构。
- **注入边界(安全关键)**:只有监视脚本自己输出的结构化行才允许进 steer;被监视进程的日志输出永远只落盘,绝不直接进对话。日志是敌性输入,不守住这条边界,监视对象就能借日志内容向 agent 注入指令。

### 3.3 持久性与生命周期(2026-09-30 定案简化;2026-12-03 补 activation 生命周期)

业务假设:pi 运行足够可靠,agent 不会突然死亡(用户明确)——不为 pi 进程崩溃/重启做工程:

- 无 re-attach、无 PID 文件、无 ALERT 文件兜底(原 bash guest 机制随单栈定案取消)。
- 任务 store 持久化到状态目录,仅为排查与手动重跑提供便利,不做自动恢复;任务脚本按幂等监视器写法(参考模板提供),便于需要时重跑。
- 被监视进程(实验本体)仍与 pi 无关:任务死了实验不死,重新 task_start 即可恢复监视。
- **任务生命周期 = 扩展 activation 生命周期,reload 即取消**(2026-12-03)。任务脚本的 hooks 是捕获本扩展实例 `pi`/`ctx` 的闭包,`/reload` 或会话切换(new/resume/fork/quit)后它们全部 stale;而注册表挂在 `Symbol.for("bg-task:registry")` 上、同进程同 sessionId 的新实例会原样拿回旧记录——不收尾的话旧脚本继续跑(sh 子进程与 sleep 定时器照常存活)、下一次 `alert()` 在 hook 里撞 stale 断言,僵尸 running 记录还会被 settle 守卫与 join 当成存活任务。因此扩展注册 `session_shutdown` handler:置 `shuttingDown`(此后旧实例的任何注入/通知静默)→ 对本会话全部 running 任务走 `bg_task_cancel` 同一条 abort 路径 → 有界等待 settle(3s,codemode 的 stop() 是 fire-and-forget、正常毫秒级返回)→ 超时则用挂在记录上的沙箱引用强制 `close()`(为此 `runTaskSandbox` 把沙箱实例挂到 `record.sandbox`,不再只是局部变量)→ 未自然终态的记录标 `cancelled`、`errorText = session_shutdown:<reason>` 并持久化。`reason=reload` 时保留记录(新实例同 sessionId,`bg_task_status` 能看到"被 reload 取消");其余原因清掉该会话的注册表项。迟到的 settle 看到记录已是终态便不再改写。**watchdog 模板须知:长监视期间勿 `/reload`**,那等于取消全部监视(被监视的实验本身不受影响,重起任务即可恢复)。

### 3.5 js/codemode guest:技术可行性(2026-09-30 源码核实,同日定为唯一 guest 运行时)

pi 的 codemode 沙箱运行时是独立可导入的包(`@earendil-works/pi-codemode`,pi 的 npm 依赖,quickjs-wasi/WASM,Windows 可用),**不绑死在单次 codemeode 工具调用内**:

```ts
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
const sandbox = new CodemodeSandbox({
  tools: [/* 宿主定义的工具面 */],
  timeoutMs: Infinity,   // 官方语义:"the execution then only ends when the script settles or is aborted"
});
const result = await sandbox.execute(scriptCode, { signal, store });
```

- **task 内主动发消息 = 宿主工具**:`CodemodeTool { name, inputSchema, execute(args, ctx) }` 在 Node 侧实现,脚本内 `await tools.alert({code, msg, paths})` 即时出沙箱到扩展→路由到 agent。同理注册 emit(入环形缓冲)、sleep(宿主 setTimeout,无子进程开销)、sh(探针,可加 cwd/timeout 约束)、send/ack 等;命名约定见 §3.1(沙箱内短裸名 + globals 顶层函数)。
- **分层原则(用户 2026-09-30,推荐而非强制)**:js 任务脚本主要做**调度与编排**(循环节奏、阈值时机、emit/alert 决策、限流折叠);复杂检查逻辑推荐由 agent 用 write 工具写成 bash check 脚本(独立文件、可单独手工执行验证),js 调度器经 `sh` 驱动。简单/内联检查直接写在 js 里也完全合理。check 脚本约定输出结构化判定(JSON 行),调度器解析后决策。附带两个结构性收益:①**注入边界升级**——探针原始输出(含被监视进程日志)只留在沙箱内被 js 消费,永不进模型上下文(旧 watchdog 模型里 bash 输出直接是 tool result,模型可见);②token——大段探针输出零入上下文,只有结构化 alert 摘要出沙箱。
- **超时/取消**:sandbox 级 `timeoutMs: Infinity` + per-execute `signal`(CodemodeToolContext.signal 同时传导到工具调用)→ task_cancel 直接 abort,工具内可感知。
- **store**:`execute(code, {store})` 注入,脚本 `store()/load()` 写回 `result.storeWrites`,持久化由 bg-task 自己落状态目录——无 codemode 工具层的 session entry 副作用。
- **沙箱安全**:QuickJS 内存限制、无 fs/net,除非宿主工具暴露——比 bash guest(裸跑在主机)更强隔离。模型写的任务脚本被沙箱包看,风险面更小。
- **能力上限(可选)**:宿主可再桥接 classify 工具(调小模型)——任务内直接做 L3 智能巡检,零 agent 轮次。这是 bash guest 给不了的。

**双栈权衡(bash vs js guest)**:

| 维度 | bash guest | js/codemode guest |
|---|---|---|
| 生命周期 | detached 进程,pi 重启存活,re-attach | 进程内,pi 重启即失(幂等重跑缓解) |
| 主动发消息 | echo JSONL 行(可用但粗糙) | `await tools.alert(...)` 一等公民 |
| 决策逻辑 | bash 胶水,复杂聚合/限流/去重难写 | 真正编程语言 + store 状态 |
| 沙箱 | 无(裸 bash) | QuickJS 隔离 + 宿主工具白名单 |
| 生态 | watchdog.sh 现有引擎直接复用 | 新写,但可 `tools.bash` 借用探针 |
| 平台 | Git Bash/Linux | WASM,全平台 |

定案(2026-09-30):codemode 单栈,watchdog 一并改写(§4),双栈权衡表降级为历史参考(解释了为何当初考虑保留 bash guest)。

**对象返回值守卫(2026-10-05 追加)**:宿主 execute() 返回值以 JSON.stringify 跨界(host.js),Symbol 键与方法无法随行,而 prelude 用 defineProperty 安装全局(writable/configurable 均 false)脚本不可重赋值——故在脚本体前插入同作用域前奏(sandbox-host.ts `buildTaskScript`,worker 把脚本插值进 `(async (tools,console)=>{…})`),对六个返回对象的原语 emit/alert/sleep/sh/status/recv 做 const 遮蔽包装,结果上挂抛错的 Symbol.toPrimitive:String(res)/模板字符串化/拼接直接 TypeError。只遮蔽脚本未自行声明的同名标识符(声明名 regex 预扫描),不改既有脚本语义。动机:2026-10-04 一次 TTL 探测误用 res.stdout,四个监视点全部静默解析为空。

### 3.6 终态通知与消息渲染器(2026-12-03)

join 监控中的任务到达终态由 join 返回体送达(`details.terminal[]` 带终态摘要);**无 join 监控**时任务终态此前完全不可见——脚本崩溃、pi-codemode 加载失败这类 error 终态若没发过 alert,不在 join 里的 agent 永远不知道。现在 `onTerminal` 多一条分支:会话 idle 且无 join 监控该任务 → 发 `customType:"bg-task-terminal"` 消息(`details:{task_id,name,status,error,persisted,paths}`,正文含 guidance 行"终态已持久化,无需 bg_task_status 复核;材料在 paths");`error` 用 `triggerTurn:true` 唤醒新轮;`done` 与 `cancelled` 用 `triggerTurn:false` 仅展示(追加进会话,下一轮自然可见,不为"正常结束"烧一次模型请求;cancelled 只可能来自 agent 自己的 bg_task_cancel,它已知悉,session_shutdown 触发的取消在 shuttingDown 下不发)。mid-turn 到达的终态留到 `agent_settled` 兜底补发(与告警排水同一路径);显式 `bg_task_status` 查过终态即视为已送达,不再补发;与 §3.3 的 `shuttingDown` 互斥。`bg-task-alert` 与 `bg-task-terminal` 均注册 `registerMessageRenderer`:折叠时一行摘要按 sev/status 着色,展开看全文。

### 3.7 告警注入的送达语义(2026-12-03)

`drainAlerts` 在发送前就把告警移出 pending 并计入 deliveredAlerts,发送抛错即静默丢失且无重试。现在 `sendAlerts` 包 try/catch:失败则把已 drain 的告警按原序 prepend 回各自记录的 `pendingAlerts`、回退 `deliveredAlerts`,`setTimeout(...).unref()` 100ms 重试、最多 3 次;耗尽后 `console.error` 并累计 `deliveryFailed`(`bg_task_status` 的 `delivery_failed` 字段),告警本身仍留 pending 供 join 排出。注意 pi 1.7.0 的 `pi.sendMessage` 返回 void、异步失败由 pi 自己 emitError——扩展能兜住的只有同步抛出(stale ctx 断言等),重试主要针对这类情况。顺带修一个真实滞留 bug:idle 会话里落在 `INJECT_MIN_INTERVAL_MS` 限流窗口内的告警此前静默返回、无任何唤醒,会一直卡到 agent 下次主动 join;现在把注入排到窗口到期(unref 定时器,仍然事件驱动、无轮询)。

### 3.8 bg_task_status 的有界读取(2026-12-03)

emit 是模型自己写的脚本产出,单条 `emit(巨型 JSON)` 可达数 MB;此前按条数切(`slice(-20)`)会把整段推进上下文,`result` 按字符截还可能切开代理对。现在增 `tail`(默认 true 取最近,false 取最早)与 `max_bytes`(默认 16384,钳到 1024-51200)参数:emit 按字节预算序列化(预算按返回体的实际格式 `JSON.stringify(body, null, 1)` 计),单条超 2KiB 截中间并标 `truncated`,预算用完即停并报 `emits_omitted`(与环形缓冲溢出的 `emits_dropped` 区分);`result` 1500 字节、`alerts_pending` 最多 20 条且 msg 500 字节、`store` 2KiB 超限改为截断文本 + `store_truncated`;所有截断都回退到 UTF-8 序列边界(出沙箱数据的字节有界工具独立在 `bounded-text.ts`:末尾截断/尾部窗口/中间截断,sh 输出也改用它,顺带修掉逐 chunk 解码把跨 chunk 边界多字节字符切成 U+FFFD 的问题)。返回体加 `persisted`(终态记录落盘路径 `~/.pi/agent/.bg-task/<id>.json`)。

### 3.9 失败任务的结构化摘要(2026-12-03)

`record.errorText` 此前只有一个字符串——QuickJS 的报错经常只有一行 `ReferenceError: x is not defined`,没有脚本上下文、崩溃前的 console 输出、最后几条 emit、最后一次 sh。现在 `TaskRecord.failure = { kind: load|script|exception|cancelled, message, detail, script_head(前 400 字符), console_tail(崩溃前 console 最后 2KiB), last_emits(5 条,每条 512 字节有界), last_sh(最近一次 sh 的 cmd/exit_code/output_tail 500 字节), stack(QuickJS 栈含行号,1KiB) }`:load = pi-codemode 不可达,script = 脚本抛错或返回 !ok,exception = 宿主/沙箱异常(bridge 断裂、超时、worker 崩溃),cancelled = 主动取消(session_shutdown 触发的在 message/errorText 里标注原因)。`bg_task_status` 输出该结构,`persistTaskRecord` 一并落盘;脚本原稿挂到 `record.script` 仅供取 `script_head`,不整段落盘。

### 3.10 工具的 promptSnippet / promptGuidelines(2026-12-03)

description 只在模型考虑调用某工具时可见,而"名下有存活任务时以 join 等待而不是结束回合""join 返回 subagent/incoming 时先处理再 rejoin""alert 的 msg 只放短结论 + paths""终态已持久化,不要 status 复核"这类纪律应该在系统提示里常驻。五个工具都加 `promptSnippet`(Available tools 段一行),`bg_task_start`/`bg_task_join` 各加 5 条 `promptGuidelines`(pi 渲染进系统提示的 Guidelines 段),description 瘦身到参数与返回语义;原 description 里已表达的纪律迁入 guidelines,不丢信息。动机是 §7-3 的教训:flash 档模型无视逐字指令自由发挥,纪律放对位置能降低这类风险。

### 3.11 footer 状态条(2026-12-03)

watchdog 长 join(可达数小时)时用户在 TUI 里此前看不到任何"有 N 个任务在跑、M 条告警待处理"的信号。现在 `updateStatus(ctx)` 经 `ctx.ui.setStatus("bg-task", ...)` 显示 `bg-task N running · M alerts · <sev> <最近告警 code>`,在 start/alert/terminal/join 排水/turn_start/agent_settled 事件驱动刷新,无 running 且无待处理告警时清除;`!ctx.hasUI`(headless)跳过。**不学 pi-background-tasks 的 1 秒 setInterval**——本扩展所有状态变化都经事件回调,事件驱动刷新即可。

## 4. watchdog 重定位(2026-09-30 定案:改写为 bg-task 消费者,bash 引擎退役)

用户定案:**单栈 codemode guest,watchdog 改写为使用 bg-task 实现**(理由:可移植性——js 全平台一致,bash+Git Bash 有平台怪癖)。原"引擎不动只换传输层"决策反转,watchdog.sh 不再加 `--emit jsonl`,其引擎/调度/状态目录/退出码协议随重写退役。watchdog skill 重定位为薄层,提供三样东西:

1. **一个简单的进程存活与健康 check**:最小可用探针(存活/停止/输出停滞/资源阈值这类基本项),以 bash check 脚本形式提供;复杂检查推荐由 agent 用 write 写 bash check 脚本(分层原则见 §3.5,非强制)。
2. **参考 codemode 脚本与子代理提示**:js 调度器模板(监视循环、sh 驱动 check、限流折叠写法——只做调度,检查逻辑在 bash)+ bash check 脚本模板(从现 watchdog.sh 引擎的 L1 探针迁移,结构化输出)+ 多实验拓扑的 subagent prompt 模板(搭建→bg_task_start→join 循环→告警处理→终态收尾)。
3. **授权链提醒(用户 2026-09-30 指出,模板必备)**:子代理若需调用孙级代理,必须由父级**提前放权**——机制是 agent 定义 frontmatter 的 `allowed_subagents`(默认关闭:省略/none 时子代理根本没有 Agent 工具;"all"/"*" → 全部;csv → 指定类型;嵌套深度上限 2)。两处落地:① subagent prompt 模板里写"父级须知"——期望子代理用 watchdog 拓扑并调用孙级时,须以带 allowed_subagents 的 agent 定义 spawn,否则子代理无法再派生;② 子代理侧模板提醒:计划孙级前先确认自身是否持有该授权,未授权时改用自身工具或回报父级。
4. **检查调度原则**:开始密后续宽、超时回紧、L2 检查点、双严重度纪律、载荷纪律(短结论+paths)——从现 watchdog 的调度曲线与边界经验迁移,以文档+模板形式承载,不再以 bash 代码承载。

**业务假设(用户 2026-09-30 明确)**:pi 运行足够可靠,agent 不会突然死亡——不为 pi 进程崩溃/重启做工程(无 re-attach、无 PID 文件、无 ALERT 文件兑底)。任务 store 仍持久化到状态目录,仅为排查与手动重跑提供便利,不做自动恢复。阻塞模式退出码表(10-17)不再保留——新契约以 join 返回值与事件流为准。

## 5. 子代理存活语义(2026-09-30 修订:join 方案,零 pi-subagents 改动)

### 5.1 需求陈述

当子 agent 名下还有在执行的后台任务时,该子 agent 必须视为仍在执行。具体到 pi-subagents 的机制:**后台子代理的完成通知不得在任务存活期间发出**。

### 5.2 背景:该语义为什么是必须的

现有多实验拓扑是"主会话派 N 个实验子代理,每个子代理搭实验 → 起任务 → 阻塞跑 `watchdog.sh loop`"。阻塞模型下子代理天然"活着"(卡在工具调用里),完成通知只在 loop 退出后到达。

bg-task 模型取消阻塞后,子代理 `task_start` 完就会返回,pi-subagents 会立即判定完成并通知父会话——但实验和监视都还在天上飞。若不处理,父会话会过早收尾、汇总,整个异步化就失去意义。

### 5.3 采纳方案(2026-09-30 用户提出,更轻量):`bg_task_join` 阻塞等待 + settle 守卫

放弃 §5.3-parked 全套机制(consume 抑制、cleanup 补丁、sendCustomMessage 唤醒),改为:

- **`bg_task_join [--timeout N] [--sev min] [--ids ...]` 工具**:事件驱动阻塞等待,返回条件:任一任务产生 ≥sev 告警 / 任一任务到达终态 / 超时。返回时携帯 emit 缓冲摘要与告警。agent 在 join 里阻塞 = record 全程 running:
  - 完成通知不会提前发出(join 返回→agent 收尾→自然 settle→通知时序天然正确)
  - 10 分钟 cleanup 不适用(只驱逐 settled record,running 跳过)
  - `/agents` 面板诚实显示 running;`get_subagent_result` 正确报告仍在运行;GLLA 不会看到假完成事件
  - **零 pi-subagents 补丁、零跨扩展协议**
- **settle 守卫**:`agent_before_settle` 事件(pi 0.99.1,types.d.ts:748-755,BoundaryResult.continue 可否决 settle 并强制一次 provider request)——若会话名下有存活任务而 agent 试图无工具调用结束,返回 `{continue:true, entries:[提示]}` 提醒模型调 `bg_task_join` 或 `bg_task_kill`。有界升级:最多 veto K=3 次(每次 1 次 provider request,预期模型立即服从);仍拒绝则放行 settle,任务所有权重挂到主会话(告警走 §3.2 主会话路由兑底)。注意与驻留否决的区别:这里 veto 是一次性重定向(预期仅 1 次额外请求),不是无限保活——无限保活会 token 空转,已否决。
- **join 超时(2026-09-30 修订:steer 观察已确认可行,超时理由收窄)**:唯一硬理由是 GLA 兼容(§5.3.1)+ 兑底安全网。原"无限 join 卡死 steer 队列"问题已解——**join 主动在输入入队时退出**:pi core 中 steer/followUp 公共入口 `_queueUserInput` **先**跑扩展 `input` 事件处理器(`_runInputHandlers`,在子会话扩展 runner 内同步执行)**再**入队;扩展事件面有 `on("input", InputEvent)`(types.d.ts:862-872/1179,bundle 确证 steer()/followUp() 均经此路径,入队时刻触发)。bg-task 子侧实例监听 input → 任何输入到达(含 steer_subagent 底层 session.steer(),默认 source 同样走此路径)→ 立即中断 join → 工具批结束 → steer 在下一 LLM 调用前投递。join 退出条件集:{告警 ≥sev, 任务终态, 输入入队, 可选超时}。超时仅无豁免时需要(<30min 留余量);escalation 禁用/豁免后可不设,仅留大间隔安全网。代价模型不变:静置零 provider request,每超时周期 1 次;可与 watchdog 调度曲线同构地动态拉长。

### 5.3.1 关键机制澄清:所谓"pi-subagents 30min 自动终止"实为 GLLA hang 升级 abort(2026-09-30 代码确证)

历史误记(AGENTS.md 曾写"pi-subagents 对 ≥30min 阻塞 tool call 自动终止"):全量枚举 pi-subagents 0.19.0 与 pi core 0.99.1,**均无任何工具调用时长超时**;core 工具管线在 session abort 时产出合成消息 "Tool execution was cancelled before completion",而非 AbortError。真实机制:

- **GLLA heartbeat 的 subagent hang watchdog**(goal-heartbeat.ts):progress 判据仅两项——`record.toolUses`(工具活动**结束**才 +1)与 `lifetimeUsage.output`(assistant message_end);`lastActivityAt` 字段在 pi-subagents 0.19.0 中不存在(GLLA 防御性读取,恒 undefined)。单次阻塞工具调用期间两者均冻结。
- 阈值:无进展 5min(`SUBAGENT_HANG_NO_PROGRESS_MS`)→ 警告(5min 节流);**无进展 30min**(`SUBAGENT_HANG_ESCALATION_DEFAULT_MINUTES=30`,GLLA settings 键 `subagentHangEscalationMinutes` 默认 30,0=禁用,<5 回落默认)→ 经 `subagents:rpc:stop` RPC 调 `manager.abort()` → record status "stopped"(UI 误显 STOPPED BY THE USER)→ 工具 exec 的 AbortSignal 触发 → "This operation was aborted"。与历史观察完全吻合(30min、误标、AbortError)。
- 现有 watchdog 短轮询纪律(每轮 ≤10min)的成因正是在躲这个 30min 升级。
- **join 的 GLLA 兼容**:(a) 无 GLLA 或 escalation=0 时 join 可无限阻塞(事件驱动,零空闲成本);(b) 默认环境下 join 超时须 <30min 留余量(建议 ≤25min);(c) ~~GLA 豁免功能~~(用户 2026-09-30 否决,采用纯配置方案,见 §7-4)。
- **escalation 可纯配置禁用(2026-09-30 确认)**:GLA settings 键 `subagentHangEscalationMinutes`——默认 30,**0 = 仅警告/遥测、不 abort**(显式 opt-out;1-4 非法回落 30)。非 GLOBAL_ONLY 键,项目级覆盖全局:全局 `~/.pi/agent/pi-goal-list-loop-audit.settings.json`,项目级 `<cwd>/.pi-glla/settings.json`(merge 顺序 default→global→project)。注意:**5min/20min 检测警告不可配置**(硬编码),设 0 后每 5min 节流告警仍会发(ui.notify + ledger,12h ≈ 144 条噪音)——已定案采用配置禁用(§7-4,全局文件已生效),GLA 豁免功能路线否决。
- 注:工具的 partialResult 更新(tool_update 事件)不刷新 toolUses——已排除"靠发 partial 自证活跃"的路线。

### 5.3.2 备选:parked/consume 全套机制(保留存档,降级为备选)

若 join 路线遇阻(如模型不服从 settle 提示率过高),备选是 consume 抑制方案:父侧监听 `subagents:completed` 同步 emit `subagents:rpc:consume` 抑制通知(docs/rpc.md 认可的 clean path,消费非终态可由 resume 重置)+ 子侧 `pi.sendMessage(triggerTurn:true)` 唤醒 + `Symbol.for("bg-task:registry")` 注册表。硬约束:cleanup() 对 settled record 10min 驱逐并 shutdownChildSession,长驻留必须补 cleanup(约 3 行)。次级:`subagents:completed` 事件先于 consume 检查发出(GLLA 会看到假完成);/agents 面板显示 completed;resume 未暴露在注册表/RPC 面。详见本节历史版本,不再展开。

### 5.4 备选拓扑(已被 §5.3 join 方案取代,存档)

若 pi-subagents 改动成本过高,备选方案是:任务全部登记在主会话名下,子代理只做搭建即返回,告警统一路由到主会话处理。代价是丢失每实验的上下文隔离,主会话承担全部告警处理。用户当前倾向是正推 §5.3 的子代理存活语义。

### 5.5 子代理完成通知与 join 的兼容性缺口及修复(2026-10-24 实证并修复)

#### 5.5.1 缺口:完成通知不唤醒 join

两条机制的投递路径在 pi core 里分叉,导致"阻塞在 bg_task_join 里的会话感知不到子代理完成通知":

- **join 的唤醒条件**依赖扩展 `input` 事件。pi core 中该事件只在 `AgentSession._queueUserInput` 里触发(`dist/core/agent-session.js`),即仅会话级 `steer()` / `followUp()` / `prompt()` 走这条路(bg_task_join 的 "input" 唤醒与 settle 守卫依赖此路径)。
- **子代理完成通知**的路径是:settle → onComplete → nudge(individual 200ms hold / 同批 ≥2 个 smart-join 时 group 30s debounce)→ `pi.sendMessage({deliverAs:"steer", triggerTurn:true})` → pi core `sendCustomMessage` 流式分支直接 `this.agent.steer(appMessage)` 进 **core 级 steeringQueue**——完全绕过 `_runInputHandlers`,不触发 `input` 事件。
- 后果:通知滞留在 steeringQueue,直到 join 因自身任务事件(告警/终态/超时/abort)退出后的下一个 LLM 调用边界才投递;`timeout_ms=0` 的长 join 下滞留可达数小时。事件落在两次工具调用的间隙时同样丢失(join 再注册时 `inputPendingSince` 不会置位,因为该标志只由 input 事件设置)。
- **嵌套孙级更弱**:pi-subagents 的 `isTopLevelAgent`(`parentAgentId === undefined && workflowId === undefined`)门控下,孙级(owned children)完成既不 emit 事件也不发通知,join 中的 worker 无任何被动信号。
- **settle 守卫会加剧**:guard 只查 bg-task 存活数,提示文案是"调用 bg_task_join 等待",正好把"同时持有存活任务与在飞子代理"的会话推进滞留状态。

实践影响边界:标准拓扑(主会话 spawn 后空闲等通知、worker 叶子节点只 join 自己的任务)不受影响——idle 分支走 `triggerTurn → _startRun`,通知照常开新轮。缺口仅在"同一会话同时持有存活 bg-task(在 join)和在飞的后台子代理"时触发。

#### 5.5.2 修复:bg-task 监听 subagents:completed/failed(2026-10-24,零 pi-subagents 补丁)

`extensions/bg-task/index.ts` 新增 `pi.events.on("subagents:completed"/"subagents:failed")` 监听:置 `subagentSettledPending` 标志(与 `inputPendingSince` 同构,堵间隙竞态),有 activeJoin 则以 reason `"subagent"` 立即唤醒;join 注册时消费标志立即返回;`turn_start` 清除标志。join 返回文本提示通知将在下一模型调用前送达(steeringQueue 在工具批结束后、下一 LLM 调用前排水,唤醒 join 恰好就是放行排水的正确动作)。

**作用域无需归属过滤(关键发现)**:`pi.events` 不是进程级总线,而是**每会话独立**——`pi.events` 绑定到 loader 的 eventBus(`extensions/loader.js` 的 api.events),`DefaultResourceLoader` 每实例 `createEventBus()`(resource-loader.js),且 pi-subagents 为子会话新建 loader 时不传 bus(src/agent-runner.ts)。因此本 runner 收到的 subagents:* 事件恰好就是将要投递到本会话的顶层子代理;子会话的 bg-task 实例听不到 root 的子代理完成,无假唤醒。注意 `Symbol.for("pi-subagents:manager")` 全局槽是 first-wins(只指向 root 的 manager),不能用于逐会话归属判断——本修复不依赖它。

**已知盲区(未修)**:嵌套孙级完成不 emit 任何事件(§5.5.1),join 无法被动感知;worker 若需感知孙级,要么 join 带 timeout 轮换后主动 `get_subagent_result`,要么等自身任务事件。彻底修复需 pi-subagents 对 owned children 也 emit 会话级事件或发通知(上游改动),暂不做。

验证:`extensions/bg-task/tests/subagent-wake.test.mjs` 5 用例(completed/failed 唤醒、间隙 pending 消费、turn_start 清除、input 原语义回归),`node --test` 全绿。

**pi-subagents 0.22.0 适配性确认(2026-10-24)**:0.22.0 重排了完成通知的批处理语义(smart 模式不再 30s 攒批、单个完成 ~200ms 即投、Esc 后 pending 完成会开新轮),但投递机制不变——仍经 `pi.sendMessage({deliverAs:"steer", triggerTurn:true})` → sendCustomMessage 流式分支 → core steeringQueue,不触发扩展 input 事件。本节缺口与修复在 0.22.0 下依然成立,无需改动。本节所述 "30s group debounce" 仅适用于 `group` join 模式的批次。

### 5.6 跨会话消息与 join 的兼容性缺口及修复(2026-12-02,与 §5.5 同型)

#### 5.6.1 缺口:incoming message 不唤醒 join

pi-sessions 的跨会话消息(peer 会话消息/子代理报告/恢复报告)共用同一条投递路径:`TurnMessageDelivery.flush()` → `pi.sendMessage({deliverAs:"steer", triggerTurn:true})` → pi core `sendCustomMessage` 流式分支 → core steeringQueue——与 §5.5 的子代理完成通知完全同型,不触发扩展 input 事件。会话阻塞在 join 里时消息滞留;`timeout_ms=0` 的长 join 下,sender 侧(session_send_message 带 report_back 时同步等待)可被卡数小时。消息落在 join 注册前间隙同样丢失(不置任何标志)。

实践影响边界与 §5.5 相同:idle 会话不受影响(`triggerTurn → _startRun` 照常开新轮);缺口仅在"同一会话阻塞在 join 中收到跨会话消息"时触发。多实验看护拓扑下主会话恰是长期 join 者,worker 用 report_back 汇报时命中。

#### 5.6.2 修复:生产者 emit + bg-task 监听(两仓各半,零轮询)

§5.5 的修复只依赖 pi-subagents 恰好已有的事件;本缺口无现成信号,需生产者侧补一个:

- **pi-sessions fork**(`extensions/shared/turn-delivery.ts` + `session-messaging/install.ts`):`TurnMessageDelivery` 构造函数增加可选 `notify` 回调,`flush()` 成功投递后调用;installMessaging 传入 emit `pi-sessions:turn_message`(payload `{count, customTypes}`)。覆盖该投递路径的全部三种消息,且 held(compaction 期间)不误发——flush 成功才算投递。
- **本扩展**(`index.ts`):监听该通道,`incomingMessagePending` 标志(与 `subagentSettledPending` 同构:间隙事件由 join 注册时消费、turn_start 清除),有 activeJoin 则以 reason `"incoming"` 立即唤醒;join 返回文本提示消息将在下一模型调用前送达。工具描述同步更新。

**作用域正确性**:pi.events 每会话独立总线(§5.5.2),本 runner 收到的 turn_message 恰好是投递给本会话的消息。**解耦性**:`events.emit` 无监听者时为 no-op——任一侧未安装(未装 pi-sessions 或未装 bg-task)均无害;先到者唤醒 join、后到者仅置标志(turn_start 统一清除),双通道同窗不冲突。

验证:`tests/incoming-message-wake.test.mjs` 5 用例(阻塞中唤醒、间隙 pending 消费、turn_start 清除、subagent 通道回归、默认超时路径不受影响),与 subagent-wake 10/10 全绿。两个测试文件的 PI_PKG 解析改为"全局 npm 安装 → 托管安装树(版本号降序)"——Windows 本机只有托管安装(全局骨架无 node_modules),原固定路径不可用。

**pi-sessions 变更随 fork 同步**:该仓库为自维护 fork(git 跟踪 main),改动需 push 后各机 `pi update git:github.com/A0nameless0man/pi-sessions`(或包目录 git pull)生效;本地测试跑 `npx vitest run test/shared.turn-delivery.test.ts`(devDeps 需先 `npm install`)。

## 6. API 缺口核实结果(2026-09-30)

1. **注入/唤起 API 已确认**:`pi.sendMessage({customType, content, display, details}, {triggerTurn: true, deliverAs})`(extensions/types.d.ts:1208-1211)→ `AgentSession.sendCustomMessage`,idle+triggerTurn 即"开新轮"。join 主方案下仅兑底路由需要它;settle 守卫用 `agent_before_settle` + BoundaryResult(entries+continue)。
2. **跨扩展面已确认**:pi.events 同进程同步总线(11 个 subagents:* 生命周期事件 + rpc:ping/spawn/stop/consume 通道 + Symbol 注册表)。join 主方案不再依赖;GLA 豁免功能用 `Symbol.for("bg-task:registry")` 同构模式。
3. **30min 神秘机制已确证为 GLLA**(见 §5.3.1):解除方案定为纯配置(§7-4,已生效)。
4. 环境前置:Linux 机器升级 pi ≥0.99 后铺开;全局 GLLA 配置 `subagentHangEscalationMinutes: 0` 已入仓库随 git 同步(pull 即得)。

## 7. 实施顺序(2026-09-30 定案版;用户指示:先完整实现 bg-task,测试试用后再更新 watchdog)

1. ~~核实注入机制 / 30min 机制~~ 已完成(§6、§5.3.1);30min 实证测试见 §9。
2. **bg-task 扩展完整实现**(§3 契约全量:CodemodeSandbox 宿主 + 沙箱工具面 emit/alert/sleep/sh/status + 任务注册表 `Symbol.for("bg-task:registry")` + 五工具 bg_task_start/status/send/cancel/join + emit 环形缓冲 + 限流折叠 + `agent_before_settle` 守卫 K=3;bg_task_send 仍可后置为最小实现)。
3. Windows 本机端到端——**已完成(2026-09-30 现实化场景)**:被监视实验进程(nohup 独立)+ bash check 脚本(PID kill -0 + 日志 mtime)+ js 调度器驱动;30s 进度→45s 停滞→恢复→退出。结果:stalled 告警 22s 阈值精确触发(带 paths)、agent tail 核实材料、exit 告警、terminal 收尾;全程 agent 仅 ~5 次工具调用,静默期零 provider request,探针输出未进对话(注入边界实证)。**两条工效教训(watchdog 模板必须继承)**:①headless 复杂多步流程须主力档模型——flash 档无视逐字指令自由发挥(自写脚本、手动探针、调不存在的命令)烧穿 300s;②本机 Git Bash 无 procps(pgrep/pkill 不存在),探针零依赖方案 = PID 文件 + kill -0(纯 bash 内建),禁用 pgrep/pkill/ps。
4. **30min 约束解除——纯配置方案(用户 2026-09-30 定案,不改 GLA 源码)**:全局 `~/.pi/agent/pi-goal-list-loop-audit.settings.json` 写 `"subagentHangEscalationMinutes": 0`(已于同日生效,2026-09-30 用户定案入 git 仓库随配置同步,各机 pull 即得,无需单独分发)。代价接受:①全机失去 hang 自动 abort(5min 检测警告保留,作为人工/主会话介入信号——回到"检测+提示、不自动杀"的原始哲学);②join 静默 >5min 起每 5min 一条警告噪音(ui.notify + ledger),静默 12h ≈ 144 条,接受。若未来噪音不可忍受,再评估 join 默认加 ~4min 超时轮换(每轮 toolUses+1 重置检测,代价 1 provider request/轮)或重启 GLA 豁免功能议题。
5. **真实试用**(用户指示):日常实验监视场景实际使用一段时间,暴露协议/工效问题。
6. watchdog skill 重写为薄层——**已完成(2026-09-30,用户提前指令跳过试用等待)**:templates/{check.sh.tmpl, scheduler.js.tmpl, subagent-prompt.md.tmpl} + SKILL.md 重写;watchdog.sh 退役(git rm)。四轮 headless 验收通过(done/stall/材料 paths/CFG 适配)。**验收发现并修复设计缺陷**:L1 宽曲线(开始密后续宽)与停滞检测矛盾——宽化后 poll 间隔超过停滞窗口即漏检(40s 停滞被 90s 间隔跳过,实测);事件驱动模型下机械探针极便宜(emit 零 token),改为固定密集轮询 min(pollSec, stallSec/2),宽曲线仅保留给昂贵的 L2 智能巡检。
7. 子代理拓扑端到端:多实验并发,完成通知时序正确、GLLA 豁免生效、steer 入队即退 join。
8. Linux 机器升级 pi + GLLA 后铺开。

## 8. 验收要点(2026-09-30 定案版)

- alert 消息只携带短结论 + paths,大材料永远落文件;探针原始输出只留在沙箱内、被监视进程日志永不进入模型上下文(注入边界,结构性保证而非纪律约束)。
- 分层(推荐):js 任务脚本以调度/编排为主;复杂检查逻辑在 write 生成的 bash check 脚本中,可独立手工执行。
- join 静置期间零 provider request;输入入队(steer/followUp)即退 join;本会话名下顶层子代理完成(subagents:completed/failed)与跨会话消息投递(pi-sessions:turn_message,§5.6)同样即退 join(§5.5)。
- join 期间 /agents 显示 running;完成通知仅在子代理真正收尾后发出,且 join 中的会话能被该通知唤醒(§5.5)。
- settle 守卫 veto ≤3 次,拒绝后任务重挂主会话路由兜底。
- 30min abort 已由全局配置 `subagentHangEscalationMinutes: 0` 解除(§7-4);join 静默无时长上限,5min 节流 hang 警告噪音为已接受代价(仅 ui.notify/ledger,不影响执行)。
- 任务沙箱崩溃/超内存不影响扩展与其它任务(每任务独立沙箱)。
- task_cancel 后沙箱与工具调用可感知退出,无泄漏的任务句柄/定时器。
- session_shutdown(reload/new/resume/fork/quit)即取消本会话全部任务:reload 后新实例的 bg_task_status 看到 `cancelled` + `session_shutdown:reload`,守卫与 join 不再把僵尸记录当成存活(§3.3)。
- 无 join 监控的 error/cancelled 终态必达 agent(立即或 agent_settled 兜底),done 仅展示;终态已持久化且 persisted 路径随通知/join/status 给出(§3.6/§3.8)。
- bg_task_status 返回体按字节有界(默认 16KiB emit 窗口),截断不产生 U+FFFD;status/alert 通知在限流窗口内不滞留(§3.7/§3.8)。
- watchdog 参考脚本在 Windows 与 Linux 行为一致(可移植性目标)。

测试布局(2026-12-03):`tests/harness.mjs` 公共装载器(jiti 转译 index.ts,sandbox-host.js 换成可注入的 stub),各 `*.test.mjs` 一文件一进程;`sandbox-host.test.mjs` 不走 stub、用真实 pi-codemode 沙箱验证失败摘要/取消/sh 输出(USERPROFILE/HOME 指向临时目录,不写真实状态目录)。运行:`node --test "extensions/bg-task/tests/*.test.mjs"`(Node 24 下目录参数不被识别,需 glob)。

## 9. 30min 机制实证测试(2026-09-30 完成,预测应验)

- 方案:后台 worker 子代理单次 `sleep 2400`(40min) bash 调用,时间戳落盘 /tmp/bgtask-test/。spawn 13:25:40,bash 始 13:26:00。
- **结果(四要素全中)**:13:56:12 ledger 落 `subagent_hang_action_requested`(silentMs=1809761,action=abort,via=subagents:rpc:stop)→ 13:56:14 transcript 落 assistant `stopReason:"error", errorMessage:"This operation was aborted"` → 通知 "Stopped (STOPPED BY THE USER)" → end.log 空(sleep 被杀)。40min sleep 未跑完。
- 前置预警链也应验:13:31:03 起每 5min 节流 `subagent_hang_detected`(silentMs 300280/911989/1217428/…)。
- 结论:GLLA hang 升级是唯一的 30min 杀手(§5.3.1),AGENTS.md 误记已在同日纠正。bg-task 的 join(§5.3)+ 30min 约束解除(配置项或 GLA 豁免功能,§7-4)即为此约束的系统性解。

## 9.1 pi-codemode 解析修复:argv[1] 符号链接必须 realpath(2026-10-08)

- **现象**:会话启动报 "pi-codemode runtime not found (pi must be installed via npm ...)"。pi 本体与 codemode 工具均正常(嵌套副本在),仅 bg-task 的自定义解析器失效。
- **根因**:`resolveCodemodeEntry()` 从 `process.argv[1]` 向上找 pi-coding-agent 包根,但 npm 全局安装的 bin 入口是符号链接(`/usr/local/bin/pi → ../lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js`),且 node 不改写 argv[1](实测确认)——向上遍历止步于 /usr/local,永远摸不到 node_modules 安装树。报错文案里 "must be installed via npm" 是误导:pi 恰恰是 npm 装的。
- **修复**:候选路径先 `fs.realpathSync` 再向上找包根(sandbox-host.ts)。嵌套副本 `pi-coding-agent/node_modules/@earendil-works/pi-codemode` 由 npm 依赖树保证存在,双场景(argv[1]=符号链接 / 真实 cli.js)jiti 实测 PASS。
- **排障弯路**:曾误判为全局树缺包并 `npm i -g pi-codemode` 补装——该解析器只在找到包根后才在包内找嵌套副本,平级全局副本帮不上忙,已卸载还原。

## 9.2 Windows releases 布局提升依赖 + 失败缓存两大修复(2026-10-16)

- **现象**:bg_task_start 秒败,同 9.1 报错文案。本次在 Windows、pi 1.1.0 managed 安装(releases 布局):`~/.pi/agent/install/releases/1.1.0/node_modules/` 下平级放着全部 @earendil-works 包。
- **根因一(路径)**:`resolveCodemodeEntry()` 找到包根 `pi-coding-agent/` 后只查嵌套副本 `pi-coding-agent/node_modules/@earendil-works/pi-codemode`。releases 布局把依赖提升到共享 node_modules,包内无嵌套副本→ existsSync 落空。argv[1] 本身没问题(直接就是包内 cli.js,9.1 的 realpath 修复工作正常)。
- **修复一(根治)**:`resolveCodemodeEntry()` 改为自包根向上走标准 Node 解析，每级查 `<祖先>/node_modules/@earendil-works/pi-codemode/dist/index.js`(上限 8 级)，与 require() 自包内的解析语义一致，任何 npm 提升布局都能命中。jiti 双锚点(argv[1]=bin cli.js / dist cli.js)实测 PASS，且在 junction 已删除状态下验证。
    - 当日曾先用 NTFS junction 在包内造嵌套副本指向共享层(零代码改动，但 pi 升级换 release 目录即失效，且属机器本地补丁、他机不可复用)——review 后判定修复方向反了：应让解析器认得提升布局，而非机器本地打补丁。junction 已移除。
- **根因二(缓存)**:`loadCodemode()` 用 `codemodePromise ??= ...` 记住 rejected promise——首次失败后即使文件系统已修好,本进程内 bg-task 也永远起不来,只能重启 pi。实测 junction 建好后同会话 task_start 仍报错。
- **修复二**:sandbox-host.ts `loadCodemode()` 挂 catch 清缓存(rejected 时把 codemodePromise 置回 undefined),下次 task_start 重新解析。与修复一正交，保留作健壮性兜底。需重启 pi/reload 生效。
- **降级预案**:两修复均需重启才生效的会话里,用后台子代理跑 watch_loop.sh(单 bash 调用内 30s 轮询、终态即退)代替调度器,当日 tenhou 扫描即此模式完成。

## 9.3 `sh` 两参形式的选项被丢弃 + 超时只杀直接子进程(2026-12-15 实证)

- **现象**:把 colcon 构建放进任务脚本的 `await sh("bash build.sh", {timeout_ms: 3600000})`,任务在整 600 s 到终态并报 critical;`build.sh` 的 flock→pixi→colcon→make→cc1plus 全部还活着并把构建跑完(`Finished <<< irail_local_planner [22min 19s]`),但脚本后半段(BUILD_RC、检查器、闸门标记文件)没有执行,日志只剩 START 行与 tail 进程在 colcon 退出后吐出的末 60 行。同一晚换了 `timeout_ms: 3600000` 再犯一次,仍在 600 s 醒。
- **根因一(选项丢失)**:`sandbox-host.ts` 把 `SandTool[]` 原样挂成 globals,execute 里注释写明"globals 默认传第一个实参"——`sh(cmd, opts)` 的 `opts` 被静默丢弃,只有对象形式 `sh({cmd, cwd, timeout_ms})` 生效。工具说明(bg_task_start 的 description)写的却是两参形式 `await sh(cmd,{cwd,timeout_ms})`,与实现不一致。
- **根因二(只杀直接子进程)**:`runSh` 超时回调 `child.kill("SIGKILL")` 只作用于 `bash -c` 直接子进程;`bash -c "bash x.sh"` 对单条简单命令会 exec,直接子进程就是脚本 bash 本体,其后代成孤儿继续跑。超时上限 `SH_MAX_TIMEOUT_MS = 30 min`(默认 10 min),所以任何构建都放不进一次 `sh`。
- **处置**:(1) 用法——长作业按 watchdog skill 标准调用序列在普通 bash 调用里 `nohup … & disown` 分离启动,任务只轮询日志/PID;`sh` 只放 30 分钟内能结束的探针与补跑步骤;(2) 判读——任务终态报失败而日志无 DONE 行时,先 `pgrep -f '<脚本>[.]sh'` / `kill -0 <colcon pid>` 看后代是否还活着,活着就改挂轮询看护、结束后手动补跑脚本后半段,不要重起构建(会与孤儿抢同一棵构建树);(3) 待办——`sh` 原语接受第二个实参 `{cwd, timeout_ms}` 并合并进对象(一行改动),使实现与工具说明一致;改动需 `/reload` 生效,会取消名下任务,当晚会话未做。

## 10. 参考

- pi 0.99.0/0.99.1 CHANGELOG:github.com/earendil-works/pi(packages/coding-agent/CHANGELOG.md)
- 扩展 API 文档:packages/coding-agent/docs/extensions.md(Tool exposure / ctx.executeTool / prepareLoadout 各节)
- codemode 文档:packages/coding-agent/docs/cli.md(Enable codemode / How codemode works 各节;`store/load` 跨调用状态、`timeout_ms`、bash 结构化结果 1MiB + `full_output_path`)
- watchdog skill:`~/.pi/agent/skills/watchdog/SKILL.md`(退出码表、调度曲线、多实验拓扑、边界与注意)
- 本机升级记录:OpenViking 事件记忆"2026-09-30 Windows 主力机 pi 从 0.87.1 升级到 0.99.1"
- 相关偏好:工具接口设计哲学、watchdog 设计取舍(bash + 常用组件,不引入重型运行时)
