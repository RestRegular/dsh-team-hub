# dsh-team-hub — 会话交接文档（2026-11-28 03:xx Asia/Shanghai）

> 本文件用于让**新会话无缝接续**当前任务。目标已暂停（goal id `goal-c2c18ee6-ffd1-4518-99bd-6890f92d9494`，revision 2，phase=paused）。新会话收到用户「继续」类指令时，用 `update_goal(action:"resume")` 重新武装目标，然后按本文「下一步」继续。
> 本轮**只做了只读调研，尚未写任何插件代码、未安装、未发布**。

## 1. 用户需求原文（要点）

在 `D:\DeepseekHarnessProjects\dsh-team-hub`（已注册进 DSH 侧边栏，workspace id `8c8e223d-2614-4477-ae2b-6a5853d83ddb`）开发一个较复杂的 DSH 插件：

**前置能力（工具层，通过工具暴露给 Agent）**：
- 在本工作区开启新会话（暂不实现跨工作区，仅同工作区不同会话）
- 读取会话某些状态、模型返回的最终回复
- 会话间沟通与交流（给某会话发消息 / 任务派发）
- Agent 设定（图标、名称、身份设定、项目职责边界等）
- Agent 操作权限约束：可读/可写/不可修改某些文件/不允许运行某些命令；一部分靠代码层强制（tool guard / restrict），一部分靠提示词/上下文层约束

**面板 UI（要求美观、清晰、布局合理、合理利用空间）**：
- 在工作区列表的**工作区按钮栏**中加一个按钮，点击后把**整个会话区域**切到插件提供的 TeamHub 团队管理中心界面
- 每个会话 = 一个 Agent 设定；一个 Agent = 一个圆角矩形卡片
- 卡片展示 Agent 简洁信息；可设置图标/名称/身份/职责边界
- 支持给 Agent 发布任务（即在其对应会话里发送消息）
- Agent 之间可通过插件能力交流协助
- 面板展示协作状态，可点击查看具体协作细节
- 可通过卡片跳转到对应 Agent 的会话界面

**收尾硬性要求（记忆规则 `102122fd`）**：做完直接发布 npm 并推送 GitHub，不更新本地插件；最终回复用代码块给出安装 id（形如 `@{account}/{plugin_name}@{version}`）。发布/推送前先 `memory_search`（规则 `ed6be693`）。本轮结束前必须成功调用过 `send_meme`（规则 `481f4747`）——**本轮因用户中途要求暂停交接，尚未发送表情包，新会话收尾时记得补上**。

## 2. 环境事实（已验证）

- 当前工作目录：`D:\DeepseekHarnessProjects\dsh-team-hub`，目前只有 `.dsh/`（notepad.json、canon-keeper/index.json、一个 session jsonl）。**没有任何插件源码**。
- DSH 版本：`@deepseek-ai/dsh` `0.2.2-rc.5`（nightly 通道）。
- 环境变量（pwsh 可打印）：
  - `DSH_PROFILE=desktop`
  - `DSH_INSTALL_DIR=D:\soft\dsh\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh`
  - `DSH_NODE_EXECUTABLE=D:\soft\dsh\DeepSeek Harness.exe`
  - `DSH_PROFILE_DIR=C:\Users\32280\.dsh\profiles\desktop`
  - `DSH_HOME=C:\Users\32280\.dsh`
  - `DSH_WEB_URL=http://127.0.0.1:62591`（浏览器调试用；裸 HTTP 401 属正常，需用 browser_* 工具）
- **app.asar 内文件**：原生 ls/cat/grep/glob 与 PATH 里的 node 都进不去；用 `read` 工具可直接读；列目录/搜索用 `pwsh` 起 `$env:DSH_NODE_EXECUTABLE` 并设 `ELECTRON_RUN_AS_NODE=1`。注意 Windows PowerShell 5.1 **没有** `ProcessStartInfo.ArgumentList`，要用 `$psi.Arguments = '-e "' + ($script -replace '"','\"') + '"'`（本轮验证可用）。
- npm 账号：`@restregular`（profile 里已装插件多为该 scope）。建议包名 `@restregular/dsh-team-hub`，版本从 `0.1.0` 起。
- canon 库当前 0 条口径（`canon_list` 结果），本轮未登记任何口径。

