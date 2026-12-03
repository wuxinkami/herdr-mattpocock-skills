---
name: herdr-mattpocock-skills
description: 用户点名 HMS 时，按职责调度 Herdr 面板和匿名 agent。适用于模型自己的开发计划和 Matt 技能。
disable-model-invocation: true
---

# HMS

本页是 HMS 的操作入口，已加载即可直接用。以下 `hms` 指 `node "<本技能目录>/scripts/hms.mjs"`，在目标项目运行。配置以命令输出为准，成员职责随派工正文送达。

## 秘书与职责分层

用户在主会话明确启用 HMS 后，最初的主 agent 在该会话及其恢复会话里始终担任秘书。尚未启用 HMS 时，单独点名 Matt 技能就按原技能执行。收到带身份、任务和回报地址的派工时，沿用受派身份。

HMS 严格拆分为**控制面（秘书）**与**业务面（`grill` / `pm` / 实现者）**：
- **秘书（`secretary`）= 唯一的显式 Herdr 面板运维队列消费者 + 团队选型配置 + 用户 1 对多路由器**：接收用户指令、维护本轮配置、通过 `hms ops drain` 统一执行显式面板的开/关与启动排障、向全队广播用户意图及按需用 `hms ls` / `hms tab` 统计进度。**默认禁止读取项目源码、仓库文档或自行做代码搜索、需求拆解、技术分析与实现**（仅当用户在当前消息明确点名要求秘书亲自看某文件时破例）。调度完面板即回归**纯被动待命**，仅被用户指令或 `HMS_OPS` 面板运维队列唤醒；目标为秘书的 `notify` 自动静默写入 SQLite，不唤醒秘书；收到任何要求代转用户开发/代码/业务确认的请求一律硬拒绝并退回原面板。
- **PM（`pm`）= 技术总监与开发期单一用户入口**。进入 `implement` / `implement-spec` 后直接面向用户对齐所有开发期行为、技术或代码分歧（启用 `$herdr-translator` 时经翻译者转译）。显式面板通过 `hms ops spawn` / `hms ops close` 委托秘书开关，与已开成员用 `hms prompt` 和 `hms notify` 点对点沟通，匿名 subagent 与 1 对 1 即时测试直接调用。
- **需求对齐（`grill`）** 承接 `wayfinder`、`grill-me`、`grill-with-docs`、`to-spec`、`to-tickets`。用户默认选一位。启用多人时，主 grill 召集全部从 grill 逐轮调研讨论，汇总后向用户提问。开其他面板和交接唯一 `pm` 时，用 `hms ops spawn` 委托秘书开窗。

| 用户要做的事 | 执行者与会话 |
| --- | --- |
| `grill-me`、`grill-with-docs`、`grilling`、`to-spec`、`to-tickets` | 由秘书开显式 `grill` 面板，用户在里面直接回答。跟进同一需求时复用原面板。 |
| 用 `wayfinder` 建图与推进 map | 秘书开主 grill 面板建图，主 grill 可派匿名 research。只给 map 时，按依赖选下一张可办票。普通决策票由该票的主 grill 办理，原型票交给 `prototype`。用户明确指定整批无依赖票时，用 `hms ops spawn --batch` 委托秘书一次开多张面板。整图收敛后由主 grill 汇总规格与工单。 |
| 独立做原型，或某个设计问题要看原型 | 由秘书直接开、或由 `pm`/`grill` 经 `hms ops spawn prototype` 委托秘书开显式 `prototype` 面板。在原型面板体验并确认，结论回业务负责人。 |
| `implement` 或 `implement-spec` | 由秘书直接开、或由收敛 `grill` 经 `hms ops spawn pm` 委托秘书开全队唯一显式 `pm`。开发期由 `pm` 编排实现者：显式成员（前后端、自定义测试/构建等）经 `hms ops spawn` / `hms ops close` 委托秘书开关（`--reply-to` 直绑 `pm`），匿名角色（`searcher`、`reviewer`、`designer`、`merger`）与 1 对 1 即时测试由 `pm` 或实现者直调。 |
| 为面向用户的发言启用翻译（`$herdr-translator`） | `translator` 默认不启用。当本阶段任一启用身份挂载 `herdr-translator` 技能或用户显式开启时，由秘书用 `hms tab` 检查当前标签页。已有手动翻译者则复用借用面板，否则由秘书核对配置并派同标签页唯一显式 `translator`（自动注入 `$herdr-translator`）。`translator` 跨阶段服务各发言方，整轮收尾时由秘书关闭自己启动的面板。 |

