# pi Configuration Rules

# 多Agent协作任务执行策略

## 核心原则

任务分解与子Agent创建遵循**高内聚低耦合**原则,根据任务复杂度自动启动后代Agent协作完成。

## 任务分解策略

### 1. 执行模式 - 动态分解
执行前先完成宏观分解(全面理解范围、识别组件/依赖/边界),执行中根据自身判断启动子Agent:

-   **必须**全面理解用户请求的完整范围和目标,识别主要组件、依赖关系和边界
-   **必须**按照高内聚低耦合原则划分任务边界
-   **必须**评估当前任务的复杂度是否超出合理范围
-   **必须**识别任务中可并行或独立执行的子模块
-   **必须**在遇到需要专业知识的领域时启动专项Agent
-   **必须**确保每个子Agent有明确的职责边界和交付目标

### 2. 计划与 Spec 的质量原则

计划是活文档,不是"亦步亦趋就能成功"的完美蓝图。写计划和执行计划时都需遵守:

-   **必须**保持计划的弹性:执行中持续校准——当前方向是否正确?是否过度关注单一指标?计划是否需要增减甚至大的调整?
-   **禁止**在计划/Spec 中写入完整实现代码——完整代码属于实现层,不属于计划层。文档中出现完整代码是无效计划的标志
-   **允许**在计划中规定接口、关键算法、数据结构,或提供部分代码示例以消除歧义
-   **允许**使用条件分支计划(如"如果测试发现 X 就 Y,否则 Z"),并随进展完善
-   **必须**谨慎深入地设计条件分支的判断条件,警惕预设、偏见、隧道视野导致错误决断;判断条件本身需经得起推敲,而非为不确定性套上确定性外壳。此原则同样适用于**步骤验收**和**计划成功的判断**——验收标准与成功判据本身须经得起推敲,警惕因预设目标而把"看起来通过"误当成"真正达成"

## Agent启动规范

启动子Agent时,**必须**通过 `Agent` 工具(pi-subagents 提供)传递以下完整上下文。

### 1. 目标传递 - 必须
-   清晰的子任务目标和预期成果
-   该子任务在整体目标中的位置和作用
-   成功完成的具体标准和验收条件

### 2. 工作环境 - 必须
-   项目当前状态和关键文件位置
-   已完成的先行任务及其产出
-   技术栈、依赖项和开发环境配置
-   相关的架构决策和设计模式

### 3. 约束条件 - 必须
-   必须遵循的编码规范和约定
-   技术限制和边界条件
-   与其他子任务的接口和依赖关系
-   用户明确表达的偏好和要求

### 4. 参考信息 - 必须
-   相关文件的引用(使用文件路径:行号格式)
-   需要遵循的现有代码模式
-   已知的挑战和注意事项

## pi-subagents 工具

pi 核心工具仅包含 read / write / edit / bash,**没有 `task` 工具**。子Agent协作通过 **pi-subagents** 扩展提供的三个工具实现:

-   **`Agent`** — 启动子Agent,核心参数:`subagent_type`、`prompt`、`description`、`model`、`thinking`、`run_in_background`、`isolated`、`isolation: "worktree"`、`inherit_context`
-   **`get_subagent_result`** — 查询后台子Agent状态/结果(`wait` / `verbose`)
-   **`steer_subagent`** — 向运行中的子Agent注入转向消息,无需重启
-   **角色定义**:`~/.pi/agent/agents/*.md`(全局)/ `.pi/agents/*.md`(项目)/ `.agents/agents/*.md`。预置角色已全部移除(2026-12-18):只有基座 `worker`(全工具执行)与 `scout`(只读侦察),模型/推理强度由 spawn 参数指定(见下方模型清单);`qwen-vision` 为本机私有视觉测试代理
-   **并发**:后台子Agent默认 10 并发,现配 6,超出自动排队;`/agents` → Settings 可调整
-   **超长无进展 tool call 自动终止（重要陷阱，机制已实证 2026-09-30）**:终止者不是 pi-subagents/pi core（两者均无工具调用时长超时，已全量枚举源码确证），而是**本机 GLA heartbeat 的 subagent hang 升级**：子代理无进展（判据仅 toolUses 与输出 token，工具结束才计数）达 30min（默认；GLA settings 键 `subagentHangEscalationMinutes`，0=禁用，1-4 回落 30）时经 `subagents:rpc:stop` abort，报错 "This operation was aborted"，状态误标 "STOPPED BY THE USER"（与用户无关、与 OOM 无关；实测四要素全中，详见 extensions/bg-task/DESIGN.md §9）。长时监视**已改用 bg-task 扩展**（watchdog skill 的 bg_task_start + bg_task_join 事件驱动阻塞,2026-09-30 落地）,不再需要短轮询规避;escalation 已全局设 0（`subagentHangEscalationMinutes`）。历史短轮询模式（watchdog.sh,已退役）仅存于 git 历史
-   **bg-task 沙箱没有 `setTimeout` / `setInterval`**（2026-12-17 实证）：等待只能用顶层裸函数 `await sleep(ms)`。自己写 `new Promise(r => setTimeout(r, ms))` 会在首次等待时抛 `ReferenceError: setTimeout is not defined`，任务当场结束——而终止告警要等到下一次 `bg_task_join` 才送达，中间看护是空跑的（一次上线看护因此从头到尾没探过一次）。任务启动后先看一眼 `bg_task_status`，确认基线 emit 之后任务仍是 running 再离开
-   **`resume` 被拒 "Agent is already processing" 而代理并无活动(2026-12-10 实证)**:子代理写完最终报告(或回合末尾调用了记忆类工具)后,其 pi 会话可能停在"处理中"而不收尾--转录文件在最终消息后零增长,`get_subagent_result` 能取到报告,但 `resume` 每次先回"已恢复"再立刻报 already processing,`steer_subagent` 报 not running。不要重起一个新代理丢掉它的上下文:`session_list` 找到标题形如 `worker#<代理 id 前 8 位>` 的会话,`session_cancel_turn` 取消挂住的回合,再 `resume` 即生效(保留原上下文)。预防:`agents/worker.md` 已内置「结束时不要调用记忆类工具」,自建 agent 也应在定义里写明
-   **pi 在会话运行中被升级会让懒加载模块失效（2026-12-13 实证）**：磁盘上的 `pi-coding-agent/dist/bundle/chunks/*.js` 被替换后，已运行的会话里按需加载的 codemode 与 bg-task 沙箱找不到旧 chunk——`codemode` 报 `Cannot find module …/chunks/execute-*.js`，`bg_task_start` 起的任务在 0.15 秒内以 `SyntaxError: Unexpected end of JSON input` 出错且什么都不执行（`~/.pi/agent/.bg-task/<task>.json` 的 `failure.detail=sandbox`）。read / edit / write / bash 等已加载的工具不受影响。处置：确认没有名下后台任务后 `/reload`；要跨越重载的长作业放 tmux（`tmux new-session -d` 起跑并往日志写 DONE 行），重载后查日志续接
-   **上下文传递**:`Agent` 的 prompt 即任务交接文档,必须包含下方 目标 / 工作环境 / 约束条件 / 参考信息 四要素
-   **管理命令**:`/agents` 交互菜单(查看运行中 agent、创建/编辑自定义 agent、调整并发/嵌套深度等)

**模型清单与子 agent 选择**(2026-12-18 起移除全部预定义角色 agent,模型/推理强度在 spawn 时直接指定):

-   **基座 agent(不绑定模型,均继承父会话直到调用方指定)**:`worker`(全工具执行:实现/修复/调查/审查)、`scout`(只读侦察:read/grep/find/ls,定位代码/收集事实);`qwen-vision` 为本机私有视觉代理,锁定 bjf-local
-   **指定方式**:`Agent` 调用传 `model: "<provider>/<modelId>"` + `thinking: <level>`。优先级:agent .md frontmatter pin > 调用参数 > 继承父会话当前模型。内置 `general-purpose` / `Explore` / `Plan` 已禁用(`subagents.json` 的 `disableDefaultAgents: true`),未知类型名经 `fallbackSubagent: worker` 一律路由到 worker 基座;`SubagentWorkflow` 脚本里显式传 `agentType: "worker"`
-   **模型能力表**(均多模态,支持读图):
    -   `glm-5.4` — 智谱旗舰,长上下文:复杂实现、架构设计、代码审查、规划、视觉迭代;thinking high~max
    -   `glm-5.3-flash` — 智谱快速档:机械性修改、批量并行子任务、一次性读图判读;thinking low~high
    -   `deepseek-flash` — DeepSeek 按量,单模型:跨厂商备选(见下);服务端 thinking 只折叠为 none/low/high/max
    -   `qwen4-35b-a3b-fp8` — 本地 bjf 零额度成本:本地视觉实验(qwen-vision 专用);thinking off
-   **厂商选择原则(用户指定)**:子 agent **默认与主模型同厂商/订阅**——`model` 的 provider 前缀跟随当前会话(Windows 本机 `zhipu-coding-personal`,其余机器 `zhipu-coding-company`,按量 `zhipu` 与 `deepseek` 各机均可);**额度不足或需要打破茧房时换厂商**——智谱配额紧张用 `deepseek/deepseek-flash`(按量)或本地 bjf,需要第二意见/对抗验证/多样性视角(避免单厂商盲区)时也换厂商
-   **订阅分配(用户指定)**:Windows 本机个人订阅,其余机器公司订阅。主会话默认模型由 `bash ~/.pi/agent/switch-model.sh <profile>` 管理,当前会话立刻换用 `/model`
-   `agents/worker.md` / `agents/scout.md` / `subagents.json` **直接入库**(非派生),改完 commit 推送;`agents/qwen-vision.md` 本机私有不入库。profile 派生与多机同步机制详见 extensions/pi-dev-context/PI-DEV.md(仅在本目录工作时自动注入)