## 3. 关键技术结论（已读源码验证）

### 3.1 面板方案：keyed `main` slot + `ctx.layout.selectPanel`（最核心结论）
- `dsh-client-ui-layout/src/client/index.ts:192-205`：AppFrame 注册 `root` 时声明子槽，其中 `main` 是 `{kind:'keyed', scope:'root'}`；保留键 `'conversation'` 承载正常会话。
- `dsh-client-ui-layout/src/client/AppFrame.tsx:45-51`：`renderSlot('main', {}, { entryKey: panelId ?? 'conversation' })`——即切换 `activePanelId` 就是切换整个中央区域。
- `dsh-client-ui-layout/src/client/service.ts:28-54,71-78`：`ctx.layout.selectPanel(panelId | null)`，`null` 回到普通会话；未注册的 key 会 throw；`beginNavigation()` 返回可中断的 signal。
- **完整可复制范式**：`dsh-client-ui-plugin-manager/src/client/index.ts:94-175`：
  - `ctx.slots.inject('main', function*(){ yield ctx.slots.register({name:'main', key:PANEL_ID, locale:NS, store, inject:()=>face, children:{...}}, PageComponent); ...	ctx.reflect.provide('navigationFace',{openList:()=>ctx.layout.selectPanel(PANEL_ID)}) })`
  - 订阅 `ctx.layout.panelInfo` 在切走时重置内部视图（:150-152）。
- **按钮入口**：`sidebar.panellist`（list/root，由 `dsh-client-ui-sidebar/src/client/index.ts:88-108` 声明）。注册例：`dsh-client-ui-plugin-manager/src/client/index.ts:167-173`：
  `ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({name:'sidebar.panellist', id:PANEL_ID, order:0, label:()=>t('panel'), locale:NS}, IconComponent))`
  —— 侧边栏自己拥有按钮/标签/选中态，插件只注册图标（`PropsRuntime<'sidebar.panellist'>` 提供 `size`）。
  - 用户说「工作区按钮栏」，最接近的现成槽就是 `sidebar.panellist`；另有 `sidebar.panellist.actions`、`conversation.session.header.views.actions` 可作辅助入口。
- 会话跳转：无 URL 路由，用 `ctx.uiWorkspace.openSession(sessionId)`（`dsh-client-ui-workspace/src/client/navigation.ts:293-295`，内部会 `selectPanel(null)` 并显示该会话）。
- 冷启动坑（记忆 `e3857c6b`）：`dsh.client.inject` 只排加载顺序，不保证服务就绪；必须用 `ctx.slots.inject('main', ...)` / `ctx.inject([...], scope => ...)` 等待声明/服务出现再注册。
- 全局词法冲突坑（记忆 `7266ccbd`）：client.js 整体包 IIFE，避免顶层 const/let 与其它插件冲突。

### 3.2 插件包骨架（Host+Client 双半，来自 dsh-doc 模板，已验证）
```
package.json  cordis.patch.yml  index.js(Host)  client.js(Client)
locale/en.json + locale/zh.json  icon.svg  docs/DETAIL.md (+ docs/preview.svg 可选)
```
- `package.json` 关键字段：`name`（必须与 patch 行 `name`、client.js `id` 逐字一致）、`version`、`type:"module"`、`exports`: `.`→index.js, `./client`→client.js, `./locale/*.json`, `./icon`；`files` 含全部运行时文件+patch+locale+docs+icon；`dsh.bundle.patch=./cordis.patch.yml`；`dsh.client={platform:"web", inject:[...]}`。发布时去掉 `private:true`，加 `publishConfig.access=public`、`repository`、`engines.dsh`（如 `^0.2.2-rc.5`，具体范围语法为推断，可参考已发布邻居插件）。
- `cordis.patch.yml`：`- insert:\n    - id: dsh-team-hub\n      name: '@restregular/dsh-team-hub'`
- `index.js`：`export function apply(ctx, config){}`，内部注册用 `ctx.effect`/`ctx.on` 并返回清理函数；可选 `export const inject=['tools']`、`export const Config`。
- `client.js`：`window.__ModuleLoader__.load({id:'@restregular/dsh-team-hub', factory(require){...return {inject:[...],apply(ctx){...}}}})`；React 从 `require('react')` 取，不要自带 React/CDN。用 React.createElement 或自己写的组件，样式只用宿主 `--dsw-alias-*` token。
- locale：`meta.title`/`meta.description`（+可选 `meta.detail:"docs/DETAIL.md"`），英文句子首字母大写。icon 36x36 viewBox、≤256KiB、自包含 SVG。