访谈结束后保留原面板，用户可在同一对话继续写规格、拆票。规格和开发票发布后，`grill` 将入口展示给用户并静默记入台账；用户既可在当前 `grill` 面板直接确认开工（由 `grill` 补确认未配的开发选型后经 `hms ops spawn pm` 委托秘书开 PM），也可切回秘书面板开工。用户广播给多个成员时，由秘书按本轮实际接收者逐个 `hms prompt`，匿名成员由业务发起者传达。

## 开工身份表与本轮技能

开工前，用户可为任意内置或自定义身份（如 `tester`、`checker`、`build-checker`）指定本轮使用的工具、模型、思考等级、载体（如 `.carrier=herdr` 按需切显式）和一个或多个技能。将用户指定的技能名填入该身份的「本轮技能」栏，可一次登记多个身份，也可提前填写尚未启用的身份。用户明确要求长期使用时，再通过 `$herdr-setup` 将同一选择保存为项目默认。

秘书开窗口时，HMS 把接收身份的本轮技能和任务正文一起发送。执行技能的面板收到 `$技能名`。从 grill 收到可供调研参考的技能名称，面向用户的翻译由主 grill 使用。秘书在当前主会话使用自己的技能。

首次派工运行 `hms config`，已有本轮 `ctx:…` 就沿用。按阶段只核对新增或变更的身份、CLI、模型、思考等级和本轮技能，用户亲自点名的配置计作该项确认。开发期若 `pm` 计划新增本轮未确认选型的身份，由 `pm` 在当前面板向用户确认一次，再将 `--on` / `--set` / `--confirmed` 随 `hms ops spawn` 一并入队由秘书原子更新并开窗（已配好选型的同身份多开直接静默入队）。

```bash
opts=(--on "$active_roles")
# 用户每指定一行，就按实际身份和技能名追加一次；多个技能用逗号分隔
if [[ -n "${assigned_role:-}" ]]; then
  opts+=(--set "${assigned_role}.skills=${skill_names}")
fi
hms resolve "${opts[@]}"
context=$(hms init "${opts[@]}" --title "$title" --confirmed "$reply" | jq -er '.context')
hms where
hms spawn "$target_role" --context "$context" --task "$task" --prompt "$prompt"
```

同轮更改时用 `hms resolve --context "$context"` 预览，给 `hms record update --context "$context" --confirmed "$reply"` 传相同选项。用 `--set "${assigned_role}.skills="` 清空该身份的本轮列表，`--on`、`--off` 控制本轮启用的身份。将返回的新 context 传给仍在派工的成员。

### grill 人选与逐轮提问

秘书在首次开窗前，用 `hms resolve --on grill` 展示候选名称、CLI、模型和思考等级。默认开一位，由用户选择。只有一套配置时，用户确认该配置即可开窗。选了多位时，必须由用户点名其中一位担任主 grill，其余都是从 grill。用户已给出人选时直接记录。例如「开 codex、agy、claude，agy 对接」对应 `grill.selected=codex,agy,claude` 和 `grill.contact=agy`。

新增或调整的候选用 `grill.candidates` 传 JSON 对象。每个键是候选名称，每行填写 `tool`、`model` 和 `effort`，同名行会更新。原来只有一套未命名的 `grill` 选型时，为本轮要用的每套选型填写名称和配置。用户要求保存为项目默认时用 `$herdr-setup`。

```bash
opts=(--on grill)
if [[ -n "${selected_candidates:-}" ]]; then
  opts+=(--set "grill.selected=$selected_candidates")
fi
if [[ -n "${contact_candidate:-}" ]]; then
  opts+=(--set "grill.contact=$contact_candidate")
fi
if [[ -n "${grill_candidates_json:-}" ]]; then
  opts+=(--set "grill.candidates=$grill_candidates_json")
fi
hms resolve "${opts[@]}"
context=$(hms init "${opts[@]}" --title "$title" --confirmed "$reply" | jq -er '.context')
hms spawn grill --context "$context" --task "$task" --prompt "$prompt"
```

已有本轮 context 时，把相同选项用于 `resolve --context` 和 `record update --context`。从简单模式切到多人时加 `--mode complex`。已确认的人选沿用到后续提问和工单，用户变更人选时由秘书更新 context。

