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
- **PM（`pm`）= 技术总监与开发期单一用户入口**：进入 `implement` / `implement-spec` 后直接面向用户对齐所有开发期行为、技术或代码分歧（启用 `$herdr-translator` 时经翻译者转译），严禁请秘书代问或向秘书发普通 `hms prompt`。PM 全程不碰 Herdr 显式面板运维：开/关多个前端/后端/测试/原型面板统一用 `hms ops spawn` / `hms ops close` 入队交秘书消费；收到开窗回执后与各已开面板用 `hms prompt` 和 `hms notify` 点对点直连；匿名 subagent 与 1 对 1 即时测试直接调用，不经秘书。
- **需求对齐（`grill`）**：承接 `wayfinder`、`grill-me`、`grill-with-docs`、`to-spec`、`to-tickets`，直接向用户提问；需要开多张票面板或收尾拉起唯一 `pm` 时，同样用 `hms ops spawn` 委托秘书开窗。

| 用户要做的事 | 执行者与会话 |
| --- | --- |
| `grill-me`、`grill-with-docs`、`grilling`、`to-spec`、`to-tickets` | 由秘书开显式 `grill` 面板，用户在里面直接回答。跟进同一需求时复用原面板。 |
| 用 `wayfinder` 建图与推进 map | 先由秘书开 `grill` 面板建图并派匿名 research。推进 map 时，只给 map 则按依赖选下一张可办票开 1 个对应面板（普通决策票 `grill`、原型票 `prototype`）；用户明确指定整批无依赖票时再用 `hms ops spawn --batch` 委托秘书一次开多张面板；整图收敛后由主 `grill` 汇总写规格与拆票。 |
| 独立做原型，或某个设计问题要看原型 | 由秘书直接开、或由 `pm`/`grill` 经 `hms ops spawn prototype` 委托秘书开显式 `prototype` 面板。在原型面板体验并确认，结论回业务负责人。 |
| `implement` 或 `implement-spec` | 由秘书直接开、或由收敛 `grill` 经 `hms ops spawn pm` 委托秘书开全队唯一显式 `pm`。开发期由 `pm` 编排实现者：显式成员（前后端、自定义测试/构建等）经 `hms ops spawn` / `hms ops close` 委托秘书开关（`--reply-to` 直绑 `pm`），匿名角色（`searcher`、`reviewer`、`designer`、`merger`）与 1 对 1 即时测试由 `pm` 或实现者直调。 |
| 为面向用户的发言启用翻译（`$herdr-translator`） | `translator` 默认不启用。当本阶段任一启用身份（常见为 `pm`、`grill`）挂载 `herdr-translator` 技能或用户显式开启时，先用 `hms tab` 检查当前标签页：已有手动翻译者则直接复用（借用面板，HMS 不关闭），否则由秘书核对配置并派同标签页唯一显式 `translator`（自动注入 `$herdr-translator`）。`translator` 跨阶段常驻（`grill` 退出后留给 `pm`），仅作可选表达层，不改变 `pm`/`grill` 的决策归属；整轮收尾时由秘书关闭自己启动的面板。 |

访谈结束后保留原面板，用户可在同一对话继续写规格、拆票。规格和开发票发布后，`grill` 将入口展示给用户并静默记入台账；用户既可在当前 `grill` 面板直接确认开工（由 `grill` 补确认未配的开发选型后经 `hms ops spawn pm` 委托秘书开 PM），也可切回秘书面板开工。用户广播给多个成员时，由秘书按本轮实际接收者逐个 `hms prompt`，匿名成员由业务发起者传达。

## 开工身份表与本轮技能

开工前，用户可为任意内置或自定义身份（如 `tester`、`checker`、`build-checker`）指定本轮使用的工具、模型、思考等级、载体（如 `.carrier=herdr` 按需切显式）和一个或多个技能。将用户指定的技能名填入该身份的「本轮技能」栏，可一次登记多个身份，也可提前填写尚未启用的身份。用户明确要求长期使用时，再通过 `$herdr-setup` 将同一选择保存为项目默认。

秘书开窗口时，HMS 将接收身份选定的每个技能以 `$技能名` 写入首条派工消息，与任务正文一起发送。秘书自身的本轮技能在当前主会话使用。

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

## 面板运维队列、派工与回报