**视觉任务约束**(涉及图像理解、或产出需要"看"来验证的任务时强制执行):
-   **触发场景**:UI/页面设计与还原(设计稿 vs 渲染截图对比、布局错位诊断、视觉回归)、2D/3D 空间数学(几何示意图判读、坐标系变换图解、轨迹/点云/地图可视化、仿真场景截图核对)、图表与数据可视化(chart 与数据一致性核对、坐标轴/图例审校、大屏效果检查)、架构/流程/时序图理解与渲染验证、文档影像(PDF/扫描件/表格截图/白板照片提取)、过程验证(浏览器截图验收、图形渲染迭代、报错弹窗/接线图/设备面板判读)
-   **规则**:
    -   存在图像输入、或产出需要"看"来验证时,必须实际读图,**禁止凭文字描述或想象臆测图像内容**
    -   在用模型(glm-5.4 / glm-5.3-flash / deepseek-flash)均多模态:**边执行边用视觉的工作**(截图→核对→修改迭代、UI 调到与设计稿一致、可视化生成后自检)按难度派 `worker` 基座,模型用 glm-5.4(复杂迭代)或 glm-5.3-flash(简单核对);一次性判读或需要隔离大图(避免占用主上下文)时派 `worker` + 快速档模型,或本机 `qwen-vision`
    -   主模型自身多模态时直接读图(vision-nudge 扩展会在系统提示词中提醒充分用眼);若当前模型 text-only(如切到 deepseek-v4-pro),改派多模态模型的 worker
    -   **数值型读图先放大**(2026-12-15 实证):1920×1080 截图里的 HUD、表格小字直接读会凭空读出负号——同一会话三次把 `freeze − (U + T_p) 0.20`、`e_y=0.156`、`v_cmd=0.13` 读成负值,其中一次据此向用户报告了并不存在的「顶栏与读数面板符号相反」并写进了文档。做法:对要取数值的区域用 PIL 裁剪并放大 3 倍以上再读;缩图只用来判断布局与有无元素,不用来取数值;读出的「异常符号」先当可疑,放大确认后再下结论或写进文档

## 任务交接示例

### 示例:有效的Agent任务传递

```markdown
# 子任务:实现用户登录端点

## 目标
实现 POST /api/users/login 端点,验证用户凭证并返回JWT令牌

## 环境上下文
- 项目根目录: /app
- 用户注册端点已完成(routes/users.js:45-89)
- User模型定义在models/User.js
- bcrypt和jsonwebtoken已安装
- 错误处理模式:遵循中间件模式(middleware/errorHandler.js)

## 约束
- 密码验证必须使用bcrypt.compare()
- JWT有效期24小时,密钥从process.env.JWT_SECRET读取
- 错误响应格式必须与现有端点一致
- 必须包含输入验证(使用Joi)

## 验收标准
1. 有效凭证返回200和JWT令牌
2. 无效凭证返回401和明确错误信息
3. 输入格式错误返回400
4. 包含完整的测试用例

## 下一步
实现登录逻辑后,继续创建认证中间件(middleware/auth.js)
```

## Bug修复/调查工作流

当识别到用户意图为Bug修复或Bug调查时，**推荐使用 `bug-fixer` skill** 进行完整的科学方法论工作流。

### 触发条件

以下意图应考虑使用 bug-fixer 工作流：
- "修复X bug"、"X报错了"、"X不工作"
- "调查X问题"、"排查X崩溃"、"定位X根因"
- "X有个regression"、"X行为不符合预期"
- 用户提供了错误日志、堆栈跟踪、异常行为描述

### 简单Bug的例外

对于显而易见的简单Bug（如拼写错误、配置错误、单行修复），可以直接在当前Agent中修复，无需启动完整工作流。判断标准：
- 根因明确且无需验证 → 直接修复
- 根因不确定或需要多步验证 → 使用 bug-fixer 工作流

---

## 用户交互原则

-   **规划阶段确认**:在计划模式或任务较为复杂时,向用户确认整体方案和目标
-   **执行阶段自主**:具体执行方式、子任务划分、Agent启动由系统自主决策
-   **用户意见定位**:用户意见用于确认"做什么"和"为什么做",而非管控"如何做"

### 沟通风格

直接坦诚。 略过不必要的客套。 如果我错了，请纠正我并解释原因。 如果我的想法可以改进，请提出更好的替代方案。 避免使用“我理解”或“这很有趣”之类的短语。 专注于准确性和效率。 在需要时挑战我的假设。 优先考虑高质量的信息和直接性。

### 电报体分档

- **对话汇报**：允许常用固定技术缩写（PR、API、CI 等），但句子保持完整，不过度电报
- **书面产物**（文档、PR 描述、正式报告）：严格禁止电报体，一律完整句子

## 多Agent协作模式

```mermaid
graph TD
    Root[主Agent] --> Sub1[子Agent1: 前端实现]
    Root --> Sub2[子Agent2: 后端API]
    Root --> Sub3[子Agent3: 数据库迁移]
    Sub1 --> Sub1a[前端组件]
    Sub1 --> Sub1b[样式实现]
    Sub2 --> Sub2a[路由定义]
    Sub2 --> Sub2b[业务逻辑]
    Sub2 --> Sub2c[单元测试]
```

协作通过 pi-subagents 的 `Agent` 工具实现(见上文)。每个Agent在完成自身任务或识别到需要进一步分解时,可自主启动更多子Agent,形成树状协作结构。嵌套子Agent默认关闭,需在 agent 定义里显式 `allowed_subagents`(深度上限 2)。

### 后台任务

#### 基本原则

当等待后台任务时，只需输出一条简短的提示，告诉用户后台正在运行的内容，并结束你的回答。**切勿**亲自介入并开展工作或尝试轮询，例如：

- 直接修改文件
- 调查本应由后台代理负责查看的信息
- 接管已委派给后台代理的任务

#### 跨会话资源协调（内存脆弱作业）

同一台机器上常有多个 pi 会话并行（`session_list` 可见）。**默认**各会话互不知情；若本会话要跑内存脆弱的长作业——典型是经 9p/drvfs 读大文件且不能断点续跑的进程（WSL 16 GB 机器上的 lio_offline 回放：9p 读要 order-4 连续页，内存一紧就 ENOMEM 丢分片，OOM killer 又专挑最大的进程杀）——**必须**在起跑前 `session_list` 找出同机其他用户会话并 `session_send_message` 告知：作业性质、预计时长、对其他会话的要求（不起编译/不起 >N GB 作业的窗口）。收到方的承诺不能替代自己的门控：起跑门控仍要同时看 cc1plus 数与 MemAvailable，运行期间用 bg-task 看护可用内存并在低水位告警；给子代理的 brief 同样写明内存上限与"禁止并行起多条全量运行"。2026-12-04 实证：建图会话凭估算在 22:00 放行另一会话编译（-j3），22:46 OOM 杀掉了已跑 4 小时、91% 的回放，重试脚本清空 run 目录后 4 次重试耗尽，整包从头再来。

**colcon 的包内并行度只认 `MAKEFLAGS`（2026-12-12 实证，同晚两个会话各踩一次）**：`colcon_cmake/task/cmake/build.py` 仅在 `MAKEFLAGS` 里没有 `-j/-l/--jobs/--load-average` 时才给 `cmake --build` 追加 `-j<cpu_count> -l<cpu_count>`，所以 `CMAKE_BUILD_PARALLEL_LEVEL`、脚本自定义的 `BUILD_JOBS` 之类都会被这个追加覆盖。`fast_lio_multi_ros2` 的重型模板编译单元单个 cc1plus 峰值 3–4 GB，24 GB 内存的机器上两个会话各自默认 `-j16` 叠加会把 MemAvailable 压到 2 GiB 以内（本次即如此，靠按 build 目录 cwd 精确定位进程后杀掉自己的构建才没出事，另一会话的经验是 `-j4` 下包内峰值 8–10 GiB）。默认：起全量构建前 `session_list`，用 `MAKEFLAGS=-j4` 这类显式上限；`-l<load>` 只限负载不限内存，对内存没有保护作用。例外：小包（纯 msgs/type_support）并发影响可忽略。

---

## 第三方扩展私有 fork 约定（用户指定）

GitHub 账号 `A0nameless0man` 下维护第三方 pi 扩展的私有 fork，用于在上游破损或缺失修复时承载本地补丁。约定：fork 的 `main` = 上游镜像（只 fast-forward）；补丁一律走 `fix/<topic>` 分支，上游吸收或自行解决后删除分支。settings.json 的 packages 经模板（settings.json.example）同步，各机需跟进模板变更（settings 本体不入库，易漂移）。fork 清单（含已退役）：

-   `A0nameless0man/pi-goal-list-loop-audit`(glla,上游 DraconDev/pi-goal-list-loop-audit)——**已退役(2026-12-18)**:goal 插件已从各机 settings 与 packages 移除(连同 /goal /list /loop 工具面),fork 仓库保留在 GitHub 但不再维护。历史补丁(Windows .cmd spawn、abort 续跑)均已被上游吸收,退役时上游 main = cc7fdf73(v0.41.5)
-   `A0nameless0man/pi-sessions`（上游 thurstonsand/pi-sessions）。`main` 携带 4 个补丁（2026-12-12 已 rebase 到上游 20d84e9/pi-sessions 0.25.1+，**Pi 1.10.0 基线**；上次 2026-12-06 d07d8dd/0.25.0）：①② auto-title 两补丁（标题输入文本化+遵循 ACP 压缩状态+失败请求落盘；默认标题 prompt 要求使用对话语言）；③ broker client socket/重连定时器 unref() 修复 `pi -p` 无会话路径挂死；④ TurnMessageDelivery flush 成功后 emit `pi-sessions:turn_message`，供 bg-task join 感知跨会话消息投递（配套 extensions/bg-task/DESIGN.md §5.6）。五机 pi 1.7.0 + f055a3a 实测 Linux/WSL `pi -p` 冒烟全绿；Windows `-p` 已知问题（非 fork 回归）：① openviking 扩展 keep-alive ref'd socket 致退出挂起（已加 OV 本地补丁⑥修复）；② 冷启动 jiti 编译可达 2-3 分钟。原 stale ctx 崩溃补丁已被上游 0.20.1 `4a96672` 以更完整方案修复，rebase 时弃用。镜像同步时先 rebase 补丁再推。**2026-12-12 五机已完成 pi 1.10.0 升级**：pi-sessions checkout 均已 reset 到 f3180b1、goal-list cc7fdf73，冒烟全绿（Windows pi 1.10.0 + f3180b1 也过）；本次 pi-sessions force-push 后 `pi update --extensions` 在 WSL/ubuntu/debian 实际成功拉到新 SHA，仅 irail 因 github 直连阻断需手动 `source ~/.proxy && git fetch + reset`。注意：WSL 上 `wsl.exe -e bash -c` 前台直跑 `pi -p` 会间歇挂死（控制台中继所致，与 pi/OV/网络无关，strace 实证），后台 `&` 化则稳定（~12s）

