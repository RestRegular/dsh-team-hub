# @restregular/dsh-team-hub

DSH 团队中枢：无限画布式 Agent 协作看板。

- 首页 = 缩略图画布列表：列出有卡片的工作区并保证包含当前工作区；缩略图里 Agent 图标在上、名称在下居中展示。首页只留首页按钮，团队看板/新建Agent/缩放只在具体画布显示。
- 无限画布：拖拽空白处平移、Ctrl+滚轮以鼠标为锚点缩放、方格背景、随缩放变化的自定义鼠标。
- 每会话 = 一个 Agent 卡片：实例化 / 刷新实例（新会话命名为【TeamHub】${Agent名称}、重发设定与职责边界、恢复进度、转走未处理排队消息）/ 移除（自动归档会话，可恢复）/ 发消息（可选排队或插话）/ 工具日志。
- 侧栏团队画布中当前会话对应的 Agent 卡片会高亮边框 +「当前会话」角标，突出显示归属。
- 团队看板为**独立界面**（按钮进入/退出，非弹窗）：标签页始终含全部 Agent +「看板」页；每页左右两区——看板页左区用自定义样式下拉按 Agent/记录/时间筛选、Agent 页左区是该 Agent 的提交记录，点击记录加入右区展示；展示区常驻白色网格、关闭记录仅隐藏不删除；面板可拖动缩放；工具日志只在卡片上保留入口。
- `team_hub_submit_panel` 支持 `contentType`=`plaintext`/`markdown`/`html`/`csv`/`list`/`json`，看板按类型自动美化渲染，效果见 [docs/preview-render-types.png](docs/preview-render-types.png)。
- 画布、团队看板、设置页的顶部按钮区左侧第一个按钮统一为「◀ 返回首页」。
- 设置：首页点「设置」切到**独立设置页**（非弹窗），左侧标签分类，每类是预设卡片列表（新建/编辑/删除预设）；Agent 编辑框带预设下拉（选中填入输入框，改动后切「自定义」），高级设定按基本/进度/权限/会话分类拆标签页。
- 首页缩略图里每个 Agent 是一张小卡片，图标在上、名称在下居中，字体/图标较小且超长省略，不溢出卡片。
- 工具层：`team_hub_list_agents` / `find_agent` / `send`（`mode` 必选：插话 steer / 排队 queue）/ `status` / `reply` / `create_agent` / `submit_panel`。
- 状态、面板内容与预设持久化于 `~/.dsh/team-hub/board.json`。

详见 [docs/DETAIL.md](docs/DETAIL.md)。