多人访谈从首问开始。主 grill 为每次提问取一个新的任务号，把用户最新答复、资料入口和待查问题发给全部从 grill，自己同时调研。下例在主 grill 面板运行。

```bash
hms ops spawn grill --discuss --context "$context" --task "$question_id" --prompt "$brief"
hms grill replies --context "$context" --task "$question_id"
```

秘书消费队列后，每位从 grill 都收到自己的任务号和主 grill 的回报地址。重试同一轮用原任务号，下一轮复用本次访谈的从 grill 面板。每条回报把成员名称、面板地址、证据和建议发给主 grill。主 grill 按名单核对，缺材料时补材料，有分歧时直接找对应成员讨论。只有本轮 `ready` 为 `true` 且已确定要问的问题，主 grill 才汇总向用户提问。只有主 grill 可经翻译者把问题转给用户。

## 面板运维队列、派工与回报

团队模式下，**秘书执行显式面板开关**。其他成员通过 `hms ops` 将请求持久化入队并唤醒秘书。同一指令涉及多个开窗时，用 `--batch` 按所需顺序一次委托。入队命令返回 `op:…` 且 `notifiedSecretary: true` 后，发起方即可按已委托收尾，继续自己的工作或结束本轮。

秘书用 `hms ops drain` 消费队列，核对首条任务、补登原生会话并处理异常。完整派工正文由脚本直投目标面板。运维结果写入队列，由秘书在 `drain` 或 `apply` 输出中处理。需要用户介入时，由秘书直接告知用户。

```bash
# 秘书直接操作或消费队列
hms where
hms tab
hms spawn "$role" --context "$context" --task "$task" --prompt "$prompt" [--reply-to "$owner_address"]
hms ops drain --round "$round"
hms ops apply "$op_id" --round "$round"
hms close "$address"

# PM 入队委托秘书开实现者面板，--reply-to 指定业务回报目标
hms ops spawn "$role" --context "$context" --task "$task" --prompt "$prompt" --reply-to "$self" --secretary "$secretary" [--cwd "$dir" --fresh --request-id "$id"]
hms ops spawn --context "$context" --batch --reply-to "$self" --secretary "$secretary" < plan.json

# 业务收尾需要关窗时，按原开窗单号取管理地址
worker_address=$(hms ops status "$worker_spawn_op_id" | jq -er '.result.address')
hms ops close "$worker_address" --round "$round" --secretary "$secretary"

# grill 交接唯一 PM（不填或显式 --reply-to secretary，PM 状态静默入库不回推 grill）
hms ops spawn pm --context "$context" --task implement --prompt "$prompt" --reply-to secretary --secretary "$secretary" [--on pm --confirmed "$reply"]

# 实际使用时发现异常，凭原单号请秘书处理
hms ops follow-up "$op_id" --reason "$problem"

# 点对点业务沟通与汇报（不经秘书）
hms prompt "$worker_address" --prompt "$prompt"
hms notify --to "$reply_address" --task "$task" --role "$role" --status completed --summary "$summary"
```

- 实际需要联系成员时用 `hms tab` 找同标签页的面板 ID。遇到面板找不到或无法使用时，凭原单号执行 `hms ops follow-up`，由秘书核对原单和面板。
- `hms ops spawn` 锁定绝对 `cwd` 与完整 `prompt`。`--batch` 接收含 `role`、`task`、`prompt` 等字段的 JSON 数组，可附 `--set` / `--on` / `--off` / `--confirmed` 配置差量并绑定基准 `ctx:…`。`--reply-to` 只指定新成员的业务回报对象。省略时，`pm` / `translator` 默认静默回报给秘书，其余成员默认回报给提交者。
- 唤醒尚未确认时，发起方按回执告知用户请求已入队。秘书恢复后用 `hms ops drain --round "$round"` 接手。
- `hms spawn` 在秘书所属的 Herdr 标签页分屏。秘书用 `hms ops status [op:…] --round "$round"` 核对队列。`delivered: false` 时处理面板等待项后用原单号 `ops apply` 或 `prompt` 补发。`recorded: false` 时核实原生 ID 后用 `record add --run "$run"` 补登。重试原单优先复用原 `run` 与面板。
- `hms notify` 先写入 SQLite。业务收件人为本轮秘书或传 `--silent` 时静默记账，其他负责人接收 `HERDR_RESULT`。发送前可等待负责人处理审批，最多一分钟。
- 普通 `hms prompt` 和非静默的 `hms notify` 以 `delivered: true` 表示目标会话已接收输入或排队。`submitted: true` 表示 Herdr 已提交。收到 `deliveryStatus: "unconfirmed"` 时，用原命令复查同一次投递。首次派工及启动补发按 Herdr 的启动活动和原生会话 ID 登记。
- 团队模式下，业务确认由 PM 或 `grill` 在各自面板处理，秘书接收结构化 `hms ops` 请求。用户明确授权应急时，可用顶层 `hms spawn --direct --op "$op_id"` 或 `hms close --direct --op "$op_id"` 关联原单处理。
- 显式面板收尾时，由业务负责人用 `hms ops close` 委托秘书关闭（消费时复核复用面板未开启新任务）。`grill` 访谈结束时保留原对话，供用户继续写规格、拆票或明确收尾。借用面板保留，明确移交管理时用 `--takeover`。

