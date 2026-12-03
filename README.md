# herdr-mattpocock-skills

HMS 按职责选择工具、模型和思考等级，适配当前开发计划或 Matt 技能。 [设计定稿](docs/产品文档/HMS.md)

在项目目录运行安装器。用 ↑↓ 选择项目或全局，回车确认。用 ↑↓ 移动到所需的 agent，按空格勾选或取消，回车开始安装。按 Esc 或 Ctrl+C 取消。

```sh
npx herdr-mattpocock-skills install
```

也可以直接指定范围和 agent。`--target` 与 `--agent` 等价。

```sh
npx herdr-mattpocock-skills install --agent codex,claude --project /path/to/project
npx herdr-mattpocock-skills install --agent codex --global
```

安装包含同仓的三个技能（`herdr-mattpocock-skills`、`herdr-setup`、`herdr-translator`）。首次引用 HMS 时按表填写项目所用的 CLI、模型和思考等级（默认 `high`）。`$herdr-setup` 将选择写入 `.agents/herdr/routing.json`，也可随时调整项目默认值。

Codex 和通用 `agents` 共用 `.agents/skills`，共享路径只安装一次。用户明确启用 `$herdr-mattpocock-skills` 后，主会话始终担任秘书，只做路由与调度、默认不读取项目代码。用户在同一个主 grill 面板完成需求访谈、写规格和拆票。原型有独立的 `prototype` 面板。秘书收到开发票后请用户选择实施方式，再交 PM 调度。

需求访谈默认开一位 `grill`，由用户在开工表选择。启用多人时，用户必须点名一位主 grill，其余都是从 grill。从首问开始，主 grill 和所有从 grill 每轮先调研、讨论。每位从 grill 都把依据和建议问题发给主 grill，只有主 grill 收齐并汇总后才向用户提问。用户的答复会带入下一轮讨论。用 `$herdr-setup` 可以保存常用候选。[开工与逐轮提问](skills/herdr-mattpocock-skills/SKILL.md#grill-人选与逐轮提问)

`$herdr-translator` 可独立使用，也可挂到 HMS 身份（如 `pm`、`grill`）上联动开启同标签页唯一的 `translator` 面板。翻译者给每条译文标明编号和来源。用户可输入 `#3 选方案 A`，由翻译者把这条译文的回复回传原面板。`hms tab` 可查看当前标签页的存活面板、身份和译文状态。

开工前可在身份表为任意身份指定一个或多个本轮技能。秘书或 PM 开窗口时，首条派工消息会引用接收身份选定的每个技能。后续只核对新增或变更的行。明确要求长期使用时才保存为项目默认值。

团队记录使用项目本地 SQLite。运行环境需要 Node.js 20 或更新版本。Node 未提供 `node:sqlite` 时，使用 PATH 上的 `sqlite3`（3.38 或更新版本）。

[HMS 操作手册](skills/herdr-mattpocock-skills/SKILL.md) · [项目路由配置](skills/herdr-setup/SKILL.md) · [同标签页翻译者](skills/herdr-translator/SKILL.md)

## Codex 安装

选择 `codex` 时，安装器向对应目录的 `hooks.json` 加入 HMS `SessionStart`，并在状态栏和终端标题缺少 `thread-id` 时补上该字段。已有条目按原顺序排列。显式设为 `[]` 的终端标题保持关闭。

- 项目安装使用项目的 `.codex/`。
- 全局安装使用 `~/.codex/`，Windows 使用 `%USERPROFILE%\.codex\`。设置 `CODEX_HOME` 时以该目录为准。
- 项目未设置 `tui.terminal_title`、未设置 `tui.status_line`，或状态栏只有 `thread-id` 时，安装器从用户配置继承对应列表。若 `CODEX_HOME` 指向当前项目的 `.codex/`，则从用户默认目录读取。

重新打开官方 `codex`，按 `/hooks` 的提示启用 HMS hook。首个回合，Hook 用 Codex 提供的线程 ID 核对各个 Herdr 会话的状态栏或终端标题。只有一个面板匹配时，它才向该面板所在的 Herdr 会话登记 ID，并把坐标交给模型。共享 app-server 继承的面板号不作为登记依据。

如果独立的 Codex 配置目录没有这个 Hook，HMS 在秘书开工和成员收到首条派工时也会尝试补登空缺的 ID。可用 `herdr --session <会话名> agent get <面板号>` 核对 `agent_session.value`。若窄分屏看不到完整 ID，可在当前 Codex 输入 `/title thread-id activity thread-name project-name` 启用终端标题。[Codex hook 文档](https://developers.openai.com/codex/hooks/) · [Codex 标题命令](https://learn.chatgpt.com/docs/developer-commands?surface=cli#configure-terminal-title-items-with-title)

再次安装会更新同一条 HMS hook。`status` 可检查登记情况。卸载时会移除安装器登记的 HMS hook。