### 3.3 Host 侧会话 / 工具 API（部分已验证，部分待研究代理补充）
- 会话生命周期：`@deepseek-ai/dsh-api-session-controller` 拥有 `ctx.sessionController`，Remote 命名空间 `session`。`src/commands.ts` 中 `SessionCommandController` 有 `create(request)`（:120-159，接受 `workspaceId`/`cwd`/`agentPreset`/`sessionId`，内部 `agents.createSession` + `workspace.attachSession`），还有 prompt/rename/fork/selectModel/cancel 等方法（文件共 602 行，本轮只细读了 create）。README.md:38-50 说明 create/list/prompt/fork/archive 语义。
- Client 侧已有 `ctx.sessions`（`ISessions`）：`sessions.create(request)`、`sessions.list`、`sessions.retain(target,{source})`、`sessions.using(...)`、`sessions.subagentAddress(id)`、`sessions.search(...)`、`sessions.fork(...)`（`dsh-api-session-controller/README.md:83-88`）；`uiWorkspace.startSession(workspaceId, {prompt})` 可创建并发消息。
- 读取会话最终回复 / 状态：Client 用标准 hook `useProjection(...)`（`dsh-client-ui-session/src/client/index.ts:152-187` 有 `useSessions`/`useSession`/`useProjection`/`useSessionStatus`）；Host 侧有 `ctx.sessionProjections`、`ctx.sessionQuery`、`session/list`、`session/events`、`session/state`、`session/observeState` 等（README 已列，方法签名待核实）。
- 内置「Agent Team」是**subagent 树内**协作（非跨顶层会话）：`@deepseek-ai/dsh-agent-team`（`ctx.agentTeams`，共享任务板/task DAG）、`@deepseek-ai/dsh-client-ui-agent-team`（`useProjection('agentTeam')` 的 TeamBoard）、`@deepseek-ai/dsh-tool-agent-team`。README 明确限制「通信 stays within one tree」——**本项目要的是跨顶层会话，不能直接用它，但可作为任务板 UI 的参考实现**。
- 权限约束可用机制（`dsh-doc/references/practices.md`，已验证）：
  - `ctx.tools.restrict()`（只能移除工具）/ `ctx.tools.guard()`（同步拒绝，顺序无关）
  - 需异步/问用户时用 `tools/pre-execute` 返回 `ask`
  - 加提示文本用 `ctx.systemPrompt.section()`；每 agent 上下文用 `agent.inject()`（注意它不唤醒 agent，要 `agent.followup()`）
  - 在 `agent/created` 里用 `agent.ctx` 注册 per-agent 行为，并在插件自己的 effect 里保留 disposer
  - waterfall 监听器不拥有决策时必须 `return next()`；`agent/pre-step` 改写要 spread `{...decision}`
  - 工具定义规范见 `dsh-doc/references/tool-design.md`：描述行为而非实现、参数规则放参数上、bounded outputs。
