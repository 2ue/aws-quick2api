# 原生 MCP 与 adaptive 思考修复

## 行为

`2ue` 已合入上游 `76aaf890fe9fb0590d30ca369fa6637ba854cbce` 的原生 Outpost MCP 引擎，以及大工具结果、同连接续传、会话隔离和元工具审计修复。OAuth 工具请求在 `TOOL_BRIDGE_MODE=auto` 下优先走原生通道；`xml` 仍可配置，非 OAuth 凭证继续使用兼容路径。

Claude Code 的 `thinking: {type: "adaptive", display: "omitted"}` 不再在 task lane 被强制转换为 `off`。legacy 和 native 路径都遵循已解析的 effort；明确 `disabled`、零预算或 `-off` 仍关闭思考。`display` 不再改变上游思考档位。

无缓存请求不借用、不保存 native parked WebSocket。工具结果通过完整结构化历史或原有完整历史归档冷重放；无法导入历史的任务流会收到已完成调用索引，避免将历史工具调用再次当作新任务。索引不复制大结果正文，错误、空结果、缺失结果与显式要求刷新仍可触发后续调用，强制工具选择继续生效。

同账号、同调用方下，如果双方明确提供的会话或历史指纹不一致，即使工具调用 ID 一样也不复用原生连接，不退休另一个会话的有效连接。

## 保留的分支能力

- 外部模型名称、可配置映射、启停和账号分组规则。
- `/nocache`、无缓存头及模型选项。
- 管理端的调用模型、发起档位与实际命中记录。
- 调用方响应保持其请求模型名，真实上游 ID 不通过推理响应透出。
- 账号池、临时限流恢复、导入、费用统计与历史数据格式。
- `main` 保持上游镜像，维护和发布均在 `2ue`，不改 GitHub 默认分支设置。

## 验证

- TypeScript 类型检查、构建与全量测试：483/483 通过。
- 管理台真实 Chromium 检查：141 状态、21 项回归、11 个分页列表；中英文、明暗主题和 320–2360px 视口无控制台错误。
- 新增回归覆盖 adaptive high/explicit off、noCache 不借用/不驻留、历史结果不丢失、跨会话重复调用 ID、不重复归档大结果、required/forced 工具选择。
- 17 机器隔离实例完成普通 smart、task lane、库存/运费/双工具的真实多轮调用与结果续传。
- 本地真实 Claude Code CLI 使用独立临时配置和 SSH 隧道，完成项目文件创建、续聊编辑及实际 unittest（5 项通过）；外接本地 stdio MCP 实际调用 `lookup_stock` 并按返回值输出 `STOCK=29`。

## 模型限制

本次修复改善请求处理和工具能力，不改变 AWS Quick 服务端的模型权限。对照中真实返回模型仍为 `us.anthropic.claude-sonnet-5`，不能将外部 `claude-opus-5-5` 别名当作 Opus 已恢复的证据。通过管理端 `resolvedModel` 核对真实命中。
