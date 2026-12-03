---
name: herdr-setup
description: 为 HMS 项目配置身份的 CLI、模型、思考等级和默认附加技能。适用于首次设置、补填身份或保存用户明确要求的项目默认值。
---

# Herdr Setup

1. 运行 `node <本技能目录>/scripts/setup.mjs form "$roles"` 查看所选身份。多行用逗号分隔，单独 `form` 查看全表。秘书沿用当前会话。`translator` 按需配置 CLI 与模型（不限定工具，常见配 `gemini` / `agy`）。新增身份的思考等级留空时用 `high`。
2. 列工具用 `tools`。选型需要区分参数、变体或 profile 时，只查该 CLI 的[参数参考](references/cli-options.md)和 `adapter CLI`。DSH 填 `provider/model`。工具默认值须由用户明确选 `default`。
3. 将用户确认的配置以 JSON 送入同一脚本的 `apply`。`roles` 以实际身份名为键，每行可填写 `tool`、`model` 和 `effort`。只有用户明确要求保存项目默认技能时，才将指定名称写入该行的 `skills` 数组。可单独保存技能字段，空数组清除默认技能。本轮选择交由 HMS 的 `--set "${role}.skills=${skill_names}"` 处理。用户明确删除身份时传 `null`。项目专用变体、profile 或自定义 CLI 的启动参数填在 `tools`，格式见[模板](templates/routing.json)。

`grill` 默认由用户选择一位。用户想保留多套选型供开工时选择，可以为每套 CLI、模型和思考等级取一个短名称。将用户确认的完整候选表写入 `roles.grill.candidates`，保留需要继续使用的原选型与默认技能。以下示例中的型号需换成用户确认的型号。

```json
{
  "roles": {
    "grill": {
      "candidates": {
        "codex": { "tool": "codex", "model": "model-a", "effort": "high" },
        "claude": { "tool": "claude-code", "model": "model-b", "effort": "high" }
      }
    }
  }
}
```

候选表整体保存。秘书在开工时请用户选本轮人选。启用多人时，用户必须从中指定一位主 grill。恢复单套项目选型时，在 `roles.grill` 填 `candidates: null` 和 `tool`、`model`、`effort`。[开工身份表](../herdr-mattpocock-skills/SKILL.md#grill-人选与逐轮提问)

`apply` 将答复合并到项目 `.agents/herdr/routing.json`。重复提交相同的设置会复用已保存的配置。用 `--project DIR` 指定项目，保存后继续原 HMS 任务。
