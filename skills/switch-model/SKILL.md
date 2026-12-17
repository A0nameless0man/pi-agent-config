---
name: switch-model
description: 快速切换 pi 模型 provider profile(deepseek / zhipu / zhipu-coding-personal / zhipu-coding-company),一条命令改写 settings.json 默认模型/推理强度。当用户说"切换模型""换模型""切到 xxx""用 xxx 跑""调推理强度"时使用。
---

# 切换模型 profile

脚本 `~/.pi/agent/switch-model.sh` 改一类东西:
- `settings.json` 的 `defaultProvider` + `defaultModel` + `defaultThinkingLevel`
- 顺带深合并 `models.json`(模板标准 provider 整体覆盖,本地独有 provider 保留)

子 agent 与本脚本无关:2026-12-18 起没有预定义角色 agent,子 agent 的模型与推理强度由调用方在 spawn 时以 `model` + `thinking` 参数指定(模型能力表与推荐见全局 AGENTS.md「模型清单与子 agent 选择」)。

## 模板机制(重要)

profile 影响的文件是**机器本地派生物,不进 git**:

| git 跟踪(模板) | 本地生成(实际,gitignored) |
|---|---|
| `settings.json.example` | `settings.json` |

- 脚本始终从 `.example` 模板生成实际文件:模板基底 + profile 字段;settings 额外保留实际文件中模板没有的运行时键(如 `lastChangelogVersion`)
- 各机器可持有不同 provider,模板同步不再冲突(除 Windows 本机用个人 plan 外,其余机器均公司 plan)
- **改共享配置(packages / theme)→ 改 `.example` 文件**,commit 后各机器 `git pull && switch-model.sh refresh` 同步
- **新机器引导**:clone 后先跑 `bash switch-model.sh <profile>` 生成实际文件

## 用法

```bash
bash ~/.pi/agent/switch-model.sh                      # 列出当前 + 所有 profile
bash ~/.pi/agent/switch-model.sh deepseek             # 切到 deepseek
bash ~/.pi/agent/switch-model.sh zhipu                # 切到 zhipu(按量)
bash ~/.pi/agent/switch-model.sh zhipu-coding-personal
bash ~/.pi/agent/switch-model.sh zhipu-coding-company
bash ~/.pi/agent/switch-model.sh refresh              # 检测当前 profile,从 .example 重新生成实际文件
```

## profile 定义(~/.pi/agent/model-profiles.json)

每个 profile 含 `provider` / `model` / `thinking`,写入 settings.json 默认值:

| profile | 主模型 | thinking | 说明 |
|---------|--------|----------|------|
| deepseek | deepseek/deepseek-flash | high | 按量付费,单模型 |
| zhipu | zhipu/glm-5.4 | max | 按量端点 |
| zhipu-coding-personal | zhipu-coding-personal/glm-5.4 | max | Windows 本机个人订阅 |
| zhipu-coding-company | zhipu-coding-company/glm-5.4 | max | 其余机器公司订阅 |

thinking 合法取值:off / minimal / low / medium / high / xhigh / max。

注意:DeepSeek V4.1 系(`deepseek-flash`/`deepseek-v4-pro`)枚举虽接受 7 档,但服务端实际只折叠成 none/low/high/max 四档:minimal→low,medium/high/xhigh→high,max/ultra→max(官方映射表,2026-09)。给 deepseek 配 medium 不会比 high 省任何 token。智谱系 thinkingLevelMap 中 medium 映射为 high,配 medium 与 high 等效。

## 注意事项

- 脚本改的是**默认值**:对新会话生效;**当前正在跑的会话不会自动切**,要立刻换模型/推理强度用 `/model`。
- `refresh` 识别 profile:provider+model 精确匹配优先;主模型被 `/model` 切到同 provider 的其他模型时按 provider 识别,并保留该主模型与推理强度不覆盖。
- 直接编辑 `settings.json` 的 defaultProvider/defaultModel/defaultThinkingLevel 会在下次切换/refresh 时被模板覆盖——持久改动改 `model-profiles.json`。
- 用户只说"切到 zhipu"没给全名时,先无参列出,再按意图选。
- 切换幂等,重复切同一 profile 无副作用。