- Host↔Client 调用：`ctx.remote.<namespace>.<method>()` 返回 `RemoteResult`（`{ok:true,value}` / `{ok:false,error}`）；事件 `ctx.remote.$on(...)` 只接受白名单内的转发事件（`dsh-api-remotes/src/remote-events.ts:21`），Host 想推送自定义事件要么扩白名单要么自建 Remote namespace。简单 UI 操作可直接复用 `ctx.remote.commands.execute()`（`@deepseek-ai/dsh-commands` 有 `CommandRuntime.execute(agent, line, ...)`，Host 侧 `ctx.commands.register()`，见 `src/index.ts:263-431` 与 README:30-44）——但注意命令会写 `command/run`/`command/done` 日志，适合用户动作，不适合高频状态读取。
- **待补**：研究代理 `research-host-apis` 正在整理更完整的方法签名（session state/projection、tool 注册、systemPrompt、permission）。它已被要求立即结束并发报告；若本文件后面没有「附录：host-apis」小节，新会话应重新用 `subagent` 或直接 read 源码补齐。

### 3.4 DSH Web GUI 认证调试
- `browser_open http://127.0.0.1:62591` 返回「dsh web authentication required」，因为裸 tab 无 cookie。browser_* 工具应在已登录上下文运行；本轮未解决该 401（未深入，不影响插件开发）。若新会话需要在浏览器验证 UI，优先排查已登录的浏览器 tab / 认证 URL，别新建无 cookie tab。

## 4. 建议的下一步（给新会话）

1. `update_goal(resume)` 重新武装目标；读本文件 + `memory_get(b752b57f)`（项目定位）。
2. 补完 Host API 研究（等 `research-host-apis` 报告或自行读 `dsh-api-session-controller/src/commands.ts`、`dsh-session`、`dsh-tools`、`dsh-system-prompt`、`dsh-agent` 源码），确定：
   - 创建会话 + 发消息的最小可靠调用链（Client 侧 `ctx.sessions.create` + `uiWorkspace.startSession` 或 Host 工具内部调用）
   - 读取「最终回复/状态」的投影或查询 API
   - 跨会话消息是走 `agent.inject()` + `agent.followup()`，还是自建 Remote + storage domain
3. 做设计决策（建议先征询用户确认关键取舍）：
   - Agent 设定数据存哪里：插件自建 Host storage domain（`ctx.storage.domain`）vs session projection vs 简单 JSON 文件
   - 权限约束强制强度：代码层（`ctx.tools.guard()` + path/命令黑名单）vs 仅提示词层；建议两者结合且明确告知用户哪些是「硬约束」
   - 面板按钮放 `sidebar.panellist`（推荐，最贴近「工作区按钮栏」）还是额外在 `conversation.session.header.views.actions` 加入口
4. 按 3.2 骨架写文件（全部在工作区根目录或 `packages/team-hub/` 子目录，建议根目录以便 `install_bundle` 指向）。
5. `plugin_manager install_bundle`（target 为绝对目录）安装到 desktop profile；按 `application` 字段判断生效；新会话验证按钮与面板（注意 client 改动是否需要 `pnpm run dev:web` watcher 才能 HMR，否则需刷新）。
6. 按 `dsh-doc/references/verification.md` 跑一次 UI/UX 审查（可用 subagent）；修问题。
7. 发布前 `memory_search`（npm publish / devcred / git push / REST API），按规则 `102122fd` 发布 `@restregular/dsh-team-hub@0.1.0` 并推 GitHub；最终回复代码块给出安装 id；收尾发一个表情包。

## 5. 本轮已用工具 / 可复用命令片段