团队模式下，**只有秘书执行 `hms spawn` 和 `hms close`**（非秘书直接调用默认被 CLI 拦截；仅在用户明确口头授权应急时才执行顶层 `hms spawn --direct --op "$op_id"` 或 `hms close --direct --op "$op_id"`，关联原单号防止秘书恢复后重复消费）。`pm`、`grill` 等非秘书成员统一通过 `hms ops` 把显式面板开/关计划持久化进 `hms.sqlite3`（生成短单号 `op:…`），脚本自动发 1 行短唤醒给秘书；秘书执行 `hms ops drain` 消费队列、由脚本直接把库里原样正文直投新面板（弱模型秘书无需阅读或抄写技术长文），并将开窗回执（`pane`、`address`、`run`、最新 `ctx:…`）自动发回请求者。

```bash
# 秘书直接操作或消费队列
hms where
hms tab
hms spawn "$role" --context "$context" --task "$task" --prompt "$prompt" [--reply-to "$owner_address"]
hms ops drain --round "$round"
hms ops apply "$op_id" --round "$round"
hms close "$address"

# PM 入队委托秘书开/关实现者面板（--reply-to 指向 PM 自己，完整正文入库不经秘书转抄）
hms ops spawn "$role" --context "$context" --task "$task" --prompt "$prompt" --reply-to "$self" --secretary "$secretary" [--cwd "$dir" --fresh --request-id "$id"]
hms ops spawn --context "$context" --batch --reply-to "$self" --secretary "$secretary" < plan.json
hms ops close "$worker_address" --round "$round" --secretary "$secretary"

# grill 交接唯一 PM（不填或显式 --reply-to secretary，PM 状态静默入库不回推 grill）
hms ops spawn pm --context "$context" --task implement --prompt "$prompt" --reply-to secretary --secretary "$secretary" [--on pm --confirmed "$reply"]
hms ops status --round "$round"

# 点对点业务沟通与汇报（不经秘书）
hms prompt "$worker_address" --prompt "$prompt"
hms notify --to "$reply_address" --task "$task" --role "$role" --status completed --summary "$summary"
```

- `hms tab` 查看当前标签页内所有存活面板及其身份（自动合并项目 `hms.sqlite3` 记录与手动翻译者登记），并标出当前翻译者与活跃发言来源。
- `hms ops spawn` 入队时锁定提交者的绝对 `cwd` 与完整 `prompt`（支持 stdin 或 `--batch` JSON 数组一次入队多张面板，可附 `--set` / `--on` / `--off` / `--confirmed` 配置差量并绑定基准 `ctx:…` 防覆盖）；未指定 `--reply-to` 时，`pm`/`translator` 默认指向秘书（静默入库），其余实现/原型/需求面板默认直绑提交者（如 PM）。若秘书离线或阻塞，请求留在队列并在当前面板提示用户。
- `hms spawn` 在秘书面板所属的 Herdr 会话、工作区和标签页分屏。返回的 `address` 是绑定 socket 和面板的 `hms:…` 短 ID。`delivered: false` 时先处理面板等待项，再由秘书重跑 `hms ops apply "$op_id"` 或 `prompt` 补发；`recorded: false` 时核实原生 ID 后用 `record add --run "$run"` 补登（重跑同一 `op:…` 会认回原 `run` 与面板，不重复开窗）。
- `hms notify` 先写入 SQLite。当业务收件人为本轮秘书（或传 `--silent`）时，自动静默记账、不向秘书发 prompt 唤醒、不进入 `pendingReports`；当业务收件人为 PM 等活跃负责人时，投递 `HERDR_RESULT` 唤醒对方（等待审批最多一分钟）。
- **CLI 硬护栏**：团队模式下禁止非秘书成员向秘书面板发送普通 `hms prompt`（开发/业务确认必须由 PM 或 `grill` 在各自面板直接问用户）。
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
- 手动启动的 Codex 使用共享 app-server 时，HMS 用当前线程 ID 匹配各 Herdr 会话的可见状态栏。定位失败时请用户在当前 Codex 的 `/statusline` 启用 `thread-id` 并移到最前，让完整 ID 显示在面板底部，然后运行 `hms where`。`--herdr-session` 是 Herdr 会话名，如 `main`。`--parent` 接受 `where` 返回的地址或面板 ID。`--session-id` 是 agent 的原生会话 ID。旧地址缺少 socket 时，可用 `--herdr-session` 指定对应会话。
- 查启动参数用 `hms argv "$role" --context "$context"`，可加 `--headless` 或 `--fresh`。