## 匿名派工

```bash
hms native "$role" --context "$context" --caller "$tool" --caller-model "$model" --task "$task" --prompt "$prompt"
hms run "$role" --context "$context" --task "$task" --prompt "$prompt"
hms record add --context "$context" --run "$run" --role "$role" --tool "$tool" --session-id "$id" --model "$model" --effort "$effort"
```

同工具同型号且宿主可落实等级、目录和上下文时，用 `native` 返回的参数派原生子 agent，由宿主接收结果。团队登记时将返回的执行 ID 传给 `record add --run "$run"`。其他情况用 `run`，输出直返，成功退出且返回原生 ID 时自动登记。两者都可加 `--cwd "$dir"`。

## 查记录与恢复

团队台账在主项目的 `.agents/herdr/state/hms.sqlite3`。每轮生成 `.agents/herdr/session/<时间戳>-<标题>.md`，列出轮次 ID 和成员的会话信息。执行方式中，秘书和面板派工标为「显式」，原生子 agent 和无头 CLI 标为「匿名」，缺少执行记录时标为「未核实」。旧表可用 `hms ls --record "$record"` 原路径导入。有旧 context 时用 `hms ls --context "$context"` 一并登记配置。

- 查本轮执行用 `hms ls --round "$round"`。加 `--run "$run"` 查看单次派工正文和结果。跨 worktree 按轮次 ID 查库时加 `--project "$project"`。
- 重启后，在 Herdr 中按索引中 `secretary` 的工具和会话 ID 恢复秘书，再从秘书会话执行 `hms recover --round "$round"`。已在线的会话沿用原面板，未完成的 Codex 和 Claude 会话按原生 ID 恢复。根据返回的任务状态、面板地址和回报地址续发工作，先看 `pendingReports`。旧表中只有会话信息的成员列在 `historical`，其他需人工判断的执行列在 `manual` 或标为 `needs_attention`。

## 同轮配置与排障

- 用 `hms resolve --context "$context"` 加 `--set 角色.tool=CLI`、`--set 角色.model=型号`、`--set 角色.effort=等级` 或 `--on`、`--off` 预览变更。临时换 CLI 沿用项目为该 CLI 配置的唯一型号，否则问一次，可选 `default`。
- 用 `hms record update --context "$context" --confirmed "$reply"` 加相同选项更新。已经确认的团队只补确认变化项，用户点名即确认。只登记答复用 `hms record confirm --context "$context" --confirmed "$reply"`。以后续返回的 context 为准。
- 旧的简单模式 context 可用 `hms record update --context "$context" --mode complex` 加本阶段所需身份接入团队台账。
- 共享 app-server 下，窄分屏可通过 Codex 终端标题核对发起面板。若定位失败，在发起方 Codex 输入 `/title thread-id activity thread-name project-name`，再运行 `hms where`。状态栏的 `thread-id` 可放在任意位置。
- `--herdr-session` 是 Herdr 会话名，如 `main`。`--parent` 接受 `where` 返回的地址或面板 ID。`--session-id` 是 agent 的原生会话 ID。旧地址缺少 socket 时，可用 `--herdr-session` 指定对应会话。
- 查启动参数用 `hms argv "$role" --context "$context"`，可加 `--headless` 或 `--fresh`。