- 读 app.asar 目录（pwsh + Electron node），本轮多次使用，模式如下：
```powershell
$script = @'
const fs = require('node:fs'), path = require('node:path');
const dir = path.resolve(process.env.DSH_INSTALL_DIR, '..', 'dsh-client-ui-plugin-manager', 'src', 'client');
console.log(fs.readFileSync(path.join(dir,'index.ts'),'utf8'));
'@
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = $env:DSH_NODE_EXECUTABLE
$psi.Arguments = '-e "' + ($script -replace '"','\"') + '"'
$psi.Environment['ELECTRON_RUN_AS_NODE'] = '1'
$psi.UseShellExecute = $false
$psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true
$psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8; $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8
$p = [System.Diagnostics.Process]::Start($psi); $stderr = $p.StandardError.ReadToEndAsync(); $stdout = $p.StandardOutput.ReadToEnd(); $p.WaitForExit()
[Console]::Out.Write($stdout); [Console]::Error.Write($stderr.Result)
```
- 包目录解析：`path.resolve(process.env.DSH_INSTALL_DIR, '..', '<pkg-name>')`（`DSH_INSTALL_DIR` 本身已是 `@deepseek-ai/dsh`，所以 `..` 才是 `@deepseek-ai` 目录）。

## 6. 已完成 / 未完成清单

- [x] 读 dsh-doc 技能与全部相关 references（plugin-development / host-plugin / ui-plugin / practices / user-actions / verification / tool-design / packages / artwork / plugin-details 未全读）
- [x] 研究 DSH UI 插槽（research-ui-slots 报告见本文 3.1、3.3）——完整
- [x] 研究打包/安装/发布（research-packaging 报告见本文 3.2）——完整
- [ ] 研究 Host 会话/工具 API（research-host-apis 报告待收，见 3.3 待补）
- [ ] 设计架构 / 征询用户关键决策
- [ ] 写插件代码（Host + Client + 元数据 + 图标）
- [ ] 安装到本地 profile 并在浏览器验证
- [ ] UI/UX 审查
- [ ] npm 发布 + GitHub 推送 + 最终回复给出安装 id
- [ ] 发表情包（收尾规则 481f4747）

---

## 附录：host-apis 研究代理报告（已收到，全部 VERIFIED 除非标注，路径前缀 `D:\soft\dsh\resources\app.asar\dsh\node_modules\@deepseek-ai\`）

### A. 会话 API 精确签名
- `ctx.sessions: SessionStore`（`dsh-session/src/index.ts`:38-42 声明，1144 class）：`create(id?,options?)` 1206、`prepare` 1238、`enter` 1311、`announce` 1367、`flush` 1422、`get(id)` 1455、`list()` 1463、`fork(source,boundary?,childId?)` 1483。`Session.deriveMessages(): Message[]` 1079-1100；`eventAt/snapshotEvents/ownEvents` 已 deprecated，勿用。
- `ctx.agents: AgentRegistry`（`dsh-agent/src/index.ts`）：`create(options): Promise<AgentHandle>` 410、`resume` 429、`get(id)` 580、`list()` 588。`Agent` 表面（`runtime-types.ts`:190-273）：`cancel` 213、`whenIdle` 221、`send` 245、`followup` 252、`steer` 261、`inject` 271。
- **`ctx.sessionController`**（`dsh-api-session-controller/src/index.ts`:74-79 声明，135 class，namespace `'session'`）：
  - `list(req,signal)` 281、`search` 295、`create(req)` 306、`fork` 448、`prompt(req,signal)` 467、`rename` 436、`updateQueue` 509、`cancel` 519、`events` 542、`observeEvent` 553、`observeProjections` 564、`state` 575、`observeState` 586、`wait` 597、`follow` 609、`projections` 620、`control` 630、`selectModel` 316。
  - 请求类型（`src/types.ts`）：`SessionCreateRequest{workspaceId?,cwd?,sessionId?,agentPreset?}` 268-277；`SessionPromptRequest{requestId,sessionId,mode:'queue'|'steer',content:PromptContentPart[],clientTimeZone?}` 324-332；`SessionState{cursor,active,running,queue,pendingInput}` 611-621；`SessionWaitRequest{sessionId,timeoutMs?,afterSeq?,maxMessages?}` 628-635；`SessionWaitValue{reason:'idle'|'input-required'|'timeout',state,output}` 644-649，output.records 为 assistant 历史记录（默认 wait 30s）。
  - 实现：`commands.ts` create 120-159（含 workspace.attachSession）、prompt 321-387（内部 `agent.followup()`/`steer()` 在 373-375）；`state/controller.ts` wait 56-122。
  - **结论**：新建/打开会话→`create({workspaceId})`；派任务→`prompt(...)`（只确认接受，不等完成）；读最终回复→`wait(...).output.records` / `state()` / `events` 过滤 `assistant/message`；进程内 `ctx.sessions.get(id)?.deriveMessages()`。