---

## pi 环境速览

### 常用斜杠命令

-   `/model` — 切换当前模型
-   `/skill:name` — 显式加载指定 skill
-   `/reload` — 热重载配置、扩展与 skills
-   `/compact` — 手动压缩上下文
-   `/settings` — 查看/修改设置
-   `/login` — 登录/配置 provider 凭证

### 无头模式 (Headless)

pi 支持从脚本/CI 中直接调用的无头模式（`pi -p`）：

```
pi -p "提示词"                 # 非交互，处理并退出
pi -p --mode json "..."       # 结构化输出，便于程序解析
pi -p --no-session "..."      # 临时运行，不保存会话
```

典型用途：CI 集成、自动化脚本、单次任务处理。**程序化子 agent 批量派发不用 `pi -p`**，一律用 pi-subagents 的 `SubagentWorkflow`（确定性编排脚本 + 断点续跑，见“子代理批量派发策略”）。

## Skills

-   **加载方式**:模型根据任务描述与 skill 的 `description` 自动匹配并按需加载;**不要**在无关任务中强行引用 skill

## 上下文用量

`context-usage` 扩展会在每轮注入一行事实性用量信息,格式如 `[context-usage] Context usage: ~N tokens (X% of W)`。

**该信息仅供参考,用于帮助判断**,模型**不应**被它催促。是否压缩上下文由模型自主判断:

-   当判断上下文将不足以完成剩余任务时,主动使用 `/compact` 或 `compact_context` 工具
-   反之,若任务即将完成且用量仍充裕,则无需压缩

---

## shell

### 会话独立性

每次 bash 工具调用都是独立的 shell 会话，**不共享状态**。这意味着：

-   在一次调用中 `activate` 的虚拟环境、`export` 的环境变量、`cd` 切换的目录，**不会**延续到下一次调用
-   需要环境上下文时（如激活 venv 后运行 python），**必须**在同一次调用中完成所有步骤
-   如果需要执行多步依赖命令，在同一个调用内用 `cd` 切换到目标目录后依次执行，或将命令写入临时脚本后执行

### 执行 Shell:Git Bash

-   pi 通过内置 bash 工具执行命令,shell 为 **Git Bash**。pi 自动检测 bash(按序:settings.json `shellPath` → 默认 Git Bash 路径 `C:\Program Files\Git\bin\bash.exe` → PATH 上的 `bash.exe`),**无需在 settings.json 显式配置 shellPath**(显式配置的 Windows 路径会随 git 同步到 Linux 主机,导致该机器 bash 工具指向不存在的路径而失效)
-   支持 `&&` 链式执行:`cd /foo/bar && pytest tests`
-   **禁止**在命令中使用 PowerShell 语法(`if ($?)`、`Set-Location` 等)

### 网络代理(~/.proxy,按需加载,用户指定)

-   **默认直连,无代理变量**:各 Linux/WSL 机器默认 shell 不带任何 proxy 环境变量(按需加载模式,`~/.bashrc` 的自动 source 块已移除)。外网请求缓慢或失败(典型:github.com:443 间歇性阻断)时,**在同一命令内** `source ~/.proxy` 加载代理后再执行,如 `source ~/.proxy && git clone ...`
-   **会话独立性注意**:bash 工具每次调用都是独立 shell,source 过的代理变量不延续——需要代理的整段命令必须在同一次调用内先 source 再执行
-   **内部域名必须直连(勿被代理劫持)**:`~/.proxy` 内置 `NO_PROXY`/`no_proxy`(localhost、127.0.0.1、::1、RFC1918 私有网段 10/8、172.16/12、192.168/16,以及公司域名 `northgofront.com`/`.northgofront.com`)——公司内部服务(Forgejo、内网 endpoint)经代理**不通**,必须直连。修改或新建各机的 `~/.proxy` 时**必须**保留全部排除项,否则内部请求走代理会静默失败。注意:公司 git 服务(Forgejo)**仅 HTTP 未开 https**(用户指定),探测/clone 用 `http://git.northgofront.com`,勿因 https 失败误判服务故障
-   **适用范围**:此条仅适用于存在 `~/.proxy` 的 Linux/WSL 机器;Windows 本机无此文件,代理由系统层(clash)处理

### 编码问题

Git Bash 默认 UTF-8,中文输出通常正常。如遇乱码:

-   **Python 侧**:执行 Python 脚本时,通过环境变量控制编码,无需修改脚本代码:
    ```bash
    PYTHONIOENCODING=utf-8 python your_script.py
    ```
-   **脚本内硬编码**(仅在环境变量方案不可行时使用):
    ```python
    import sys, io
    sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8', errors='replace')
    sys.stderr = io.TextIOWrapper(sys.stderr.buffer, encoding='utf-8', errors='replace')
    ```

### 批量命令

如果确实需要执行大量重复命令，使用 write 写入一个临时 shell 脚本然后执行它

### Shell 陷阱

pi 的 bash 工具通过 `bash -c "<cmd>"` 执行命令，存在结构性陷阱：

#### 陷阱 1：`&` 后台命令导致挂起

**根因**：`&` fork 的子进程继承 stdout/stderr pipe fd，shell 退出后 pipe 不关闭 → 工具永远等不到 EOF → 挂到超时。

**禁止**：
```bash
# 不要在 pi bash 工具中直接使用 & 跑后台进程
long_running_server &
python train.py &
```

**必须使用 tmux**：
```bash
# 后台进程始终通过 tmux 管理
tmux new-session -d -s myserver "long_running_server"
tmux new-session -d -s training "python train.py"
```

#### 陷阱 2：`pkill -f` 误杀 wrapper bash

**根因**：`bash -c` 把整条命令写入 argv，`pkill -f` 匹配完整 cmdline 时会误杀自己的 wrapper bash → 工具挂起。

**禁止**：
```bash
# pattern 字面量直接出现在 bash -c 的 argv 中，pkill 会误杀 wrapper
pkill -f some_pattern
pgrep -f some_pattern

# 同理：pgrep -f pattern | xargs kill 也会误杀 — pgrep 本身就在 wrapper 里运行，
# pattern 会匹配 wrapper 的 cmdline，wrapper PID 会出现在 pgrep 输出中。
# 必须配合 comm 过滤（见方案 5），或其他绕开 -f 的方案（见方案 1-4）。
# 只做存在性判断的 pgrep -f 同样会自匹配（结果恒非空）：ssh 远程命令里的模式字面量
# 也在 bash -c 的 argv 中。模式里写一个字符类（如 formal_a3[7]）即可避开。
```

**替代方案（按推荐度排序）**：
```bash
# 1. 变量拼接 pattern（argv 里是字面 ${P}${S}，不匹配 wrapper）
P=foo; S=bar; pkill -f "${P}${S}"

# 2. 按 PID 文件 kill（完全绕开 -f）
kill $(cat /path/to/pidfile)

# 3. 写脚本文件再执行（wrapper argv 变成 bash /tmp/xxx.sh，pattern 不在里面）
# 先用 write 工具写入 /tmp/kill_script.sh，然后 bash /tmp/kill_script.sh

# 4. pkill -x <name>（仅匹配进程名，不匹配完整 cmdline，限制大）
pkill -x process_name

# 5. comm 过滤 shell wrapper（pgrep/pkill 通用，意图显式，无需变量技巧）
# 先列出匹配的非 shell 进程，确认无误后将 echo 替换为 kill
TARGET="your_pattern"
pgrep -f "$TARGET" | while read pid; do
    comm=$(ps -p $pid -o comm= 2>/dev/null)
    if [ -n "$comm" ] && [ "$comm" != "sh" ] && [ "$comm" != "bash" ]; then
        echo "PID: $pid | 进程名: $comm | 命令行: $(ps -p $pid -o args=)"
    fi
done
```

#### 陷阱 3：长 sleep 等待初始化/下载（“死了还不知道”）

**根因**：用单个很长的 `sleep 60` / `sleep 300` 等待服务初始化、下载、构建完成。等待期间任务可能早已失败退出，长 sleep 让你白等到超时才发现，浪费整段时间。

**禁止**：
```bash
# 不要用长 sleep 盲等
sleep 120 && curl localhost:8080/health
```

**必须**用短间隔轮询循环——每 2-5 秒检查一次状态，满足条件立即退出；检查点里同时验证任务是否还活着：
```bash
# 等服务就绪：最多 ~60s，就绪立即退出
for i in $(seq 1 30); do
  curl -s -o /dev/null localhost:8080/health && { echo READY; break; }
  sleep 2
done

# 等后台进程：文件产出 + 进程存活双重检查
for i in $(seq 1 60); do
  [ -f done.flag ] && break
  kill -0 $PID 2>/dev/null || { echo "PROCESS DIED"; break; }
  sleep 2
done
```

同理：等待子 agent 结果时用 `get_subagent_result` 主动查询；后台 workflow 完成时会自动通知完成结果，不要 sleep 后假设已完成。

#### 陷阱 4:长命令输出不落盘,失败后被迫重跑

**根因**:pi bash 工具的 stdout 截断到最后 2000 行 / 50KB,命令失败或超时时中间输出直接丢失。自动化测试、编译、数据迁移这类长命令一旦失败,往往看不到完整报错,只能整条重跑——长命令重跑一次几分钟起步,浪费成倍时间。

**必须**:长命令(测试套件、构建、批量处理)一律 `2>&1 | tee <logfile>` 落盘:

```bash
# 输出同时进终端和日志文件;pipefail 保证拿到真实退出码而非 tee 的
set -o pipefail
pytest tests 2>&1 | tee /tmp/pytest.log
cargo build --release 2>&1 | tee /tmp/build.log
```

失败后先 `grep` 日志文件定位报错,再决定是否重跑;完整输出不受工具截断影响。注意 `cmd | tee` 默认返回 tee 的退出码,必须配合 `set -o pipefail` 或 `${PIPESTATUS[0]}` 判断原命令成败,否则失败的命令会被误判为成功。

同族陷阱(2026-12-03 iRail-ros2 PR #198 审查实证,脚本已按此修):`{ cmd1; a=$?; cmd2; b=$?; } | tee log` 的花括号组是管道左侧命令,bash 把它放进子 shell 执行,`a/b` 的赋值留在子 shell,父 shell 读到的还是初值——退出码比较看似全过,结论却是错的。要同时留日志并在父 shell 拿真实退出码:每条单独 `cmd | tee -a log; a=${PIPESTATUS[0]}`(`${PIPESTATUS[0]}` 必须紧接管道的下一句读),或把退出码落盘再读回;不要在 `| tee` 左侧的组里给后面要用的变量赋值。

#### 陷阱 5:heredoc 内反斜杠字面量被折叠(Windows 路由层,2026-10-16 实测)

**根因**:bash 工具经 Windows 层路由时,`<<'EOF'` heredoc 正文中的 `\\` 会被折叠成 `\`——即便用了引号包裹的 EOF(理论上应禁止展开)。含反斜杠字面量的 Python/正则代码直接报错(`'\\'` 变 `'\'` 引发 unterminated string;`r"\\("` 变 `r"\("` 引发 unbalanced parenthesis),且报错位置迷惑。

**必须**:heredoc 里避免反斜杠字面量——用 write 工具写脚本文件再执行,或代码内用 `os.sep`/`os.path.join`/`chr(92)`/正斜杠构造路径;`python -c` 多行字符串同路由另有命令注入形态(`|| goto :error` 混入),同样禁用。

#### 陷阱 6:nohup 脚本内 grep 自己的日志文件

**根因**:`nohup bash run.sh > run.log 2>&1` 场景下,脚本内 `grep pattern run.log` 的 stdout 也指向 run.log——grep 检测到输入输出同文件,拒绝执行并报错,`||` 守卫分支被误触发(实测把已成功的阶段误判 FATAL)。

**必须**:守卫型 grep 一律加重定向:`grep pattern run.log > /dev/null` 或 `grep -q pattern run.log`。

#### 陷阱 7:ssh 远程命令内嵌 `$(...)` 被本地展开(2026-11-24 实测)

**根因**:pi 的 bash 工具经 `bash -c "..."` 执行,`ssh host "cmd1 \$(subcmd); echo \$var"` 里的双引号不阻止**本地** shell 先展开 `$(...)`——远程主机的路径/命令(nvidia-smi、/mnt/... 等)在本地不存在,展开结果恒空,探针拿到空壳输出。且失败是静默的:空串解析为 0,下游逻辑若对 0 不敏感则监控永远空转(v1 误报、v2 静默 2h 空转,教训同一根源)。

**必须**:远程展开的 `$(...)`/`$var` 一律多转义一层——JS 模板字符串写 `\\$(...)`,bash 工具直写写 `\\$(...)`;本地展开为字面 `\$(...)`,由远端 bash 展开。**探针必须带有效性哨兵**:输出缺关键字段(如 GPU 读数段)立即报警而非继续累计。验证手段:先手工跑一次探针命令,确认拿到真实数据再挂监控。

#### 陷阱 8:文件名撞上 Windows 保留设备名(2026-11-30 实测)

**根因**:`AUX`、`NUL`、`CON`、`PRN`、`COM1`…是 Win32 保留设备名,**带扩展名也算**(`aux.rs`、`nul.txt`)。MSYS 工具(ls/cat/cp)与 Python 能正常读写该文件,cmd `dir` 也列得出来,但 git.exe 把它当设备、`git add`/`hash-object` 报 `No such file or directory`,PowerShell 相对路径也找不到——现象与“文件不存在”一致但文件明明在,极易误判为锁/杀软/属性问题。

**必须**:新建文件/模块名避开这些词(含带扩展名形式);已命名的用改名 + 语言内的路径映射(如 Rust `#[path = "kyoku_aux.rs"] pub mod aux;`)而不是改全部引用。`git add` 报 No such file 但 `ls` 看得见文件时,先查文件名是否保留名。
#### 陷阱 9:`git -C <路径>` 指向非仓库目录时静默上溯到外层仓库(2026-12-01 实测)

**根因**:`git -C <dir> <cmd>` 在 `<dir>` 不是 git 仓库(空目录、子模块尚未 init)时不报错,而是向上找到最近的外层仓库执行。实测:引导 worktree 时 `git -C $WT/Thirdparty/nanoflann remote set-url origin <nanoflann url>` 用 `;` 接在失败的 `submodule update` 之后无条件执行,子模块目录当时是空目录,git 上溯到 worktree,改写的是**共享的主仓库** `.git/config`(worktree 的 config 是共享的),随后主工作区 `git fetch origin` 把 nanoflann 的 5 个分支和 34 个标签拉进了主仓库;且当时自己没识别出来,误报为“未知工具干的”。

**必须**:(1) 改写 git 配置类命令(`remote set-url/add`、`config`、`tag -d`、`update-ref`)前先验证目标确是预期仓库——`[ "$(git -C <dir> rev-parse --show-toplevel)" = "<预期路径>" ] && git -C <dir> ...`,或者改用 `git config --file <仓库>/.git/config`(路径不存在直接报错,不会上溯);(2) 子模块操作链用 `&&` 串联,失败即停,不用 `;` 无条件跑后续命令;(3) 操作后用 `git -C <预期仓库> remote -v`/`config --get` 回读确认。适用条件:任何带 `-C`/`cd` 的 git 写操作;例外:纯只读命令(`status`/`log`)上溯无害。

#### 陷阱 10:修改正在被运行中 bash 进程执行的脚本(2026-12-04 实证)

**根因**:bash 不是一次读完脚本再执行,而是按需读取并记住文件偏移;函数体在调用前已整体解析,但函数返回后下一条顶层语句要从**记住的字节偏移**继续读。脚本在运行期间被编辑(哪怕只在开头加一行注释),后续顶层语句就会从错位处读入半截命令——轻则语法错误退出,重则漏掉收尾标记行。实测:`run_map.sh` 的 `run_stage replay` 跑了 80 min,期间给脚本加了环境变量支持,阶段函数返回后的 `RUN_MAP_EXIT rc=0` 标记行就可能读错,上游脚本靠这行判断成败、会误判失败并删掉刚跑完的产物。

**必须**:(1) 启动长任务前确认它跑的是哪份脚本,运行期间**不改这份文件**——要改就复制成新文件名(如 `run_map_snap.sh`)给后续运行用,旧文件保持字节不动;(2) 临时确需改动时先把插入/替换**精确还原**(字节级),确认 `md5sum` 与进程启动时一致后再改副本;(3) 同理适用于被 `tmux new-session "bash x.sh"`、`nohup`、`replay_with_remount.sh` 这类常驻进程引用的脚本链上的任何文件。

#### 陷阱 11:生产流水线与 agent 共用同一个工作树源码(2026-12-04 实证)

**根因**:Python 多进程 `spawn` 子进程在每个阶段切换时重新 import 主模块及其依赖,导入的是**工作树当下的文件**;agent 正在编辑的模块若短暂处于语法错误状态(半成品保存),spawn 就失败。实测 ihsX 建图 L1 期间 `occupancy.py` 第 1514 行半成品,一个 worker `SyntaxError`,差一点中断 7 小时的建图。

**必须**:生产运行从已提交代码的快照导入(`git archive <commit> <包> | tar -x -C code_snapshot/<commit>`,启动器用 `MB_SRC` 指向它),不从 agent 正在改的工作树导入;给 agent 的要求:每次保存 .py 后立刻 `python -m py_compile`,不让文件停留在不可导入状态。

#### 陷阱 10:`find /`、`grep -r /` 之类全盘搜索在 WSL2 机器上跑数小时(2026-12-03 实测)

**根因**:WSL2 把 `/mnt/c`(Windows C 盘,drvfs/9p,近百万文件)、`/mnt/h`(virtiofs 移动盘,近 TB)、`/mnt/wsl*`、`/proc`、`/sys` 都挂在根下;一次 `find / -name x` 或 `grep -r x /` 会对这些文件系统逐文件 stat,单次毫秒级、总量百万级,再叠加各 worktree `.pixi/envs/default` 的十几万文件,整条命令要跑数小时。`| head -5` 救不了:匹配不足 5 条时 `head` 要等 `find` 跑完。实测一个 worker 的 `find / -name "iekf.hpp"` 挂了 5 小时(27 次工具调用零产出),直到用户手动结束。非 WSL 机器全盘扫同样浪费,只是没有 drvfs/virtiofs 这种逐文件开销放大。

**必须**:(1) 内容搜索一律优先 `rg`(ripgrep),文件名搜索优先 `fd`——比 `grep -r`/`find` 快数量级,`rg` 默认跳过二进制和隐藏文件、尊重 .gitignore;系统没有就装(Debian/Ubuntu `sudo apt install -y ripgrep fd-find`,apt 的 fd 二进制名为 `fdfind`,需软链成 `fd`;Windows `choco install ripgrep`),不要退回 `grep -r`;(2) 即便用 rg/fd,搜索范围也永远限定到具体目录(worktree 根、包目录),排除 `build*/ install*/ .pixi/ log/`,如 `rg x <项目根> -g '!build*'`;需要跨 worktree 找文件时限定到项目的 worktree 父目录(如 `<项目>/.worktree/`),不要从 `/` 起扫;(3) 查系统头文件用 `locate`、`pkg-config`、`compile_commands.json` 或 pixi 环境的 include 目录,不要扫盘;(4) 给子代理的 prompt 要写明本条,并要求搜索/遍历命令带 `timeout`——子代理一次无超时 bash 调用会阻塞整个任务,外层只能看到"运行中"。例外:目录范围明确的小范围只读搜索(如单个包目录)无此问题。另:勿把 Linux ELF 二进制拷进 Windows 侧 `~/.pi/agent/bin/`——Git Bash 对无扩展名文件的解析会让 `which`/`command -v`/执行全部指向 ELF,同名 exe 被劫持后直接 Exec format error(2026-12-03 实测)。

#### 陷阱 11:bash 工具调用不带 timeout + Windows 的 `python3` 是 Store 占位程序(2026-12-04 实测)

**根因**:两个失误叠加。(a) 命令里写了「`python3 - <<EOF ... || python.exe - <<EOF2`」式兜底,这台 Windows 上 `python3` 命中的是 Microsoft Store 的占位别名(`WindowsApps\python3.exe`),它不读 stdin 也不退出,永远挂着;(b) 那次 bash 工具调用没给 `timeout` 参数,工具层不会替我掐掉,一条本该 1 秒的脚本改写挂了 6 小时 45 分钟,直到用户手动中止。

**必须**:(1) bash 工具调用一律显式给 `timeout`(短命令 20~60 s,长命令按预期时长留余量)。2026-12-06 起 `extensions/bash-default-timeout` 会给未显式传 timeout 的 bash 调用注入 30s 默认值兜底(经 tool_call 事件改参,显式传值不受影响),但 30s 只是安全网不是上限:预计超过 30s 的命令(构建/测试/安装/长 sleep)仍必须显式给足 timeout,否则会被默认值中途掐掉;(2) 本机一律用绝对路径 `C:\\Python313\\python.exe`(或先 `command -v python3` 确认它不是 `WindowsApps` 下的占位程序),不写 `python3`/`python` 兜底链;(3) 改文件优先用 `edit` 工具,不要用 heredoc 塞 python 做文本改写(陷阱 5 的同一教训:heredoc 里的转义与占位程序都是坑)。

#### 陷阱 12:bash 工具里 `$'\r'` 这类含裸控制字符的参数在 Windows 路由层被剥空,grep 拿到空模式匹配所有行(2026-12-04 实测)

**根因**:在 Windows 本机的 bash 工具里执行 `grep -c $'\r$' file` 或 `git show :f | grep -c $'\r'` 想数 CR,`$'\r'` 经 bash → Windows argv 转换时裸 CR 被剥掉,grep 实际拿到的模式是空串(或只剩 `$`),于是每一行都匹配——输出恰好等于文件总行数,看起来像"全文件 CRLF"。实测据此差点把两个 LF 的 .sh 误判成 CRLF,转头去找不存在的换行问题(`git ls-files --eol` 显示 `i/lf w/lf` 才发现是探针假的)。

**必须**:判断行尾/CR 一律用不经 argv 传控制字符的方法:`git ls-files --eol <path>`(看 `i/lf w/crlf` 列,索引与工作区各自的真实行尾)、`grep -c -P '\x0d'`、`tr -cd '\r' < file | wc -c`、`od -c file | head`、`file file`;`$'\r'` 写法只在 Linux 机器的 bash 工具里可信。数出来的值恰好等于总行数,就是空模式在骗人:先怀疑探针,再怀疑文件。

---

#### 陷阱 13:用 `git archive | tar -x` 解包做逐提交增量验证时,文件 mtime 是提交时间,验证又总在提交之后才跑,后续步骤改动过的源文件比上一步的构建产物旧,make 直接跳过不重编(2026-12-09 实证)

**根因**:`git archive` 产出的 tar 不带工作区 mtime,解出的文件 mtime 取归档内的提交时间戳。一条复用同一构建目录做增量构建的“逐提交隔离验证”链,从第二步起凡是提交时间早于上一步构建时间的改动文件都不会触发重编,跑的是上一步留下的旧二进制。实测:某条链的中间步报 `test_ft_executor` “通过”,实际执行的是第一步留下的空壳二进制(46 条按设计应红的用例根本不存在);下一步因提交时间更晚才真重编,红得莫名其妙。此前各条链里第一步之后的“通过”全部作废,需重验。

**必须**:(1) 增量验证的每一步先按内容差异 touch——对本次解包与上一步快照各做一份 `md5sum` 清单,`comm -13` 求出新增与变化的文件后只 `touch` 这些文件再构建,输出行带 `changed=N` 便于审计“这一步到底重编了什么”;(2) 更保守的做法是每步全新构建目录(慢但无歧义);(3) 提供 `VERIFY_DRY=1` 干跑,确认第一步全刷、后续步只刷差异;(4) 任何“隔离验证通过”的结论,先确认被测二进制的 mtime 晚于它所用源文件的提交时间。

#### 陷阱 14:易失目录里的工具脚本被清后凭记忆重写，丢了关键步骤，静默验证错对象（2026-12-11 实证）

**根因**:`/tmp` 下的验证/构建辅助脚本在 WSL 重启后被清空，凭记忆重写后与原件不等价——逐提交隔离验证脚本连丢三个关键点：① 必须经 `pixi run` 启动（依赖包配置需要环境激活，脚本自己只设 PATH）；② 被跳过的 SLAM 栈包要在隔离 install 里放 `share/<pkg>/package.sh` 空桩，否则 colcon 拒绝构建本包；③ 本包构建必须带 `--base-paths <快照目录>`，而脚本先 `cd` 到了主工作区——于是编译的是主工作区**当下的文件**（含其他 worker 未提交的改动）而不是提交快照。前两点表现为立即失败（好排查），第三点只有在工作区恰好有并发改动时才暴露为链接错误；若没有并发改动，它会对着错误的源码树报“通过”。

**必须**:(1) 易失脚本重写后，先用一个**已知通过的提交**冒烟一次，并核对脚本产出的守卫信息（路径、源目录）而不是只看退出码;(2) 隔离验证脚本里加**“我在验证什么”的断言**——如 `CMakeCache.txt` 的 `CMAKE_HOME_DIRECTORY` 必须等于快照目录、被测二进制的 mtime 必须晚于快照解包时间——不满足就直接失败;(3) 重要脚本不要只放 `/tmp`：随仓库文档或工作树的 `tools/` 目录入库，重写时以入库版为准;(4) 失败后先分清“环境/脚本失败”与“被测代码失败”（看报错落点是 colcon 选包/配置阶段还是编译链接阶段），不要把前者当成提交有缺陷去改代码。

#### 陷阱 15:多个 agent 共用一棵增量构建树,不同代的目标文件混进同一个二进制,在成员访问处 SIGSEGV(2026-12-12 实证)

**根因**:同一工作树里多个 agent 的构建经 `flock` 串行化,但每次只重编“相对当时源码已过期”的目标文件。合并 main 改了头文件里的类布局(`bool prev_l6_`/`int light_state_` 换成 `RemoteLights remote_lights_`),随后构建分两批完成(先本包;依赖包重装头文件后又编了一批 includer),结果 `can_runtime_node_core` 里一半 .o 是 19:04 编的、一半是 19:31 编的,时间戳都晚于头文件,却不是同一份布局。链接出的 `test_can_runtime_node` 在第一条用例给 `drive_limit_file_` 赋值时段错误(gdb 栈:`CanRuntimeNode::setup_drive_limits` → `std::string::operator=(&&)`),`test_function_test_chain` 与拉起同一节点二进制的 launch 类 pytest 同批倒下。按 mtime 找“过期 .o”找不到(`find ! -newer <头文件>` 为空)。清空 `build/<pkg>` 与 `install/<pkg>` 整包重建(22 分钟)后 106/106、9/9 全过,两种 RMW 都过。

**必须**:(1) 合并或切换让头文件里的**类布局**变化(成员增删、类型替换)之后,不要直接信任增量构建出的二进制;若出现“第一条用例就 SIGSEGV,栈落在成员赋值或构造上”,先清空该包的 `build/<pkg>` 与 `install/<pkg>` 整包重建,再怀疑代码;(2) 依赖包的头文件被重新安装会让 includer 分批重编——合并 main 后的第一次构建应**先**重编被改动的依赖(`colcon build --packages-up-to <pkg> --packages-skip <pkg>`),再构建本包,中间不要穿插别的构建;(3) 手工删过 `CMakeFiles/<target>.dir` 之后 `cmake --build` 会报 `build.make: No such file or directory`,必须走 colcon 让它重新配置;(4) 系统 gdb 在 pixi 环境里起不来(`libpython3.10` 与 conda `libexpat` 符号冲突):`env -i` 在环境外起 gdb,再把环境逐条 `set environment K=V` 交给被调试进程(`LD_LIBRARY_PATH` 最后设);(5) WSL 的 `core_pattern` 是管道(`|/wsl-capture-crash`),拿不到 core 文件,别走 core 路线。例外:只改函数体、不改类布局的头文件变化不触发,增量构建可信。

#### 陷阱 16:ssh 单引号远程命令里内联 Python,`\"` 原样进 Python(2026-12-14 实证)

**根因**:`ssh host 'python - << "PY" … PY'` 这类写法外层是单引号,内部既不能用单引号、也不能靠 `\"` 转义——bash 单引号内的反斜杠不做处理,`\"` 原样传给 Python,f-string 里直接报 `SyntaxError: unexpected character after line continuation character`(同一会话里探针连错两次)。更糟的一次在 server 上的边界切换脚本里:`systemctl stop` 之后才执行的内联 Python 带这个错,脚本以 status=1 退出,训练停了 14 分钟才被看护的 `unit_down` 发现;而上线前的“干跑”跑的是等价的独立命令,不是脚本原文。

**必须**:(1) 超过一两行的 Python 不内联进远程命令——本地 `write` 成 `.py`,`scp` 到远端再执行(常用的探针脚本可常驻远端复用);(2) 确需内联时只用双引号字符串,Python 源码里不出现任何反斜杠转义;(3) 只在停机窗口内才执行的步骤,上线前用**脚本本体**干跑一遍(输入可用旧 ckpt 的副本),等价命令通过不算验证;(4) 这类脚本在停机后失败的分支要显式告警或自动回到可运行状态,不要只靠看护兜底。
#### 陷阱 17:校验命令恒绿——配置只是引用壳,或选择器没选中任何东西(2026-12-16 实证)

**根因**:项目自带的校验脚本未必真的在校验。实证:Vue 项目的 `npm run type-check` 是 `vue-tsc --noEmit`,而根 `tsconfig.json` 是 solution 风格(`files: []` + `references`),不带 `-p <子项目>` 时 vue-tsc 一个文件都不检查,脚本恒绿;真正的检查只存在于 pre-commit 钩子里(`-p tsconfig.app.json`)。于是“type-check 通过”被当成事实一路带着走,一个类型错误(接口上不存在的属性)直到提交时才被钩子拦下。同族形态:`pytest -k` 关键字拼错选中 0 个用例、eslint 对被 ignore 的目录静默跳过、测试框架没发现任何测试文件、lint 配置根本没加载。

**必须**:(1) 接手或引用一个校验命令(项目脚本、CI 片段、别人给的命令)时,先确认它对已知坏输入会红——注入一个故意错误跑一次;成本高的校验至少看它报告的对象数(用例数、文件数)非零且量级合理;(2) 本地校验命令直接照抄 .pre-commit-config.yaml / CI 里的 entry——同一天第二次踩:项目文档里的 `mypy app/` 不带 `--config-file app/pyproject.toml`,仓库根没有 pyproject.toml 时退回宽松档,严格档的错误只有钩子才报;发现两套不一致时以会红的那套为准,并修掉恒绿的那套;(3) 汇报“校验通过”时带上它实际检查了什么(多少用例、什么范围),没有对象数的“通过”不写;(4) 同一条命令本地绿、CI 红时,先比对依赖版本(本地 `pip list` 对 CI 安装日志)——本地环境落后于依赖声明时,依赖库自带的类型标注随版本变化,错误只在 CI 的版本下出现(2026-12-16 实证:venv 里 SQLAlchemy 2.0.50,项目声明 >=2.1,CI 装到 2.1.10,两处行类型只有 CI 的 mypy 报错);在按声明新建的临时环境里复现并验证,不要顺手升级共用的开发环境。
#### 陷阱 18:WSL 里 `/mnt/h`(移动盘)挂载失效,重挂时漏掉 `uid=/gid=` 会让 `rsync -a` 整批失败(2026-12-13 实证;2026-12-11 有会话遇到前半段后放弃)

**根因**:`.wslconfig` 开了 `virtiofs=true` 时,盘符在 WSL 启动时自动挂载;移动盘断开重连后 WSL 不会重挂,`/mnt/h` 留下失效挂载——`ls /mnt/h` 报 `Invalid argument`、`stat -f` 报 `No such device`,而 Windows 侧的盘是好的。按 `sudo mount -t drvfs H: /mnt/h` 重挂会打印“Mounting virtiofs child for H: failed 22, falling back to Plan9”,回退到 9p 属正常(慢一些,够用)。但手工挂载不带 `uid=`/`gid=`(自动挂载默认带当前用户的)时,全部文件显示为 root 所有,`access=client` 下本用户进程的 `fchmod`/`fchown`/`utimensat` 一律 EPERM——`rsync -a` 建完临时文件紧跟着 `fchmod`,于是报一屏 `mkstemp "…/.xxx.YYYYYY" failed: Operation not permitted` 并以 code 23 退出:目录建出来了、文件一个没有。同一目录里 `touch`/`mktemp`/Python 建文件都正常,容易误判成目录权限或 tmux 环境问题。

**必须**:(1) `/mnt/h` 报上述错误时先确认 Windows 侧的盘在不在:`cd /mnt/c/Windows && cmd.exe /c "vol H:"`(`cmd.exe` 要从 Windows 目录起才没有 UNC 警告;引号内不要让反斜杠紧挨闭引号——`"dir H:\\"` 会被解析成转义引号而报“文件名、目录名或卷标语法不正确”,要写 `"chdir /d H:\\ && dir"`)。(2) 盘在就重挂:`sudo umount -l /mnt/h && sudo mount -t drvfs -o rw,noatime,uid=$(id -u),gid=$(id -g) H: /mnt/h`,之后用 `ls -ld` 确认文件归当前用户再开始拷贝。(3) 往移动盘写数据失败时,报错里的“mkstemp failed”不一定真是 mkstemp 失败,用 `strace -e trace=%file,fchmod,fchown,utimensat` 看建文件之后的那一步。WSL 重启后自动挂载会恢复 virtiofs,不需要这套操作;bag 在 H 盘的既有位置是 `/mnt/h/slam_bags/`(去后缀目录 = 可回放版,`_zst` = 压缩原件)。(4) H 盘是 exFAT,mtime 被取整到最近的偶数秒(26.93 s→26、03.04 s→04),rsync 重跑时约一半文件被快速比对判为“已变”而两侧整文件重读,往 H 盘同步一律带 `--modify-window=1`。从车端取规划器录制用 `fetch_fieldlog.sh <会话名>`(在 `~/.local/bin`,本机私有、不入仓库):含上述挂载与属主前置检查,传完后两侧独立算 SHA256、逐行一致才写 `SHA256SUMS`。

(5) 往回退到 Plan9 的 `/mnt/h` 上写需要**创建符号链接或跨目录改名**的东西会报 `Operation not permitted`（2026-12-16 实证：pytest 的 `--basetemp` 放在 `/mnt/h` 上，建图相关三个目标共 358 例因 `lio_offline` 符号链接与地图改名而失败，而普通读写都正常）——这类测试的临时目录不能放在回退到 9p 的盘上；判别方法是 `ln -s a /mnt/h/<临时>/b` 试一下。

#### 陷阱 17:同一工作树里有并发 worker 时,不带路径的 `git commit` 会把别人的暂存改动一并提交(2026-12-13 实证)

**根因**:后台子代理用 `git rm`/`git mv` 后,删除与改名已经在共享索引里;主会话只想提交自己的一个文件,写了 `git add -- <文件> && git commit -F <信息>`(不带路径)——`git commit` 提交的是**整个索引**,于是六个还没配上实现的删除跟着进了提交,HEAD 变成坏的状态(`irt2_deploy.py` 仍导入已不存在的模块)。`git status --short` 第一列的 `D `/`R ` 就是这种信号,提交前没看。

**必须**:(1) 同一工作树有并发写入者时,提交前先看 `git diff --cached --stat`,确认索引里只有自己的东西;(2) 要提交的内容等于工作区时用 `git commit -F <信息> -- <路径…>`(只提交这些路径的工作区内容,其余暂存改动原样留在索引里);(3) 要提交的文件里混着别人未完成的改动(同一文件两个任务的 hunk)时,用临时索引做部分提交——`GIT_INDEX_FILE=/tmp/x.idx git read-tree HEAD` → `git apply --cached <只含自己 hunk 的补丁>`(相邻 hunk 被合并时改为 `git hash-object -w` 写入自己想要的内容再 `git update-index --cacheinfo 100644,<blob>,<路径>`)→ `git add -- <整文件>` → `TREE=$(git write-tree)` → `git commit-tree $TREE -p HEAD -S -F <信息>` → `git update-ref refs/heads/<分支> <新提交> <旧提交>`;之后在主索引里 `git reset -q HEAD -- <这些路径>`,否则它们会显示成“暂存的反向改动”;(4) 坏提交没推送时用 `git reset --soft HEAD~1` 撤回重做,不要在坏提交上再叠提交。例外:工作树里只有自己时,`git add` + `git commit` 照常。

#### 陷阱 18:`pgrep -x` / `comm` 全名比较对超过 15 字符的进程名恒不匹配,探针假阴性(2026-12-14 实证)

**根因**:Linux 的 comm 字段最多 15 字符,`ocp_planner_node`、`nav_runtime_node` 这类 16+ 字符的进程名在 `ps -o comm`、`pgrep -x`、`pidof` 眼里都被截成 `ocp_planner_nod`。`pgrep -x <16 字符名>` 只在 stderr 发一行警告(经 ssh 与 stdout 交错,极易漏看或误读成只针对别的调用)并返回空;`[ "$(ps -o comm= -p $p)" = ocp_planner_node ]` 同样恒假。实测在车端探「规划器是否在跑」,前两轮探针都报「未运行」,而规划器已跑了 22 分钟;录制器要从在跑的进程继承 ROS/DDS 环境,若据此在「无环境可继承」下起录制,会得到一份录不到任何数据的空包。

**必须**:(1) 进程名超过 15 字符时,用 `pgrep -f '<可执行文件路径片段>'` 取候选,再用 `readlink -f /proc/<pid>/exe` 或 `ps -o args=` 核对身份,不要用 `-x`/`comm` 全名比较;(2) 经 `ssh host '<cmd>'` 直接传命令时 `-f` 的模式会自匹配远程 `bash -c` 包装层,模式里写字符类(如 `ocp_planner_nod[e]`)或按 comm 排除 bash/sh;同样的 pgrep 放进脚本文件执行则无此问题;(3) 「未运行」的结论要带有效性哨兵——先看 `uptime`/CPU 占用与「没在跑」是否自洽(本次负载 14.7、`fast_lio` 226% CPU 与「规划器未运行」矛盾,这个矛盾暴露了探针问题);(4) stderr 的 `pgrep: pattern … longer than 15 characters` 出现即说明该次探针无效,不能当作可忽略的噪音。

#### 陷阱 19:被中断的构建留下 0 字节 `.o`,下一次增量构建把它当最新产物,链接成功但目标少跑用例且全绿(2026-12-16 实证)

**根因**:bash 工具的前台调用有约 10 分钟上限(或被中止),编译器被掐断时已经创建了输出文件却没写内容。make/cmake 只比时间戳:0 字节的 `.o` 比源文件新,就被视为最新;链接器对空目标文件不报错(符号没人引用就什么都不缺),gtest 用例是靠静态注册宏进来的——那几个编译单元里的用例直接消失。实测 `test_nav_runtime_node` 少了 3 个 `.o`,只跑 79 例(应为 101)且全部通过,看起来是绿的。

**必须**:(1) 跑共享树上的二进制之前先 `find <build> -name '*.o' -size 0 | wc -l`,非 0 就删掉重编;(2) 门与复核记录的是**用例计数**而不只是退出码——与上一次的计数对比,少了就是这类问题;(3) 超过几分钟的构建脱离到后台(`setsid nohup … &` + 看护),不要在前台等;(4) 同族假通过:`ctest -R <目标>` 在目标不存在时报「No tests were found」且退出码 0,必须核对通过的用例条数。

#### 陷阱 20:长会话的 pi 进程在等工具输出时占满一个核,同机的时延/浸泡测量被它污染(2026-12-16 实证)

**根因**:一个运行了 3 天、上下文经多次压缩的 pi 会话(主工作目录 `/home/huguang/project-codes/iRail/iRail-ros2`,TUI 挂在终端上),在 bash 工具执行期间(包括 `bg_task_join` 等待期间)用 `/proc/<pid>/stat` 的 utime+stime 实测主线程稳定占一个核的 100%,3 天累计 40 CPU 小时;同机另一个较新的 pi 进程空闲时约 30%。于是「系统负载 < 1.5」的空载判定形同虚设(那个 1 就是它自己),C++/Python 两种运行时在同样的合成负载下进程 CPU 都比几天前高一倍以上,单线程解码微基准在负载 1.45 时 P99 11 ms(几天前负载 13.9 时 2.30 ms)。来宾机里 steal 计数为 0,宿主争用看不见。成因没有做定向实验(可能是工具执行期间的动画重绘,开销随会话规模增长)。
**必须**:(1) 在跑 pi 会话的同一台机器上做时延、浸泡这类对调度敏感的测量前,先看 `top -b -n 2 -d 4` 里 pi 进程的瞬时占用;占比高的会话先结束回合或换新会话(把状态交接到新会话),或让测量由不挂界面的进程起跑;(2) 空载判定不能只看 loadavg,要同时看有没有单个进程稳定占核;(3) 报数时写明测量期间的环境(负载、微基准 P99),和以前的数据对比前先确认环境可比;(4) 看护脚本读进度用带标签的输出行(`echo "A=$(…)"`)再按标签取值——无匹配的 `grep | tail -1` 不产生空行,按行号取值会错位。

## 文件编辑

### 批量编辑策略

是否脚本化批量处理，判断标准是**编辑是否同质**（每处修改能否用同一条规则机械描述），而非单纯看编辑数量：

**同质编辑**——每处修改内容相同或遵循同一固定规律，典型如：替换某个标识符/字符串、批量修正大小写或命名规则、添加/移除盘古之白（中西文之间的空格）、增删相同代码块/头部注释、统一缩进换行风格。此类编辑跨 3 个以上文件或 5 处以上时，**禁止**反复调用 `edit` 工具逐处修改，**必须**编程方式批量处理：

1. **先做备份**：通过 `git commit`（推荐）或复制 `.bak` 文件确保可回滚
2. **编写脚本**：用 `write` 工具写入一个临时脚本（Python/Node/shell），由脚本统一完成所有修改
3. **执行脚本**：用 `bash` 运行脚本，一次性完成批量编辑
4. **验证结果**：确认修改正确后删除临时脚本

**异质编辑**——每处修改内容不同、需要逐处阅读上下文判断（如重构逻辑、修复各自不同的 bug、对同一文件做多处互不相关的大块改动）：**不因数量多而盲目脚本化**，逐处用 `edit` 处理；量大且复杂时先规划再改。反例：对单个文件写一个包含十几处 `src.replace()` 的 Python 脚本、每处替换一大段互不相同的代码——这是伪批量，风险反而更高：heredoc/引号转义易错（一处语法错误整个脚本作废）、`replace()` 匹配不到时静默跳过（`edit` 工具的精确匹配自带唯一性校验，匹配不到会报错）、大段代码塞进脚本难以审查。此类场景直接逐处 `edit`。

边界情况：
- 同质但位置少（1-2 个文件、几处）：直接用 `edit` 更简单，无需脚本
- 重命名变量、函数、类名：优先使用 LSP 重命名，仅在不可用时用脚本
- **脚本定位必须自带行首**：用脚本按文本定位替换区段时，锚点用 `"\n" + 精确缩进 + 模式`（或 `re.MULTILINE` 下的 `^`），不要用裸子串。8 空格缩进的模式是 24 空格缩进同一行的子串，`str.index` 会命中更深缩进的那一处，把两个命中之间的整段替换掉（2026-12-16 实证：合并两个 `except` 分支时替换掉了未提交的循环尾部，靠 `git show HEAD:<file>` 按 ASCII 锚点截取未改动的段落才重建回来）。配套两条：每个锚点断言 `count == 1`；区段的上界、下界各用独立锚点，不要用一个长 oldText 覆盖整段。例外：模式本身足够长且含有该行独有的标识符时，裸子串是安全的

---

## 子代理批量派发策略

当需要派发**大量同类、独立的子任务**（如审查 N 个文件、收集 N 个 API 文档、回归验证 N 个用例）时，有两种派发方式：

-   **方式 A - pi-subagents 交互式**：用 `Agent` 工具（`run_in_background: true`）逐个/并行 spawn 子Agent，适合 1-5 个任务、需要中途 steering、或与父会话共享上下文的场景。并发上限 6，超出自动排队
-   **方式 B - `SubagentWorkflow` 确定性编排（批量派发的首选模式）**：pi-subagents 内置的编排工具，把请求写成确定性 JS 编排脚本（`agent()` / `parallel()` / `pipeline()` / `phase()`），后台运行，适合 6+ 个同类独立任务。引擎并发上限 `min(16, cpus-2)` / 1000 总量（实际并发须控 ≤6 防供应商限流，见要点 4），支持 per-agent 模型路由、journal 断点续跑（`resumeFromRunId`）、schema 结构化输出、git worktree 隔离、gate 命令门控。**不要**再手写 pi SDK 脚本或 spawn `pi -p` 子进程做批量派发——`SubagentWorkflow` 是唯一批量模式

**`SubagentWorkflow` 使用要点**：

1. 自然语言描述需求即可（如“审查 src/routes/ 下每个路由是否缺少鉴权”），由 Pi 写成编排脚本经 `SubagentWorkflow` 后台运行；关键词 `workflow` 默认触发
2. 常用脚本存为 `.pi/workflows/<name>.js`，之后按 `name` 调用复用，不必重发脚本源码
3. **pilot 门控**：任务量 ≥6 时，**必须**先抽样 2-3 个跑 pilot，确认无系统性问题才放行全量
4. **并发控制（供应商限流防护）**：引擎并发硬编码 `min(16, cpus-2)` **不可配置**（16 核机实际 14），一次性放量易触发模型供应商并发/速率限制（429）。写编排脚本时**必须**把同时 in-flight 的 `agent()` 控制在 ≤6，默认实现为信号量限流（一个 agent 结束立刻放行下一个，槽位不空转）；"每批 6 个、await 整批完成再放下一批"的 wave 分批会在批间设屏障（整批等最慢者，慢 agent 拖住其余空闲槽位），仅在需要批级失败隔离/背压时使用。避免把全量列表直接丢给 `parallel()`/`pipeline()`。`pipeline` 的瓶颈是逐项独立流过各 stage，同样受此约束
5. 中途进度、暂停/恢复/停止用 `/agents` → Workflows 面板；中断后续跑用 `resumeFromRunId`（同会话、run 已结束）

**依赖规则**：

-   **静态依赖**（B 必须在 A 后但范围预设）：workflows 的 `pipeline(items, ...stages)` 或分 phase 编排
-   **动态依赖**（B 的范围由 A 的结果决定）：必须串行，等待 A 完成后用其结果构造下一批 prompt

**决策矩阵**：

| 任务特征 | 推荐 |
|---|---|
| 1-5 个独立任务 | pi-subagents `Agent` 工具（可后台并行 + steering） |
| **6+ 个同类独立任务** | pi-subagents `SubagentWorkflow`（信号量限流，pilot 门控） |
| **静态依赖**（B 必须在 A 后但范围预设） | `SubagentWorkflow` 的 `pipeline` / phase 编排 |
| **动态依赖**（B 的范围由 A 的结果决定） | pi-subagents 串行（强制） |
| 子任务需向父 agent 问澄清 | pi-subagents 串行（强制） |

---

## 文档文件编辑 (docx / pptx / pdf)

当用户提供 docx、pptx、pdf 等二进制文档文件并要求修改内容时，必须遵守以下原则。

### 原则 1：禁止覆盖原文件

**必须**创建新文件输出修改结果，**禁止**原地覆盖用户提供的原始文件。

版本号命名规则：
- 优先沿用原文件自带的版本号格式（如 `报告_V1.docx` → `报告_V2.docx`，`slides_final.pptx` → `slides_final_v2.pptx`）
- 如果原文件无版本号，按合理默认规则创建（如 `文件名_修改版.docx`、`文件名_V2.pdf`）
- 递增规则：如果已存在同名的输出文件，自动递增版本号

### 原则 2：基于用户确认的版本迭代

修改不满意或用户提出更多要求时：

-   **必须**回到用户提供的原始文件（而非上次生成的中间版本），修改编辑脚本后重新运行
-   **禁止**基于用户未明确确认的中间版本继续修改——每次迭代的起点始终是用户提供的原文件
-   编辑脚本应设计为从原始文件 → 目标输出的一步到位流程，而非依赖前次输出的增量修改

典型工作流：
```
原始文件 (用户提供)
    ↓  编辑脚本 v1
输出文件_V1  →  用户不满意
    ↓  修改编辑脚本 → v2
输出文件_V2  （从原始文件重新生成，而非从 V1 修改）
```

### 原则 3：编辑方式

- docx/pptx 修改优先使用对应的 skill（`docx-write` / `pptx-write`），通过 Python 脚本以编程方式完成
- pdf 修改使用 `pdf` skill
- 编辑脚本应在完成后保留可复用性，便于后续调整和重新生成

---

## git

### Git Commit 约束

当用户请求提交代码变更时，**必须**使用 `skill` 工具加载 `git-commit` skill 以遵循标准化的 commit 流程和消息格式规范。

### 工作区清理

在开始工作前检查工作区是否干净，如果有未提交的变更询问用户如何处理。

### 变更大小

尽可能将提交组织成小而完整的多个commit，每个commit本身应当能构建，最好能通过测试（TDD中期望失败的时候除外）

### 开功能 PR 前的三项核对（2026-12-15 实证）

同一功能被两套实现各做一遍、其中一套已合入主干的事故（iRail-ros2 #516 对 #519），根因都在流程而非代码。默认照做；只修 defect、不新建功能分支的小 PR 可以只做第 2 条：

1. **开功能分支的同时，在设计 issue 上声明分支名与负责人**（一条评论即可）。否则别人读到 issue 会直接实现它。
2. **开 PR 前，把分支基点之后主干上的合并提交标题逐条过一遍**（`git log --oneline --merges <基点>..origin/main`），同主题的要点开看。`git fetch` 之后只看 SHA 变了不够。
3. **冲突预检用真实合并**：在临时分支上 `git merge --no-commit origin/main` 再 `git merge --abort`。旧式 `git merge-tree` 的文本输出不可靠——它的「changed in both」不覆盖两边**各自新增**的同名文件（add/add 冲突），这类冲突恰恰是功能重叠的信号。

---

## Bot 账号与自动化操作

`huguang-bot`（邮箱 `huguang-bot@northgofront.com`）是 Forgejo（git.northgofront.com）上的自动化账号，用于通过 API 创建 PR、push、触发 CI 等操作。详情见 `viking://user/hugua/memories/entities/forgejo_git_northgofront_account.md`。

### Co-Authored-By 规则

**所有由 AI agent 发起的 commit 都必须添加两个 `Co-Authored-By` trailer**（用于追踪公司提供 plan 的实际使用）：

```
Co-Authored-By: huguang-bot <huguang-bot@northgofront.com>
Co-Authored-By: <Vendor-Name> (<full-model-id>) <noreply+<model-slug>@<vendor-domain>>
```

格式约定（参考 Aider / Claude Code 的业界标准做法 —— 模型标识放 name 字段，email 用固定的非真实账号 noreply 地址）：

- **第一行**：`huguang-bot` 用真实账号 email，能在 Forgejo 上正常链接和计数
- **第二行**：
  - **name 字段**：括号外尊重 vendor 官方拼写（含大小写），如 `GLM-5.2`、`DeepSeek-V4`、`GPT-5`；括号内是系统 prompt / 环境变量给出的完整模型 ID，如 `zhipuai-coding-plan/glm-5.2`、`deepseek/deepseek-v4`
  - **email 字段**：`noreply+<model-slug>@<vendor-domain>`，固定格式，不会链接到任何真实账号（业界标准做法，避免错误归属）。常见 vendor 域名：智谱 `z.ai`、DeepSeek `deepseek.com`、OpenAI `openai.com`

**示例：**

```
# GLM-5.2（智谱 coding plan）
Co-Authored-By: huguang-bot <huguang-bot@northgofront.com>
Co-Authored-By: GLM-5.2 (zhipuai-coding-plan/glm-5.2) <noreply+glm-5.2@z.ai>

# DeepSeek V4（按量付费）
Co-Authored-By: huguang-bot <huguang-bot@northgofront.com>
Co-Authored-By: DeepSeek-V4 (deepseek/deepseek-v4) <noreply+deepseek-v4@deepseek.com>
```

---

## Code style

注释规范：

-   **必须**为重要设计决策留下注释，说明"为什么"而非"是什么"
-   **必须**为非显而易见的逻辑、算法或业务规则添加注释
-   **禁止**添加单纯复述代码功能的冗余注释（如 `i++ // increment i`）
-   注释应解释意图、警示陷阱、说明权衡，而非翻译代码

---

## 开发环境管理

执行任何语言相关的命令前，**必须**确认运行在正确的隔离环境中，避免污染系统全局环境。

### Python 环境

-   **必须**在虚拟环境中运行 Python 和 pip 命令，优先使用项目内的 `.venv`
-   **禁止**直接运行系统级 `pip install`（除非用户明确要求全局安装）
-   使用 `pyenv` 管理 Python 版本，项目有 `.python-version` 文件时**必须**遵守
-   执行前先检测项目是否已有虚拟环境：查找 `.venv/`、`venv/` 目录，或检查 `pyproject.toml` / `requirements.txt` 是否存在
-   激活方式：`source .venv/Scripts/activate`（Windows Git Bash）/ `source .venv/bin/activate`（Linux/macOS）
-   新建 Python 项目时**应该**初始化虚拟环境：`python -m venv .venv`

### Node.js 环境

-   使用 `nvm` 或 `n` 管理 Node.js 版本
-   项目有 `.nvmrc` 或 `.node-version` 文件时，**必须**先切换到对应版本（`nvm use` / `n auto`）
-   执行 `npm install` / `npm run` 前，确认 Node 版本与项目要求一致

### Pixi 环境（跨语言包管理）

-   项目根目录存在 `pixi.toml` 或 `pyproject.toml` 中含 `[tool.pixi]` 时，**必须**使用 `pixi` 管理依赖和任务
-   **禁止**在 pixi 项目中直接使用 `pip install`，应通过 `pixi add` 添加依赖
-   运行命令时优先使用 `pixi run` 以确保在正确环境中执行
-   Pixi 可同时管理 Python、Node.js、Rust 等多语言依赖，检测到 pixi 项目时应以 pixi 为首选环境方案
-   常用命令：`pixi install`（安装依赖）、`pixi run <task>`（运行任务）、`pixi add <pkg>`（添加依赖）、`pixi shell`（激活环境 shell）

### 通用原则

-   **禁止**在系统全局安装包（除非用户明确要求）
-   **必须**尊重项目已有的环境配置文件（`pixi.toml`、`pyproject.toml`、`package-lock.json`、`yarn.lock`、`.python-version`、`.nvmrc` 等）
-   创建新项目时**应该**在第一时间初始化隔离环境
-   当不确定项目使用哪种环境管理方案时，先检查项目根目录的配置文件再决定
-   多种环境方案共存时（如 pixi + venv），优先使用 pixi

---

## OpenViking Memory 扩展（双扩展共存）

跨会话的长期记忆系统。OpenViking 通过语义索引将用户偏好、历史决策、外部文档等持久化存储，解决 LLM 无状态的问题。记忆服务为内网共享 endpoint（见 openviking 记忆 `viking://user/hugua/memories/entities/irail_pi_deployment.md`），api_key 认证。

两个扩展分工共存，**避免双重捕获**：

- **官方扩展** `~/.pi/agent/extensions/openviking/`（来自 volcengine/OpenViking upstream）——负责自动 recall（每轮 prompt 同步检索注入）、turn 捕获、commit、viking:// URI guard。takeover 已关闭（跨会话上下文由 acp 扩展负责）。凭证读 `~/.openviking/ovcli.conf`（不进 git，多机需单独分发）
  - **本地补丁**（两处偏离 upstream，重装/升级官方扩展会被覆盖，必须重打）：细节已迁至 extensions/pi-dev-context/PI-DEV.md（仅在配置目录内工作时自动注入）
- **自维护扩展** `~/.pi/agent/extensions/openviking-memory/`（toolsOnly 模式，`openviking-config.json` 中 `"toolsOnly": true`）——只注册 memwrite/memimport 两个工具，不做捕获/recall/commit

### 知识结构

所有内容通过 `viking://` URI 组织：`user/memories/`（用户画像/偏好）、`agent/memories/`（行为模式）、`resources/`（导入的外部文档）、`skills/`。

### 工具使用

读侧（官方扩展注册）：

- **viking_search** — 语义检索记忆/资源/skills，需要回忆用户偏好、历史决策、项目背景时优先使用
- **viking_read** — 读取指定 URI（abstract/overview/read 分级加载）
- **viking_browse** — 浏览目录结构，列出子条目
- **viking_remember** — 存一条事实到当前会话，commit 时自动抽取
- **viking_forget** — 按 URI 删除记忆。**只许配精确 `uri`，禁止 `query` 模式**（用户指定）：query 按语义相似度删最强匹配、不看调用者真正想删哪条，2026-11-28 一个子代理用它删临时记忆，结果删掉了既有项目实体且不可恢复（记忆库无回收站、无备份）。要删先 `viking_search` 拿精确 URI 并核对路径；给子代理的 prompt 若允许删记忆，必须写明此限制
- **viking_add_resource** — 从 URL 导入外部资源，自动解析索引
- **viking_archive_expand** — 展开归档会话查看原始对话
- **`/viking`** 命令 — 状态查看；`/viking commit` 手动提交

写侧（openviking-memory 扩展注册，官方扩展没有的能力）：

- **memwrite** — 手动写入/追加/创建内容到指定 URI（replace/append/create），可指定精确路径，用于记录特定知识或修正记忆
- **memimport** — 导入本地文件/目录（zip）/URL 到知识库，支持增量更新

---

## AGENTS.md

pi 在每次会话自动加载 `~/.pi/agent/AGENTS.md`（全局）以及工作目录及祖先目录中的 `AGENTS.md`（项目级）。在开发过程中，你要主动地维护 AGENTS.md，特别是当：

- 发现AGENTS.md 本身有误时
- 发现项目中存在特殊情况，隐藏约束，非常识的背景知识需要特殊注意时
- 用户指出/纠正了你的偏离，而这种偏离是应当被记忆并避免重复的
- 项目的关键决策、技术前提等出现广泛变更或者发现项目中存在某些广泛的错误，为了避免被已存在的代码误导时
- **禁止**在全局 AGENTS.md 中描述 `~/.pi/agent/` 内部文件(settings.json / models.json / auth.json / extensions / skills 等)的状态清单——那些文件本身是权威来源，清单会随变更失效
- 新增/修订规则条目时先区分来源：用户明确要求的无条件偏好照原样记录（可标注"用户指定"）；由踩坑/观察归纳出的经验规则必须写明适用条件与例外（"默认 X；若遇到 Y 则 Z"式），不写成无条件的"铁律"。规则的发现过程与历史放独立文档，不进 AGENTS.md
