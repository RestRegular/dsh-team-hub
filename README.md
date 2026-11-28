# @restregular/dsh-team-hub

DSH 团队中枢：无限画布式 Agent 协作看板。

- 左侧栏「团队画布」入口默认进入缩略图画布列表，点选工作区进入画布；工作区行「…」→「在团队中枢打开」直接进入该画布；画布/侧栏都有「◀ 列表」返回。
- 无限画布：拖拽空白处平移、Ctrl+滚轮以鼠标为锚点缩放、方格背景、随缩放变化的自定义鼠标。
- 每会话 = 一个 Agent 卡片：实例化 / 刷新实例（保存与恢复进度提示词）/ 移除（自动归档会话，可恢复）/ 发消息 / 工具日志。
- 卡片上方外部聊天气泡滚动展示实时会话内容；协作动态完整记录面板与 Agent 间所有沟通（隐藏期间也不遗漏），协作连线配光点传递动画。
- 团队看板浮窗：公开团队任务 + 全 Agent 工具调用日志。
- 工具层：`team_hub_list_agents` / `find_agent` / `send` / `status` / `reply` / `create_agent` / `public_tasks` / `set_public_task`。
- 权限：禁用工具为代码硬约束；身份与文件边界为提示词软约束。
- 状态持久化于 `~/.dsh/team-hub/board.json`。

详见 [docs/DETAIL.md](docs/DETAIL.md)。