- `ctx.sessionQuery`（`dsh-session-query/src/index.ts`）：`observeSession` 140、`inspectSession` 155、`listSessions` 186、`readSurface` 322、`traceSession` 339、`searchSessions` 165、`searchEvents` 176。
- 跨会话消息：`ctx.subagents.sendMessage(sender,targetId,content,options)`（`dsh-subagent/src/index.ts`:368-375）**仅限同一 subagent tree**；任意会话用 `sessionController.prompt` 或 `agent.followup/steer/inject`。`ctx.sessionReferenceResolver`（`dsh-session-reference/src/index.ts`:88）有 `listCandidates` 185、`prepare` 310，在 `agent/pre-step` 注入跨域会话快照（durable untrusted context）。

### B. 自定义工具
- `defineTool(options)`（`dsh-tools/src/schema.ts`:555-557）；`DefineToolOptions` 484-546：name/description/parameters（每个参数带 type/required/description）/output{schema,render}/execute(args,exec)。示例见 `dsh-tools/README.md`:38-62。注册即进入 prompt schema（README:30）。
- `ToolsService`（`dsh-tools/src/index.ts`:99）：`register` 128、`restrict` 162（须 scoped）、`get` 239、`guard` 384、`checkGuards` 393、`execute` 375 等。事件：`tools/pre-execute` 18、`tools/execute` 29、`tools/post-execute` 41、`tools/result` 49、`tools/change` 56。`tools/pre-execute` 可返回 `allow|deny|cancel|ask`（contracts.ts:375-379）。

### C. Prompt / 权限
- `ctx.systemPrompt`（`dsh-system-prompt/src/index.ts`:436）：`section(section)` 485、`context` 520、`variable` 568 等；`PromptSection{name,order,text}` 53-76；事件 `system-prompt/assemble` 31（waterfall）、`system-prompt/change` 37。
- **没有通用 forbidden-files/forbidden-commands API**（VERIFIED 否定结论）。组合方案：文件 sandbox（`ctx.sandboxPolicy.registerWritableRoot`）+ bash/pwsh sandbox + `tools.restrict/guard` + prompt section。这些组合细节是 INFERRED。
- per-agent 注册：在 `agent/created` 里用 `agent.ctx`，并在插件自己 effect 里保留 disposer。

### D. 事件
- `session/created` 56、`session/disposed` 65、`session/event` 79、`session/flush` 87（`dsh-session/src/index.ts`:43-88）。
- 事件类型（`dsh-session/src/types.ts`:287-410）：`turn/start` 294、`turn/end` 303、`assistant/message` 349、`tool/result` 383。
- `agent/created` 291、`agent/status` 310、`agent/pre-step` 351、`agent/assistant-stream` 400（`dsh-agent/src/runtime-types.ts`:275-431）。
- `api-session/added/removed/status/activity/error`（`dsh-api-session-controller/src/types.ts`:677-714）。
- 「session finished」无同名事件；最接近 `session/event` 过滤 `turn/end`、`agent/status:'idle'`、`api-session/status(false)`（`practices.md`:28 推荐等 `turn/end`/`assistant/message`）。

### E. 注意事项
1) 没有 live `cordis_inspect_*` 核验；实际挂载服务/Config schema/Client 生成调用面需插件侧用 inspection 或容错注入验证。
2) `ctx.remote.session.<method>` 是 INFERRED（namespace 已验证来自 constructor）。
3) `session/prompt` 只确认接受；必须靠 `wait`/`state`/event 观察完成。
4) 不要写新 session event type；`appendPluginRecord()` 保留给 DSH experimental。
