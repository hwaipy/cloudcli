# Codex 原生 Goal

聊天输入框的 `/goal` 命令直接管理 Codex App Server 的 `thread/goal/get`、`thread/goal/set`、`thread/goal/clear`，与 Codex CLI `/goal` 使用同一份原生目标状态。仅支持使用 App Server 通信方式的 Codex 后端；严格容器仍在原项目容器及 Codex 状态卷中运行。

## 使用

- `/goal <目标、验收标准和约束>`：设置并开始原生 Goal，合计不超过4000字符。
- `/goal`：查看原生目标、状态、Token用量和累计用时。
- `/goal pause`、`/goal resume`、`/goal clear`：暂停、继续、清除。

没有常驻面板。命令结果在聊天中显示；运行中的控制命令优先处理，不进入普通消息队列，不作为Steer发给模型。设置目标时不擅自添加Token预算，遵循原生接口的预算默认/保留规则。支持的Codex会话可在 `/` 菜单中补全 `/goal`。状态及用量全部来自原生状态，不再使用自建轮数/时限循环，也不检查文本完成标记。

暂停/清除阻止后续原生续跑，但不打断当前轮；停止聊天会同时暂停 Goal，并中断当前轮。用户排队发送消息时自动暂停 Goal，以便当前轮结束后处理用户队列。处理完用户消息后，用户可继续原 Goal。完成、阻塞、预算限制和用量限制由 Codex 管理，不能把状态“complete”当作外部独立质量审计。

整个 Goal 生命周期持有一个 CloudCLI 运行槽位和 writer；原生自动轮次的不同 turnId 都在该运行流里显示，不会在轮次切换间误判空闲或另外调用 turn/start。仅首次用户请求使用 turn/start，再通过原生 RPC 激活目标。活动隔离历史在轮次边界节流同步，最终结束时再同步完整快照。

GET只读取原生 Goal，不 resume 线程，因此刷新页面/读取状态不会启动任务。后端重启后可读取原生持久状态，但没有活动运行时需输入 `/goal resume`重新建立受 CloudCLI 管理的执行连接。恢复已有线程前会暂停遗留 active Goal，确保它不在 writer 接管之前偷偷启动。原目标和用量保持原生规则；更新同一非终态目标的预算保留用量，新目标的用量由 Codex 重置。

旧自建持续任务启动时会被暂停，目标文本保留供用户确认并导入；不会自动转换并激活，也不会把旧轮数上限假装转换成Token预算。旧版表单请求明确拒绝，要求刷新页面。

## API

沿用已认证的 `/api/continuous-tasks/:sessionId`，每次检查会话访问权限：

- GET：`{supported, goal, busy, legacyObjective?}`。无目标返回goal=null；不支持的通信方式返回supported=false和说明。
- POST：`{objective, tokenBudget?: number|null}`。检查模型运行准入，接受后返回accepted=true，不让HTTP请求等待整个Goal执行。
- PATCH：`{action: "pause"|"resume"|"clear"}`。

部署前后端产物后，仍需手动重启后端，前端/Hub更新不会替代此步骤。使用本功能不会扩大项目文件、网络或发布权限。

## 验证

`codex-native-goal.integration.test.ts`使用真实 bundled Codex App Server及独立临时CODEX_HOME，模型接口全部替换为本地HTTP fixture。通过异步屏障保证激活顺序，验证一次客户端turn/start之后由Codex自行续跑、原生Token预算耗尽停止、末轮消息可见且仅一个终止事件，以及跨连接读取持久状态不会重新执行。不会调用收费模型或读取生产认证状态。
