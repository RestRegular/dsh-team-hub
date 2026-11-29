/**
 * @restregular/dsh-team-hub — Host half.
 *
 * 四个半边，任一失败只记日志、绝不把异常抛回 cordis（desktop fail-loud：
 * 一个 entry 失败会拖垮整个应用）：
 *   1) ctx.teamHub 服务：看板状态的读写与 JSON 持久化；
 *   2) HTTP API /team-hub/api：给 Client 画布面板读写状态（带宿主围栏鉴权）；
 *   3) Agent 工具：列出 Agent、派任务/发消息、查状态、取回复、建卡片；
 *   4) 权限：tools.guard 硬拦截 + per-agent inject 软约束。
 */

import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createUserMessage, BlockAssembler } from '@deepseek-ai/dsh-llm'

const NS = 'dsh-team-hub'
const log = (...a) => console.log(`[${NS}]`, ...a)
const warn = (...a) => console.warn(`[${NS}]`, ...a)

function part(label, fn) {
  try { fn() } catch (error) { warn(`${label} 未能加载(已忽略):`, error?.message ?? String(error)) }
}

/* ------------------------------------------------------------------ 存储 */

function boardPath() {
  const base = process.env.DSH_HOME
    || (process.env.USERPROFILE ? join(process.env.USERPROFILE, '.dsh') : null)
    || (process.env.HOME ? join(process.env.HOME, '.dsh') : null)
  if (!base) throw new Error('无法定位 DSH_HOME 用户目录')
  return join(base, 'team-hub', 'board.json')
}

function defaultBoard() {
  return {
    version: 1, agents: [], removed: [], messages: [], tasks: [], panels: [],
    // 预设：Agent 设定 / 职责边界 / 保存与恢复进度提示词，供新建 Agent 与高级设定下拉选择。
    presets: { identity: [], duties: [], savePrompt: [], restorePrompt: [] },
    settings: {},
    updatedAt: 0,
  }
}

function loadBoard(file) {
  try {
    if (!existsSync(file)) return defaultBoard()
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (!parsed || typeof parsed !== 'object') return defaultBoard()
    return {
      version: 1,
      agents: Array.isArray(parsed.agents) ? parsed.agents : [],
      removed: Array.isArray(parsed.removed) ? parsed.removed : [],
      messages: Array.isArray(parsed.messages) ? parsed.messages : [],
      tasks: Array.isArray(parsed.tasks) ? parsed.tasks : [],
      panels: Array.isArray(parsed.panels) ? parsed.panels : [],
      presets: {
        identity: Array.isArray(parsed.presets?.identity) ? parsed.presets.identity : [],
        duties: Array.isArray(parsed.presets?.duties) ? parsed.presets.duties : [],
        savePrompt: Array.isArray(parsed.presets?.savePrompt) ? parsed.presets.savePrompt : [],
        restorePrompt: Array.isArray(parsed.presets?.restorePrompt) ? parsed.presets.restorePrompt : [],
      },
      settings: parsed.settings && typeof parsed.settings === 'object' && !Array.isArray(parsed.settings) ? parsed.settings : {},
      updatedAt: Number(parsed.updatedAt) || 0,
    }
  } catch (error) {
    warn('看板读取失败，使用空看板:', error?.message)
    return defaultBoard()
  }
}

function createStore() {
  const file = boardPath()
  let board = loadBoard(file)
  // 阻塞式提问：panelId -> { resolve, timer }，用户回答后由 /panel/answer 唤醒等待中的工具。
  const pendingAsks = new Map()
  const save = () => {
    try {
      mkdirSync(dirname(file), { recursive: true })
      board.updatedAt = Date.now()
      writeFileSync(file, JSON.stringify(board, null, 2), 'utf8')
    } catch (error) { warn('看板写入失败:', error?.message) }
  }
  const snapshot = (workspaceId) => {
    const copy = JSON.parse(JSON.stringify(board))
    if (workspaceId) {
      copy.agents = copy.agents.filter((a) => a.workspaceId === workspaceId)
      const ids = new Set(copy.agents.map((a) => a.id))
      copy.messages = copy.messages.filter((m) => ids.has(m.from) || ids.has(m.to))
      copy.tasks = copy.tasks.filter((t) => ids.has(t.from) || ids.has(t.to))
      copy.panels = copy.panels.filter((p) => ids.has(p.agentId))
    }
    return copy
  }
  const findAgent = (id) => board.agents.find((a) => a.id === id)
  const findBySession = (sessionId) => board.agents.find((a) => a.sessionId === sessionId)
  return {
    file, snapshot, save, findAgent, findBySession, pendingAsks,
    getSettings() {
      return { presets: JSON.parse(JSON.stringify(board.presets || {})), settings: JSON.parse(JSON.stringify(board.settings || {})) }
    },
    setSettings({ presets, settings }) {
      if (presets && typeof presets === 'object') {
        for (const key of ['identity', 'duties', 'savePrompt', 'restorePrompt']) {
          if (Array.isArray(presets[key])) board.presets[key] = presets[key]
            .filter((x) => (typeof x === 'string' && x.trim()) || (x && typeof x === 'object'))
            .slice(0, 100)
            .map((x) => {
              if (x && typeof x === 'object') {
                const value = String(x.value ?? '').slice(0, 4000)
                return { label: String(x.label ?? '').slice(0, 80) || value.split('\n')[0].slice(0, 40) || '预设', value }
              }
              return { label: String(x).split('\n')[0].slice(0, 40) || '预设', value: String(x).slice(0, 4000) }
            })
        }
      }
      if (settings && typeof settings === 'object') board.settings = { ...board.settings, ...settings }
      save()
      return this.getSettings()
    },
    upsertAgent(input) {
      const id = String(input.id || randomUUID())
      const existing = findAgent(id)
      const agent = {
        id,
        workspaceId: input.workspaceId ?? existing?.workspaceId ?? null,
        sessionId: input.sessionId ?? existing?.sessionId ?? null,
        icon: input.icon ?? existing?.icon ?? '🤖',
        name: String(input.name ?? existing?.name ?? 'Agent').slice(0, 80),
        identity: String(input.identity ?? existing?.identity ?? '').slice(0, 2000),
        duties: String(input.duties ?? existing?.duties ?? '').slice(0, 4000),
        savePrompt: String(input.savePrompt ?? existing?.savePrompt ?? '').slice(0, 4000),
        restorePrompt: String(input.restorePrompt ?? existing?.restorePrompt ?? '').slice(0, 4000),
        // 会话模型（从会话创建 Agent 时记录，provider/model 用 '/' 连接）；卡片最新回复缓存。
        model: String(input.model ?? existing?.model ?? ''),
        lastReply: String(input.lastReply ?? existing?.lastReply ?? '').slice(0, 8000),
        lastReplyAt: Number.isFinite(input.lastReplyAt) ? input.lastReplyAt : (existing?.lastReplyAt ?? 0),
        // 会话默认权限预设（走 DSH 原生 /permission）；0=不自动刷新，>0=上下文占用百分比阈值。
        defaultPermission: String(input.defaultPermission ?? existing?.defaultPermission ?? ''),
        contextLimit: Number.isFinite(input.contextLimit) ? input.contextLimit : (existing?.contextLimit ?? 0),
        x: Number.isFinite(input.x) ? input.x : (existing?.x ?? 80),
        y: Number.isFinite(input.y) ? input.y : (existing?.y ?? 80),
        permissions: {
          denyTools: Array.isArray(input.permissions?.denyTools) ? input.permissions.denyTools : (existing?.permissions?.denyTools ?? []),
          writeFiles: Array.isArray(input.permissions?.writeFiles) ? input.permissions.writeFiles : (existing?.permissions?.writeFiles ?? []),
          readFiles: Array.isArray(input.permissions?.readFiles) ? input.permissions.readFiles : (existing?.permissions?.readFiles ?? []),
          canCreateAgent: input.permissions?.canCreateAgent === true ? true : (existing?.permissions?.canCreateAgent === true),
        },
        status: existing?.status ?? 'idle',
        lastMessage: existing?.lastMessage ?? '',
        lastMessageAt: Number.isFinite(input.lastMessageAt) ? input.lastMessageAt : (existing?.lastMessageAt ?? 0),
        updatedAt: Date.now(),
      }
      if (existing) Object.assign(existing, agent)
      else board.agents.push(agent)
      save()
      return agent
    },
    moveAgent({ id, x, y }) {
      const agent = findAgent(id)
      if (!agent) return null
      agent.x = Number(x) || 0
      agent.y = Number(y) || 0
      agent.updatedAt = Date.now()
      save()
      return agent
    },
    /** 移除 = 软删除：卡片移入 removed 列表，保留 sessionId 以便会话恢复时还原。 */
    removeAgent(id) {
      const i = board.agents.findIndex((a) => a.id === id)
      if (i < 0) return false
      const [agent] = board.agents.splice(i, 1)
      board.removed = Array.isArray(board.removed) ? board.removed : []
      board.removed.push({ ...agent, removedAt: Date.now() })
      if (board.removed.length > 500) board.removed.splice(0, board.removed.length - 500)
      board.messages = board.messages.filter((m) => m.from !== id && m.to !== id)
      board.tasks = board.tasks.filter((t) => t.from !== id && t.to !== id)
      save()
      return true
    },
    restoreAgent(id) {
      board.removed = Array.isArray(board.removed) ? board.removed : []
      const i = board.removed.findIndex((a) => a.id === id)
      if (i < 0) return false
      const [agent] = board.removed.splice(i, 1)
      delete agent.removedAt
      agent.status = agent.sessionId ? 'idle' : 'uninstantiated'
      agent.updatedAt = Date.now()
      if (!board.agents.some((a) => a.id === id)) board.agents.push(agent)
      save()
      return agent
    },
    removedAgents(workspaceId) {
      const list = Array.isArray(board.removed) ? board.removed : []
      return workspaceId ? list.filter((a) => a.workspaceId === workspaceId) : list.slice()
    },
    addMessage({ from, to, text, kind = 'message', mode = 'queue' }) {
      const record = { id: randomUUID(), from, to, text: String(text).slice(0, 8000), kind, mode: mode === 'steer' ? 'steer' : 'queue', createdAt: Date.now(), status: 'sent' }
      board.messages.push(record)
      if (board.messages.length > 500) board.messages.splice(0, board.messages.length - 500)
      const target = findAgent(to)
      if (target) { target.lastMessage = record.text; target.lastMessageAt = Date.now(); target.status = 'working'; target.updatedAt = Date.now() }
      save()
      return record
    },
    addTask({ from, to, text, mode = 'queue' }) {
      const task = { id: randomUUID(), from, to, text: String(text).slice(0, 8000), status: 'queued', mode: mode === 'steer' ? 'steer' : 'queue', createdAt: Date.now() }
      board.tasks.push(task)
      if (board.tasks.length > 500) board.tasks.splice(0, board.tasks.length - 500)
      const target = findAgent(to)
      if (target) { target.lastMessage = text; target.lastMessageAt = Date.now(); target.status = 'working'; target.updatedAt = Date.now() }
      save()
      return task
    },
    markDone(sessionId, text) {
      const agent = findBySession(sessionId)
      if (!agent) return false
      agent.status = 'done'
      agent.lastMessage = String(text ?? '').slice(0, 8000)
      agent.updatedAt = Date.now()
      save()
      return true
    },
    /** Agent 提交到看板的内容（按 Agent 标签页隔离，前端按 agentId 分组）。
     *  location='board'（默认）进团队看板；'agentCard' 进卡片右侧即时信息区，
     *  每次新提交覆盖同 Agent 上一条 agentCard 记录（本文件只留最新一条）。 */
    submitPanel({ id, agentId, agentName, title, template, contentType, content, renderCode, layout, location, questions, blocking, timeoutMs, source }) {
      board.panels = Array.isArray(board.panels) ? board.panels : []
      const pid = id || randomUUID()
      const existing = id ? board.panels.find((p) => p.id === pid) : undefined
      const safeLayout = (layout && typeof layout === 'object') ? {
        x: Number.isFinite(layout.x) ? layout.x : (existing?.layout?.x ?? 0),
        y: Number.isFinite(layout.y) ? layout.y : (existing?.layout?.y ?? 0),
        width: Number.isFinite(layout.width) ? layout.width : (existing?.layout?.width ?? 320),
        height: Number.isFinite(layout.height) ? layout.height : (existing?.layout?.height ?? 200),
      } : (existing?.layout ?? { x: 0, y: 0, width: 320, height: 200 })
      const qType = ['plaintext', 'markdown', 'html', 'csv', 'list', 'json', 'question', 'approval'].includes(contentType)
        ? contentType : (existing?.contentType ?? 'plaintext')
      // question/approval 只属于卡片即时信息区，强制到此位置（避免 Agent 误传 board 导致看不到）。
      const loc = ['question', 'approval'].includes(qType)
        ? 'agentCard'
        : (['board', 'agentCard'].includes(location) ? location : (existing?.location ?? 'board'))
      const panel = {
        id: pid,
        agentId: agentId ?? existing?.agentId ?? null,
        agentName: String(agentName ?? existing?.agentName ?? '').slice(0, 120),
        title: String(title ?? existing?.title ?? agentName ?? '面板').slice(0, 200),
        template: ['none', 'status', 'metrics', 'progress', 'custom'].includes(template)
          ? template : (existing?.template ?? 'none'),
        contentType: qType,
        content: String(content ?? existing?.content ?? '').slice(0, 20000),
        // Agent 自写渲染代码只做纯展示存储，不在此执行；前端用 sandbox iframe 或安全渲染。
        renderCode: String(renderCode ?? existing?.renderCode ?? '').slice(0, 20000),
        layout: safeLayout,
        location: loc,
        // question/approval 类型：题目数组 [{id, question, detail?, options?, multiSelect?}]，blocking=是否等待回答。
        questions: (qType === 'question' || qType === 'approval')
          ? (Array.isArray(questions) ? questions.slice(0, 20).map((q) => ({
              id: String(q?.id ?? randomUUID()).slice(0, 100),
              question: String(q?.question ?? '').slice(0, 2000),
              detail: q?.detail === undefined ? undefined : String(q.detail).slice(0, 4000),
              header: q?.header === undefined ? undefined : String(q.header).slice(0, 200),
              options: Array.isArray(q?.options) ? q.options.slice(0, 20).map((o) => ({
                label: String(o?.label ?? '').slice(0, 300),
                description: o?.description === undefined ? undefined : String(o.description).slice(0, 800),
              })) : undefined,
              multiSelect: q?.multiSelect === true,
              input: q?.input === true, // 允许自由文本输入（输入框）
            })) : [])
          : undefined,
        // question/approval 都支持 blocking：approval 的阻塞语义是「提交后立即结束本轮、禁用卡片操作，
        // 用户提交审批后以带结果的新消息继续」，不在 Host 侧等待（与 question 的 pendingAsks 等待不同）。
        blocking: ['question', 'approval'].includes(qType) ? blocking === true : false,
        timeoutMs: ['question', 'approval'].includes(qType) && Number.isFinite(timeoutMs) ? Math.min(Math.max(timeoutMs, 1000), 3_600_000) : undefined,
        source: source === 'approvalWatcher' ? 'approvalWatcher' : (existing?.source ?? undefined),
        updatedAt: Date.now(),
        createdAt: existing?.createdAt ?? Date.now(),
      }
      if (existing) Object.assign(existing, panel)
      else board.panels.push(panel)
      // 即时信息区：展示型内容（文本/MD/html/csv/list/json）共享一个"内容"标签，新覆盖旧；
      // question/approval 各自单独标签，回答/处理后由前端移除，所以覆盖只作用于展示型内容。
      const DISPLAY_TYPES = ['plaintext', 'markdown', 'html', 'csv', 'list', 'json']
      if (loc === 'agentCard' && DISPLAY_TYPES.includes(qType)) {
        board.panels = board.panels.filter((p) =>
          p.id === pid || p.location !== 'agentCard' || !DISPLAY_TYPES.includes(p.contentType) || p.agentId !== panel.agentId)
      }
      if (board.panels.length > 500) board.panels.splice(0, board.panels.length - 500)
      save()
      return panel
    },
    listPanels(workspaceId) {
      board.panels = Array.isArray(board.panels) ? board.panels : []
      const list = board.panels.slice()
      if (!workspaceId) return list
      const ids = new Set(board.agents.filter((a) => a.workspaceId === workspaceId).map((a) => a.id))
      return list.filter((p) => ids.has(p.agentId))
    },
    findPanel(id) {
      board.panels = Array.isArray(board.panels) ? board.panels : []
      return board.panels.find((p) => p.id === id)
    },
    removePanel(id) {
      board.panels = Array.isArray(board.panels) ? board.panels : []
      const i = board.panels.findIndex((p) => p.id === id)
      if (i < 0) return false
      board.panels.splice(i, 1)
      save()
      return true
    },
  }
}

/* --------------------------------------------------------- 会话调用辅助 */

function abortSignal() {
  const c = new AbortController()
  setTimeout(() => c.abort(), 30_000).unref?.()
  return c.signal
}

/* ---------------------------------------- 刷新实例期间的消息暂存与重放 */
// 刷新会归档旧会话；这期间别人发给该 Agent 的消息如果直接推给旧会话就会丢。
// 所有消息都经 sessionPrompt 下发，因此在这里按 sessionId 暂存：
//   oldSessionId -> [{ text, mode }]，刷新完成后按「插话优先、排队其次，同类合并成一条」重放到新会话。
const heldPrompts = new Map()

function holdPromptsFor(sessionId) {
  if (sessionId) heldPrompts.set(sessionId, [])
}
function cancelHold(sessionId) {
  if (sessionId) heldPrompts.delete(sessionId)
}
/** 重放暂存消息：steer 合并成一条先发，queue 合并成一条随后发。返回各类条数。 */
async function replayHeldPrompts(ctx, oldSessionId, newSessionId) {
  const items = heldPrompts.get(oldSessionId) || []
  heldPrompts.delete(oldSessionId)
  if (!newSessionId || items.length === 0) return { steer: 0, queue: 0 }
  const controller = ctx.get('sessionController')
  if (!controller || typeof controller.prompt !== 'function') throw new Error('sessionController 不可用')
  const groups = { steer: items.filter((x) => x.mode === 'steer'), queue: items.filter((x) => x.mode === 'queue') }
  const send = async (list, mode) => {
    if (!list.length) return
    const text = list.length === 1
      ? list[0].text
      : `【刷新期间${mode === 'steer' ? '插话' : '排队'}消息·共 ${list.length} 条，已合并】\n\n`
        + list.map((x, i) => `${i + 1}. ${x.text}`).join('\n\n---\n\n')
    const res = await controller.prompt({
      requestId: randomUUID(), sessionId: newSessionId,
      mode: mode === 'steer' ? 'steer' : 'queue',
      content: [{ type: 'text', text }], clientTimeZone: 'Asia/Shanghai',
    }, abortSignal())
    if (res && res.ok === false) throw new Error(res.error?.message || '重放暂存消息失败')
  }
  // 先插话（立即打断新会话当前轮），再排队（按顺序处理）。
  await send(groups.steer, 'steer')
  await send(groups.queue, 'queue')
  return { steer: groups.steer.length, queue: groups.queue.length }
}

async function sessionPrompt(ctx, agent, text, mode = 'queue') {
  // 刷新期间：目标会话处于暂存态，先收集不发送。
  if (agent?.sessionId && heldPrompts.has(agent.sessionId)) {
    heldPrompts.get(agent.sessionId).push({ text, mode: mode === 'steer' ? 'steer' : 'queue', at: Date.now() })
    return true
  }
  const controller = ctx.get('sessionController')
  if (!controller || typeof controller.prompt !== 'function') throw new Error('sessionController 不可用')
  // mode: 'queue'（排队，followup）/ 'steer'（插话，当前轮下一 step 立即唤醒）。
  const res = await controller.prompt({
    requestId: randomUUID(),
    sessionId: agent.sessionId,
    mode: mode === 'steer' ? 'steer' : 'queue',
    content: [{ type: 'text', text }],
    clientTimeZone: 'Asia/Shanghai',
  }, abortSignal())
  if (res && res.ok === false) throw new Error(res.error?.message || 'session/prompt 失败')
  return true
}

async function sessionState(ctx, sessionId) {
  const controller = ctx.get('sessionController')
  if (!controller || typeof controller.state !== 'function') return null
  const res = await controller.state({ sessionId }, abortSignal())
  if (res && res.ok === false) return null
  return res?.value ?? res ?? null
}

/** 读取会话的上下文占用（contextPressure 投影），供面板做「上下文上限自动刷新」判断。 */
async function sessionContextPressure(ctx, sessionId) {
  const controller = ctx.get('sessionController')
  if (!controller || typeof controller.projections !== 'function') return null
  try {
    const res = await controller.projections({ sessionId }, abortSignal())
    if (res && res.ok === false) return null
    const value = res?.value ?? res
    if (!value || value.kind !== 'sequenced' || !value.values) return null
    const p = value.values.contextPressure
    if (!p) return null
    const used = p.projectedTokens ?? p.pressureTokens
    if (used === undefined || !p.contextWindow) return null
    return { used, window: p.contextWindow, percent: Math.min(100, Math.round(used / p.contextWindow * 100)) }
  } catch { return null }
}

/**
 * 读取会话的「实例信息」投影（与会话界面底部同源）：统计 / token / 上下文 / 模型 / 权限 / 标题。
 * Host 侧冷读 sessionController.projections，不依赖客户端 remote 调用。
 */
async function sessionInfo(ctx, sessionId) {
  const controller = ctx.get('sessionController')
  if (!controller || typeof controller.projections !== 'function') return null
  try {
    const res = await controller.projections({ sessionId }, abortSignal())
    if (res && res.ok === false) return null
    const value = res?.value ?? res
    if (!value || value.kind !== 'sequenced' || !value.values) return null
    const v = value.values
    const stats = v.sessionStats || {}
    const usage = v.tokenUsage || {}
    const pressure = v.contextPressure || {}
    const used = pressure.projectedTokens ?? pressure.pressureTokens
    const cacheRead = Number(usage.cacheReadTokens) || 0
    const uncachedInput = Number(usage.uncachedInputTokens) || 0
    const cacheWrite = Number(usage.cacheWriteTokens) || 0
    const outputTokens = Number(usage.outputTokens) || 0
    // 与原生会话界面一致：缓存命中率 = cacheRead / (uncached + cacheRead + cacheWrite)。
    const billedInput = uncachedInput + cacheRead + cacheWrite
    return {
      title: typeof v.title === 'string' ? v.title : null,
      stats: {
        turns: Number(stats.turns) || 0, steps: Number(stats.steps) || 0,
        llmMs: Number(stats.llmMs) || 0, toolMs: Number(stats.toolMs) || 0,
        ttftMs: Number(stats.ttftMs) || 0, ttftSteps: Number(stats.ttftSteps) || 0,
        decodeMs: Number(stats.decodeMs) || 0, decodeTokens: Number(stats.decodeTokens) || 0,
      },
      usage: {
        totalTokens: billedInput + outputTokens,
        inputTokens: billedInput,
        outputTokens,
        cacheHitPercent: billedInput > 0 ? Math.round(cacheRead / billedInput * 100) : null,
      },
      context: {
        used: used === undefined ? null : Number(used),
        window: pressure.contextWindow ? Number(pressure.contextWindow) : null,
        percent: used !== undefined && pressure.contextWindow
          ? Math.min(100, Math.round(used / pressure.contextWindow * 100)) : null,
      },
      model: v.modelSelection?.next || v.modelSelection?.lastUsed || null,
      permission: v.permissions?.currentValue || null,
    }
  } catch (error) { warn('读取会话信息失败:', error?.message); return null }
}

async function sessionReply(ctx, sessionId, maxMessages = 12) {
  const controller = ctx.get('sessionController')
  if (!controller || typeof controller.wait !== 'function') return ''
  const res = await controller.wait({ sessionId, timeoutMs: 8000, maxMessages }, abortSignal())
  if (res && res.ok === false) return ''
  const value = res?.value ?? res
  const records = value?.output?.records ?? []
  for (const record of records) {
    const content = record?.event?.data?.message?.content
    if (record?.event?.type !== 'assistant/message' || !Array.isArray(content)) continue
    const text = content.filter((b) => b?.type === 'text').map((b) => b.text).join('')
    if (text) return text.slice(0, 8000)
  }
  return ''
}

function boundariesOf(agent) {
  const parts = [`你是团队中的「${agent.name}」。`]
  if (agent.identity) parts.push(`身份：${agent.identity}`)
  if (agent.duties) parts.push(`职责边界：${agent.duties}`)
  const p = agent.permissions ?? {}
  if (p.denyTools?.length) parts.push(`禁止使用的工具：${p.denyTools.join('、')}（这是硬约束，由系统强制执行）。`)
  if (p.writeFiles?.length) parts.push(`允许写入的文件范围：${p.writeFiles.join('、')}。`)
  if (p.readFiles?.length) parts.push(`可读文件范围：${p.readFiles.join('、')}。`)
  parts.push(p.canCreateAgent
    ? '你已获授权，可使用 team_hub_create_agent 创建新的 Agent 卡片。'
    : '你未被授权创建 Agent，禁止调用 team_hub_create_agent（硬约束）。')
  return parts.join('\n')
}

/* -------------------------- 从会话生成 Agent 设定 -------------------------- */

/** 按 sessionId 反查所属工作区 id（画布按 workspaceId 过滤卡片，必须填上）。 */
function workspaceOfSession(ctx, sessionId) {
  try {
    const registry = ctx.get('workspaceRegistry')
    const list = registry?.list?.() || []
    const ws = list.find((w) => (w.sessionIds || []).includes(sessionId))
    return ws?.id ?? null
  } catch { return null }
}

/** 取会话当前模型选择（provider/model/reasoningEffort），用于生成与切换模型。 */
function sessionModelOf(ctx, sessionId) {
  const sessions = ctx.get('sessions')
  const session = sessions?.get?.(sessionId)
  const header = session?.requestHeader?.()
  if (header?.config?.provider && header?.config?.model) {
    return { provider: header.config.provider, model: header.config.model, reasoningEffort: header.config.reasoningEffort }
  }
  const def = ctx.get('agentDefaultModel')?.currentSelection?.()
  if (def?.provider && def?.model) return { provider: def.provider, model: def.model, reasoningEffort: def.reasoningEffort }
  return null
}

/**
 * 用大模型根据会话内容生成 Agent 的动态字段（名称/图标/身份/职责边界）。
 * model = 用户指定（当前会话模型 / 指定模型）；静态信息（模型、默认提示词、权限）由调用方直接取。
 */
async function generateAgentProfile(ctx, { sessionId, provider, model, reasoningEffort }) {
  const sessions = ctx.get('sessions')
  const session = sessions?.get?.(sessionId)
  if (!session) throw new Error('会话未激活，无法读取内容')
  // 取最近的消息作为素材（deriveMessages 已投影，包含 user/assistant）。
  const msgs = session.deriveMessages().slice(-40)
  const digest = msgs.map((m) => {
    const text = Array.isArray(m.content)
      ? m.content.filter((b) => b && typeof b.text === 'string').map((b) => b.text).join(' ')
      : ''
    return `${m.role}: ${String(text).slice(0, 600)}`
  }).filter((s) => s.trim().length > 4).join('\n').slice(0, 12000)
  const system = [
    '你是团队中枢的 Agent 设定生成器。根据给定会话内容，推断这个会话中的助手适合被定义成什么 Agent。',
    '只输出一个紧凑 JSON 对象，不要 Markdown 代码块、不要多余解释，字段：',
    '{"name":"简短的Agent名称(不超过12字)","icon":"一个emoji","identity":"身份设定(1-3句)","duties":"职责边界(2-4句，说明负责什么、不负责什么)"}',
  ].join('\n')
  const options = {
    provider, model,
    ...(reasoningEffort ? { reasoningEffort } : {}),
    messages: [createUserMessage({
      content: [{ type: 'text', text: `会话内容摘要：\n${digest || '（会话暂无内容，请给出一个通用的研发协作 Agent 设定）'}` }],
      source: { kind: 'team-hub', form: 'agent-generate' },
    })],
    system,
    maxTokens: 800,
    temperature: 0.3,
    sessionId,
  }
  const assembler = new BlockAssembler()
  const llm = ctx.get('llm') // Cordis 禁止未 inject 时用 ctx.llm 属性，必须走 ctx.get。
  if (!llm || typeof llm.stream !== 'function') throw new Error('LLM 服务不可用')
  for await (const chunk of llm.stream(options)) assembler.push(chunk)
  const text = assembler.blocks()
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text).join('').trim()
  // 容错解析：剥掉可能的代码围栏与前后杂字。
  let raw = text.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim()
  const s = raw.indexOf('{'), e = raw.lastIndexOf('}')
  if (s < 0 || e < s) throw new Error('模型未返回有效的设定 JSON')
  const data = JSON.parse(raw.slice(s, e + 1))
  return {
    name: String(data.name || '新Agent').slice(0, 40),
    icon: String(data.icon || '🤖').slice(0, 8),
    identity: String(data.identity || '').slice(0, 2000),
    duties: String(data.duties || '').slice(0, 4000),
  }
}

/* --------------------------------------------------------------- HTTP API */

function refuseRequest(ctx, req) {
  let connection
  try { connection = ctx.get('connection') } catch { connection = undefined }
  const gate = connection?.requestRejection
  if (typeof gate === 'function') {
    try {
      const status = gate.call(connection, req)
      return typeof status === 'number' ? status : undefined
    } catch { return 403 }
  }
  return undefined
}

function writeJson(res, body, status = 200) {
  try {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(body))
  } catch { /* 客户端断开 */ }
}

async function readBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const raw = Buffer.concat(chunks).toString('utf8')
  if (!raw) return {}
  try { return JSON.parse(raw) } catch { throw new Error('请求体不是合法 JSON') }
}

function mountApi(ctx, store) {
  ctx.inject(['webServer'], (svcCtx) => {
    const webServer = svcCtx.get('webServer')
    if (!webServer || typeof webServer.register !== 'function') {
      warn('webServer 不可用，面板 API 不注册')
      return
    }
    svcCtx.effect(() => webServer.register({
      kind: 'prefix',
      path: '/team-hub/api',
      handler: async (req, res) => {
        const refusal = refuseRequest(ctx, req)
        if (refusal) return writeJson(res, { ok: false, error: { message: refusal === 401 ? '请先登录 DSH' : '不受信任的请求' } }, refusal)
        try {
          const url = new URL(req.url || '/', 'http://localhost')
          const path = url.pathname.replace(/^\/team-hub\/api/, '') || '/state'
          const method = (req.method || 'GET').toUpperCase()

          if (path === '/state' && method === 'GET') {
            return writeJson(res, { ok: true, value: store.snapshot(url.searchParams.get('workspaceId') || undefined), file: store.file })
          }
          if (path === '/settings' && method === 'GET') return writeJson(res, { ok: true, value: store.getSettings() })
          if (path === '/settings' && method === 'POST') return writeJson(res, { ok: true, value: store.setSettings(await readBody(req)) })
          if (path === '/agent' && method === 'POST') return writeJson(res, { ok: true, value: store.upsertAgent(await readBody(req)) })
          if (path === '/agent' && method === 'DELETE') {
            const id = url.searchParams.get('id')
            return writeJson(res, { ok: true, value: store.removeAgent(id) })
          }
          if (path === '/removed' && method === 'GET') {
            return writeJson(res, { ok: true, value: store.removedAgents(url.searchParams.get('workspaceId') || undefined) })
          }
          if (path === '/restore' && method === 'POST') {
            const body = await readBody(req)
            return writeJson(res, { ok: true, value: store.restoreAgent(body.id) })
          }
          if (path === '/move' && method === 'POST') return writeJson(res, { ok: true, value: store.moveAgent(await readBody(req)) })
          // 从会话创建 Agent：动态字段由 LLM 生成，静态字段（模型/提示词/权限）直接取当前会话。
          if (path === '/agent-from-session' && method === 'POST') {
            const body = await readBody(req)
            const sessionId = String(body.sessionId || '')
            if (!sessionId) return writeJson(res, { ok: false, error: { message: '缺少 sessionId' } }, 400)
            // 已绑定到某 Agent 的会话不重复创建。
            const bound = store.findBySession(sessionId)
            if (bound) return writeJson(res, { ok: false, error: { message: `该会话已绑定到 Agent「${bound.name}」` } }, 409)
            try {
              // 静态信息：默认提示词取全局设置，权限/模型取当前会话投影与请求头。
              const settings = store.getSettings()?.settings || {}
              const savePrompt = body.savePrompt || settings.savePromptTemplate || '请总结当前进度与待办，写入你的记忆，方便在新会话中恢复。完成后回复“已保存”。'
              const restorePrompt = body.restorePrompt || settings.restorePromptTemplate || '请从记忆中恢复之前的进度与待办，继续工作。'
              const info = await sessionInfo(ctx, sessionId)
              const chosenModel = body.model // {provider, model, reasoningEffort?} 或 null(=当前会话模型)
              const model = chosenModel?.provider && chosenModel?.model
                ? { provider: chosenModel.provider, model: chosenModel.model, reasoningEffort: chosenModel.reasoningEffort }
                : sessionModelOf(ctx, sessionId)
              const genModel = body.generateModel?.provider && body.generateModel?.model
                ? body.generateModel
                : (model || undefined)
              if (!genModel?.provider || !genModel?.model) throw new Error('没有可用于生成的模型，请在会话里先发一条消息或指定模型')
              const profile = await generateAgentProfile(ctx, {
                sessionId,
                provider: genModel.provider, model: genModel.model, reasoningEffort: genModel.reasoningEffort,
              })
              // 只返回草稿供用户确认；真正的创建在客户端点「创建 Agent」时走 /agent。
              // 工作区必须按会话反查，否则画布按 workspaceId 过滤时看不到这张卡。
              const workspaceId = body.workspaceId || workspaceOfSession(ctx, sessionId)
              const draft = {
                ...profile,
                sessionId,
                workspaceId,
                savePrompt, restorePrompt,
                defaultPermission: info?.permission || '',
                model: model ? `${model.provider}/${model.model}` : '',
                permissions: { denyTools: [], writeFiles: [], readFiles: [], canCreateAgent: false },
                x: 80 + (store.snapshot().agents.length % 5) * 260,
                y: 80 + Math.floor((store.snapshot().agents.length % 15) / 5) * 220,
              }
              return writeJson(res, { ok: true, value: draft })
            } catch (error) { return writeJson(res, { ok: false, error: { message: error?.message || String(error) } }, 500) }
          }
          if (path === '/task' && method === 'POST') {
            const body = await readBody(req)
            const target = store.findAgent(body.to)
            if (!target?.sessionId) return writeJson(res, { ok: false, error: { message: '目标 Agent 未绑定会话' } }, 400)
            const task = store.addTask(body)
            try { await sessionPrompt(ctx, target, `【团队任务·来自 ${body.from ?? '面板'}】\n${body.text}\n\n完成后简述结果。`, body.mode) }
            catch (error) { task.status = 'failed'; store.save() }
            return writeJson(res, { ok: true, value: task })
          }
          if (path === '/message' && method === 'POST') {
            const body = await readBody(req)
            const target = store.findAgent(body.to)
            if (!target?.sessionId) return writeJson(res, { ok: false, error: { message: '目标 Agent 未绑定会话' } }, 400)
            const message = store.addMessage(body)
            try { await sessionPrompt(ctx, target, `【团队消息·来自 ${body.from ?? '面板'}】\n${body.text}`, body.mode) }
            catch (error) { message.status = 'failed'; store.save() }
            return writeJson(res, { ok: true, value: message })
          }
          if (path === '/status' && method === 'GET') {
            const agent = store.findAgent(url.searchParams.get('id'))
            if (!agent?.sessionId) return writeJson(res, { ok: true, value: null })
            return writeJson(res, { ok: true, value: await sessionState(ctx, agent.sessionId) })
          }
          if (path === '/context' && method === 'GET') {
            const agent = store.findAgent(url.searchParams.get('id'))
            if (!agent?.sessionId) return writeJson(res, { ok: true, value: null })
            return writeJson(res, { ok: true, value: await sessionContextPressure(ctx, agent.sessionId) })
          }
          if (path === '/reply' && method === 'GET') {
            const agent = store.findAgent(url.searchParams.get('id'))
            if (!agent?.sessionId) return writeJson(res, { ok: true, value: '' })
            return writeJson(res, { ok: true, value: await sessionReply(ctx, agent.sessionId) })
          }
          /* ---------- 实例信息：会话统计 / token / 上下文 / 模型 / 权限 ---------- */
          if (path === '/instance-info' && method === 'GET') {
            const agent = store.findAgent(url.searchParams.get('id'))
            if (!agent?.sessionId) return writeJson(res, { ok: true, value: null })
            return writeJson(res, { ok: true, value: await sessionInfo(ctx, agent.sessionId) })
          }
          // 可选模型目录（Host 生成，供面板模型切换）。
          if (path === '/model-catalog' && method === 'GET') {
            const controller = ctx.get('sessionController')
            if (!controller || typeof controller.modelCatalog !== 'function') return writeJson(res, { ok: true, value: null })
            try {
              const r = await controller.modelCatalog()
              return writeJson(res, { ok: true, value: (r && r.ok === false) ? null : (r?.value ?? r ?? null) })
            } catch (error) { return writeJson(res, { ok: false, error: { message: error?.message } }, 500) }
          }
          // 切换会话模型（Host 原生 selectModel，与会话界面同一路径）。
          if (path === '/model-select' && method === 'POST') {
            const body = await readBody(req)
            const agent = store.findAgent(body.id)
            if (!agent?.sessionId) return writeJson(res, { ok: false, error: { message: '目标 Agent 未绑定会话' } }, 400)
            const controller = ctx.get('sessionController')
            if (!controller || typeof controller.selectModel !== 'function') return writeJson(res, { ok: false, error: { message: 'selectModel 不可用' } }, 500)
            try {
              const r = await controller.selectModel({
                sessionId: agent.sessionId, provider: String(body.provider || ''), model: String(body.model || ''),
                ...(body.reasoningEffort ? { reasoningEffort: String(body.reasoningEffort) } : {}),
              })
              if (r && r.ok === false) return writeJson(res, { ok: false, error: { message: r.error?.message || '切换模型失败' } }, 500)
              return writeJson(res, { ok: true, value: r?.value ?? r ?? null })
            } catch (error) { return writeJson(res, { ok: false, error: { message: error?.message || String(error) } }, 500) }
          }
          // 权限预设目录（Host permissionPresets.catalog）。
          if (path === '/permission-catalog' && method === 'GET') {
            const perms = ctx.get('permissionPresets')
            if (!perms || typeof perms.catalog !== 'function') return writeJson(res, { ok: true, value: null })
            return writeJson(res, { ok: true, value: perms.catalog() })
          }
          // 切换会话权限（Host permissionPresets.set，真实生效）。
          if (path === '/permission-set' && method === 'POST') {
            const body = await readBody(req)
            const agent = store.findAgent(body.id)
            if (!agent?.sessionId) return writeJson(res, { ok: false, error: { message: '目标 Agent 未绑定会话' } }, 400)
            const perms = ctx.get('permissionPresets')
            const sessions = ctx.get('sessions')
            const agents = ctx.get('agents')
            // permissionPresets.set(session, name) 需要活的 Session：先按 sessionId 取，退而用 Agent.session。
            const live = sessions?.get?.(agent.sessionId) || agents?.get?.(agent.sessionId)?.session
            if (!perms || typeof perms.set !== 'function' || !live) {
              return writeJson(res, { ok: false, error: { message: '权限切换所需服务不可用或会话未激活' } }, 500)
            }
            try {
              perms.set(live, String(body.preset || ''))
              return writeJson(res, { ok: true, value: true })
            } catch (error) { return writeJson(res, { ok: false, error: { message: error?.message || String(error) } }, 500) }
          }
          // 刷新实例：开始/取消暂存发往指定会话的消息，完成后按规则重放到新会话。
          if (path === '/refresh-hold' && method === 'POST') {
            const body = await readBody(req)
            holdPromptsFor(body.sessionId)
            return writeJson(res, { ok: true, value: true })
          }
          if (path === '/refresh-replay' && method === 'POST') {
            const body = await readBody(req)
            const counts = await replayHeldPrompts(ctx, body.oldSessionId, body.newSessionId)
            return writeJson(res, { ok: true, value: counts })
          }
          if (path === '/refresh-hold/cancel' && method === 'POST') {
            const body = await readBody(req)
            cancelHold(body.sessionId)
            return writeJson(res, { ok: true, value: true })
          }
          if (path === '/panels' && method === 'GET') {
            return writeJson(res, { ok: true, value: store.listPanels(url.searchParams.get('workspaceId') || undefined) })
          }
          if (path === '/panel' && method === 'POST') {
            return writeJson(res, { ok: true, value: store.submitPanel(await readBody(req)) })
          }
          if (path === '/panel' && method === 'DELETE') {
            return writeJson(res, { ok: true, value: store.removePanel(url.searchParams.get('id')) })
          }
          // 回答卡片上的 question：唤醒阻塞中的工具 / 非阻塞则插话回 Agent，然后移除卡片。
          if (path === '/panel/answer' && method === 'POST') {
            const body = await readBody(req)
            const panel = store.findPanel(body.id)
            if (!panel) return writeJson(res, { ok: false, error: { message: '记录不存在或已被移除' } }, 404)
            const answers = Array.isArray(body.answers) ? body.answers.slice(0, 20) : []
            // 唤醒阻塞等待（若有）；未阻塞则把回答插话回目标 Agent。
            const waiting = store.pendingAsks.get(body.id)
            if (waiting) {
              clearTimeout(waiting.timer)
              store.pendingAsks.delete(body.id)
              waiting.resolve({ answers })
            } else if (panel.blocking !== true && panel.agentId) {
              const agent = store.findAgent(panel.agentId)
              const text = formatAnswers(panel, answers)
              if (agent) await sessionPrompt(ctx, agent, text, 'steer')
            }
            store.removePanel(body.id)
            return writeJson(res, { ok: true, value: true })
          }
          // 放弃 question（跳过/取消）：同样唤醒阻塞工具（空回答）并移除卡片。
          if (path === '/panel/dismiss' && method === 'POST') {
            const body = await readBody(req)
            const waiting = store.pendingAsks.get(body.id)
            if (waiting) {
              clearTimeout(waiting.timer)
              store.pendingAsks.delete(body.id)
              waiting.resolve({ answers: [], dismissed: true })
            }
            store.removePanel(body.id)
            return writeJson(res, { ok: true, value: true })
          }
          // 审批裁决（插件工具审批卡）：把「允许/拒绝」结果作为一条新消息发给目标 Agent，
          // 让它在新一轮里据此继续；再移除审批卡。系统审批不走这里（它们由原生 UI 处理）。
          if (path === '/panel/judge' && method === 'POST') {
            const body = await readBody(req)
            const panel = store.findPanel(body.id)
            if (!panel) return writeJson(res, { ok: false, error: { message: '审批卡不存在或已被移除' } }, 404)
            const agent = panel.agentId && store.findAgent(panel.agentId)
            const outcome = body.outcome === 'allowed-once' ? '允许' : (body.outcome === 'rejected' ? '拒绝' : String(body.outcome || '拒绝'))
            const q = (panel.questions || [])[0] || {}
            // reason 必须是字符串；对象/数组等（如误传的 draft 对象）一律忽略，避免 "补充说明：[object Object]"。
            const reason = typeof body.reason === 'string' ? body.reason.slice(0, 2000) : ''
            if (agent?.sessionId) {
              const text = `【审批结果】${q.question || panel.title || '审批请求'}：${outcome}${reason ? `\n补充说明：${reason}` : ''}`
              // 上一轮已被 concludeTurn 结束，这里用 queue=followup 开新一轮让 Agent 继续，而非 steer 当前轮。
              try { await sessionPrompt(ctx, agent, text, 'queue') } catch (error) { warn('审批结果消息发送失败:', error?.message) }
            }
            store.removePanel(body.id)
            return writeJson(res, { ok: true, value: true })
          }
          return writeJson(res, { ok: false, error: { message: '未知接口' } }, 404)
        } catch (error) {
          writeJson(res, { ok: false, error: { message: error?.message || String(error) } }, 500)
        }
      },
    }))
    log('面板 API 已注册 /team-hub/api')
  })
}

/* ----------------------------------------------------------------- 工具 */

const textOut = (value) => [{ type: 'text', text: value }]
const jsonOut = { schema: { type: 'string' }, render: (_args, value) => textOut(value) }
const agentLine = (a) => `${a.name}${a.sessionId ? ` (${a.sessionId})` : ''}${a.status ? ` [${a.status}]` : ''}`
/** 把卡片回答格式化为回给 Agent 的文本（阻塞工具返回值 / 非阻塞插话共用）。 */
function formatAnswers(panel, answers) {
  const lines = [`【问题回答·${panel.title || '团队提问'}】`]
  const byId = Object.fromEntries((panel.questions || []).map((q) => [q.id, q]))
  for (const a of answers) {
    const q = byId[a.id]
    const picked = Array.isArray(a.selected) ? a.selected.join('、') : ''
    const custom = a.custom ? String(a.custom) : ''
    lines.push(`· ${q?.question || a.id}：${[picked, custom].filter(Boolean).join('；') || '（跳过）'}`)
  }
  return lines.join('\n')
}

function registerTools(ctx, store) {
  /** 只从调用会话解析身份；未绑定 Agent 的会话不是团队成员，返回 undefined。 */
  const boundCaller = (exec) => {
    const sessionId = exec?.agent?.session?.id
    return sessionId ? store.findBySession(sessionId) : undefined
  }
  /** 按 id 或名称解析 Agent（名称支持精确与包含匹配，方便 Agent 之间用名字互找）。 */
  const resolveAgent = (ref) => {
    if (!ref) return undefined
    const key = String(ref).trim()
    const agents = store.snapshot().agents
    return agents.find((a) => a.id === key)
      || agents.find((a) => a.name === key)
      || agents.find((a) => a.name.includes(key))
  }

  /**
   * 提交交互卡片（question / approval）并应用阻塞语义，供 submit_panel / ask / approval 三个工具共用。
   * blocking 的语义：
   *  - approval：阻塞=提交后立即 concludeTurn 结束本轮，用户裁决后由 /panel/judge 发新消息续跑；非阻塞=维持普通反馈。
   *  - question：阻塞=等待用户回答并把答案作为工具返回值（随后 concludeTurn）；非阻塞=立即返回，回答后插话回 Agent。
   */
  const submitInteractive = async (resolved, exec, args, forcedType) => {
    if (args.id) {
      const existing = store.findPanel(args.id)
      if (!existing) return `未找到看板记录 ${args.id}（无法更新）。`
      if (existing.agentId !== resolved.id) return `无权更新该看板记录：它属于其它 Agent。`
    }
    const template = ['none', 'status', 'metrics', 'progress', 'custom'].includes(args.template) ? args.template : 'none'
    // forcedType：ask/approval 专用工具强制卡片类型；submit_panel 走原推断逻辑。
    const contentType = forcedType
      || (args.contentType === 'approval' ? 'approval' : (args.questions?.length ? 'question' : args.contentType))
    const panel = store.submitPanel({
      id: args.id,
      agentId: resolved.id,
      agentName: resolved.name,
      title: args.title || resolved.name,
      template,
      contentType,
      content: args.content,
      renderCode: args.renderCode,
      layout: args.layout,
      location: contentType === 'question' || contentType === 'approval' ? 'agentCard' : args.location,
      questions: args.questions,
      blocking: args.blocking,
      timeoutMs: args.timeoutMs ?? 300000,
    })
    const where = panel.location === 'agentCard' ? 'Agent 卡片即时信息区' : '团队看板'
    if (panel.contentType === 'approval' && panel.blocking) {
      try { exec?.concludeTurn?.() } catch {}
      return `审批请求已提交到 ${where}（id=${panel.id}），本轮已结束。请在卡片上选择「允许」或「拒绝」，结果将作为新消息继续任务。`
    }
    if (panel.contentType === 'question' && panel.blocking) {
      const answer = await new Promise((resolve) => {
        let done = false
        const finish = (value) => {
          if (done) return
          done = true
          exec?.signal?.removeEventListener?.('abort', onAbort)
          resolve(value)
        }
        const onAbort = () => {
          store.pendingAsks.delete(panel.id)
          store.removePanel(panel.id)
          finish({ cancelled: true })
        }
        const timer = setTimeout(() => {
          store.pendingAsks.delete(panel.id)
          store.removePanel(panel.id)
          finish({ answers: [], timedOut: true })
        }, panel.timeoutMs || 300000)
        timer.unref?.()
        store.pendingAsks.set(panel.id, { resolve: finish, timer })
        exec?.signal?.addEventListener?.('abort', onAbort, { once: true })
        if (exec?.signal?.aborted) onAbort()
      })
      try { exec?.concludeTurn?.() } catch {}
      if (answer.cancelled) return '问题等待被取消。'
      if (answer.timedOut) return `问题已超时（${panel.timeoutMs}ms），用户未回答。问题卡片已移除。`
      if (answer.dismissed) return '用户跳过了该问题，问题卡片已移除。'
      return formatAnswers(panel, answer.answers)
    }
    return `内容已${args.id ? '更新' : '提交'}：${panel.title} (id=${panel.id}, 类型=${panel.contentType}, template=${panel.template})，位置=${where}。${panel.contentType === 'question' ? '用户回答后将插话反馈给本 Agent。' : ''}`
  }

  const tools = [
    defineTool({
      name: 'team_hub_list_agents',
      description: '列出团队画布上的 Agent 及其会话、状态与职责，便于决定把任务派给谁。',
      parameters: {},
      output: jsonOut,
      async execute() {
        const agents = store.snapshot().agents
        return agents.length ? agents.map(agentLine).join('\n') : '团队看板目前没有 Agent。'
      },
    }),
    defineTool({
      name: 'team_hub_find_agent',
      description: '按名称或 id 查找某个 Agent，返回它的 id、会话、状态与职责边界。Agent 之间可用名字互相查找。',
      parameters: { name: { type: 'string', required: true, description: 'Agent 名称或 id，支持部分匹配' } },
      output: jsonOut,
      async execute(args) {
        const found = resolveAgent(args.name)
        if (!found) return `未找到名为「${args.name}」的 Agent。可用 team_hub_list_agents 查看全部。`
        return agentLine(found) + (found.duties ? `\n职责：${found.duties}` : '')
      },
    }),
    defineTool({
      name: 'team_hub_send',
      description: '给另一个 Agent 发送消息或派发任务（两者同一入口）：必须显式选择「插话」或「排队」发送，并在画布上显示两卡片之间的传递动画。发送方为本会话绑定的 Agent，目标用名称或 id 指定。',
      parameters: {
        name: { type: 'string', description: '目标 Agent 的名称或 id（名称支持部分匹配）' },
        agentId: { type: 'string', description: '目标 Agent 的 id（与 name 二选一；都填优先 name）' },
        text: { type: 'string', required: true, description: '消息或任务正文' },
        mode: {
          type: 'string',
          required: true,
          enum: ['queue', 'steer'],
          description: '发送方式，必选：queue=排队（等对方当前这轮跑完再处理，不打断）；steer=插话（立即打断并插入对方当前轮的下一步，适合紧急消息）。',
        },
      },
      output: jsonOut,
      async execute(args, exec) {
        // 发送方身份只从调用会话解析：不是团队成员就没有身份，禁止冒充。
        const caller = boundCaller(exec)
        if (!caller) return '当前会话未绑定团队 Agent，不是团队成员，不能发送消息。'
        const target = resolveAgent(args.name || args.agentId)
        if (!target) return `未找到 Agent: ${args.name || args.agentId}`
        if (!target.sessionId) return `Agent ${target.name} 还未实例化，无法接收消息`
        const mode = args.mode === 'steer' ? 'steer' : 'queue'
        const record = store.addMessage({ from: caller.id, to: target.id, text: args.text, kind: 'message', mode })
        try {
          await sessionPrompt(ctx, target, `【团队消息·来自 ${caller.name}】\n${args.text}`, mode)
          return `已以「${mode === 'steer' ? '插话' : '排队'}」方式发送消息给 ${target.name}，记录 ${record.id}。`
        } catch (error) { record.status = 'failed'; store.save(); return `发送失败: ${error?.message}` }
      },
    }),
    defineTool({
      name: 'team_hub_status',
      description: '查询某个 Agent 会话的运行状态（是否运行中、队列等）。',
      parameters: { name: { type: 'string', description: 'Agent 名称或 id' }, agentId: { type: 'string', description: 'Agent id（与 name 二选一）' } },
      output: jsonOut,
      async execute(args) {
        const agent = resolveAgent(args.name || args.agentId)
        if (!agent?.sessionId) return '未找到该 Agent 或其未绑定会话'
        const state = await sessionState(ctx, agent.sessionId)
        return state ? JSON.stringify(state) : '状态暂不可用'
      },
    }),
    defineTool({
      name: 'team_hub_reply',
      description: '读取某个 Agent 会话最近一条最终回复；会等待约 8 秒。',
      parameters: { name: { type: 'string', description: 'Agent 名称或 id' }, agentId: { type: 'string', description: 'Agent id（与 name 二选一）' }, maxMessages: { type: 'number', description: '最多读取几条记录，默认 12' } },
      output: jsonOut,
      async execute(args) {
        const agent = resolveAgent(args.name || args.agentId)
        if (!agent?.sessionId) return '未找到该 Agent 或其未绑定会话'
        return await sessionReply(ctx, agent.sessionId, args.maxMessages) || '暂无回复'
      },
    }),
    defineTool({
      name: 'team_hub_create_agent',
      description: '在团队画布上新建一张 Agent 卡片，可指定图标、名称、身份与职责边界。',
      parameters: {
        name: { type: 'string', required: true, description: 'Agent 名称' },
        icon: { type: 'string', description: '一个 emoji 图标，默认 🤖' },
        identity: { type: 'string', description: '身份设定' },
        duties: { type: 'string', description: '职责边界' },
        sessionId: { type: 'string', description: '要绑定的会话 id（可选）' },
      },
      output: jsonOut,
      async execute(args, exec) {
        // 身份只从调用会话解析；未绑定 Agent 不是团队成员，不能创建 Agent。
        const caller = boundCaller(exec)
        if (!caller) return '当前会话未绑定团队 Agent，不是团队成员，不能创建 Agent。'
        if (caller.permissions?.canCreateAgent !== true) {
          return `权限不足：Agent「${caller.name}」未被授权创建 Agent。请在卡片「编辑 → 高级设定」里勾选「允许该 Agent 创建其他 Agent」。`
        }
        const agent = store.upsertAgent({ ...args, workspaceId: args.workspaceId ?? caller.workspaceId ?? null })
        return `已创建 Agent ${agent.name}，id=${agent.id}。可再绑定会话或在面板里操作。`
      },
    }),
    defineTool({
      name: 'team_hub_submit_panel',
      description: '以本会话绑定的 Agent 身份提交或更新内容：默认提交到团队看板（长期留存），也可提交到本 Agent 卡片右侧即时信息区。contentType=question 可提交「问题+选项/输入框」让用户回答：blocking=true 时本工具会等待用户回答并把结果作为返回值（同步得到答案）；blocking=false（默认）时立即返回，用户回答后以插话形式反馈给本 Agent。contentType=approval 可提交审批卡（配合 questions）：blocking=true 时提交后立即结束本轮，卡片存在期间禁用该 Agent 的发消息/刷新，用户在卡片点允许/拒绝后以带审批结果的新消息继续任务；blocking=false 为非阻塞审批。带 id 时更新自己已提交的那条记录。',
      parameters: {
        location: {
          type: 'string', enum: ['board', 'agentCard'],
          description: "提交位置，默认 'board'（团队看板）。'agentCard' = 本 Agent 卡片右侧外部区域；question 类型的问题卡片应放这里。文本/MD 的新提交会覆盖本 Agent 上一条文本/MD。",
        },
        id: { type: 'string', description: '要更新的看板记录 id（可选）。提供时更新该记录，仅允许更新属于自己的记录；省略则新建。' },
        title: { type: 'string', description: '标签页标题（可选，缺省用 Agent 名称）' },
        template: {
          type: 'string',
          enum: ['none', 'status', 'metrics', 'progress', 'custom'],
          description: '模板名，默认 none；custom 允许 Agent 自己写渲染代码。',
        },
        contentType: {
          type: 'string',
          enum: ['plaintext', 'markdown', 'html', 'csv', 'list', 'json', 'question', 'approval'],
          description: "内容类型，默认 plaintext。plaintext/markdown/html/csv/list/json 为展示型；question=问题卡片（配合 questions 参数），approval=审批卡片（配合 questions），都在 Agent 卡片右侧单独标签展示，处理/回答后自动移除。",
        },
        content: { type: 'string', description: '提交的数据/正文（question 类型可省略，用 questions 代替）' },
        questions: {
          type: 'array',
          items: {
            type: 'object', additionalProperties: false,
            properties: {
              id: { type: 'string', description: '问题 id（同一批内唯一，回答会回传它）' },
              question: { type: 'string', required: true, description: '问题正文' },
              detail: { type: 'string', description: '补充说明（可选）' },
              header: { type: 'string', description: '短标题/分组（可选）' },
              options: {
                type: 'array',
                items: {
                  type: 'object', additionalProperties: false,
                  properties: {
                    label: { type: 'string', required: true, description: '选项文字' },
                    description: { type: 'string', description: '选项说明（可选）' },
                  },
                },
                description: '选项列表；不填则只有输入框',
              },
              multiSelect: { type: 'boolean', description: '是否多选，默认 false' },
              input: { type: 'boolean', description: '是否允许自由文本输入（输入框），默认 false' },
            },
          },
          description: 'contentType=question 时的问题列表（1~20 个）。',
        },
        blocking: { type: 'boolean', description: 'question：true=等待用户回答并把答案作为本工具返回值，false=默认立即返回、回答后插话反馈。approval：true=提交后立即结束本轮、卡片存在期间禁用发消息/刷新、用户裁决后以带结果的新消息继续；false=非阻塞审批。' },
        timeoutMs: { type: 'number', description: 'blocking=true 时的最长等待毫秒数（默认 300000=5 分钟，上限 3600000）。超时后自动移除卡片并返回超时提示。' },
        renderCode: { type: 'string', description: 'Agent 自写的渲染代码（HTML/CSS/JS），当 template=custom 时使用；只做纯展示，前端会用 sandbox iframe 或安全渲染，不执行脚本。' },
        layout: {
          type: 'object', additionalProperties: false,
          properties: {
            x: { type: 'number', description: '横坐标' },
            y: { type: 'number', description: '纵坐标' },
            width: { type: 'number', description: '宽度' },
            height: { type: 'number', description: '高度' },
          },
          description: '可选，看板尺寸与位置 {x,y,width,height}。',
        },
      },
      output: jsonOut,
      async execute(args, exec) {
        // 身份只从调用会话解析；未绑定 Agent 不是团队成员，不能冒充他人提交。
        const resolved = boundCaller(exec)
        if (!resolved) return '当前会话未绑定团队 Agent，不是团队成员，不能提交看板内容。'
        return submitInteractive(resolved, exec, args)
      },
    }),
    defineTool({
      name: 'team_hub_ask',
      description: '向用户提问：在本 Agent 卡片的临时消息区创建「❔」问题卡。blocking=true 时结束本轮并等待用户回答，答案作为本工具返回值（新一轮续跑）；blocking=false 时立即返回，用户回答后以插话反馈。',
      parameters: {
        questions: {
          type: 'array', required: true,
          items: {
            type: 'object', additionalProperties: false,
            properties: {
              id: { type: 'string', description: '问题 id（同一批内唯一）' },
              question: { type: 'string', required: true, description: '问题正文' },
              detail: { type: 'string', description: '补充说明（可选）' },
              header: { type: 'string', description: '短标题/分组（可选）' },
              options: {
                type: 'array',
                items: {
                  type: 'object', additionalProperties: false,
                  properties: {
                    label: { type: 'string', required: true, description: '选项文字' },
                    description: { type: 'string', description: '选项说明（可选）' },
                  },
                },
                description: '选项列表；不填则只有输入框',
              },
              multiSelect: { type: 'boolean', description: '是否多选，默认 false' },
              input: { type: 'boolean', description: '是否允许自由文本输入（输入框），默认 false' },
            },
          },
          description: '问题列表（1~20 个）。',
        },
        title: { type: 'string', description: '卡片标题（可选，缺省用 Agent 名称）' },
        blocking: { type: 'boolean', description: '是否阻塞：true=结束本轮并等待用户回答后把答案作为返回值；false（默认）=立即返回，回答后插话反馈。' },
        timeoutMs: { type: 'number', description: 'blocking=true 时的最长等待毫秒数（默认 300000，上限 3600000）。' },
      },
      output: jsonOut,
      async execute(args, exec) {
        const resolved = boundCaller(exec)
        if (!resolved) return '当前会话未绑定团队 Agent，不是团队成员，不能提问。'
        return submitInteractive(resolved, exec, { ...args, contentType: 'question' }, 'question')
      },
    }),
    defineTool({
      name: 'team_hub_approval',
      description: '向用户提交审批卡：在本 Agent 卡片的临时消息区创建「🔒」审批卡，用户点允许/拒绝并填补充说明。blocking=true 时提交后立即结束本轮（卡片存在期间禁用发消息/刷新），裁决后以新消息续跑；blocking=false 时保持当前行为不阻塞。',
      parameters: {
        question: { type: 'string', required: true, description: '审批事项正文（显示在卡片上）' },
        detail: { type: 'string', description: '补充说明（可选）' },
        title: { type: 'string', description: '卡片标题（可选，缺省用 Agent 名称）' },
        blocking: { type: 'boolean', description: '是否阻塞：true=提交后立即结束本轮，用户裁决后以新消息续跑；false（默认）=不阻塞，保持当前行为。' },
      },
      output: jsonOut,
      async execute(args, exec) {
        const resolved = boundCaller(exec)
        if (!resolved) return '当前会话未绑定团队 Agent，不是团队成员，不能提交审批。'
        const questions = [{ id: 'approval', question: args.question, ...(args.detail ? { detail: args.detail } : {}) }]
        return submitInteractive(resolved, exec, { ...args, questions }, 'approval')
      },
    }),
  ]

  const logged = tools

  ctx.inject(['tools'], (svcCtx) => {
    const toolsService = svcCtx.get('tools')
    if (!toolsService?.register) return
    svcCtx.effect(() => {
      // when：步骤准备时对非团队成员完全隐藏工具（从声明与派发中都排除），
      // 而不是等执行时才拒绝——未绑定 Agent 的会话根本看不到 team_hub_* 工具。
      const when = (activationCtx) => {
        const sessionId = activationCtx?.agent?.session?.id
        return !!(sessionId && store.findBySession(sessionId))
      }
      const disposers = logged.map((tool) => toolsService.register(tool, { when }))
      return () => disposers.forEach((d) => d?.())
    })
  })
}

/* ------------------------------------------------------------- 权限与入口 */

function registerPolicies(ctx, store) {
  // 硬约束：按当前会话对应的 Agent 配置，拦截被禁用的工具。
  ctx.inject(['tools'], (svcCtx) => {
    const tools = svcCtx.get('tools')
    if (!tools?.guard) return
    svcCtx.effect(() => tools.guard((execution) => {
      try {
        const name = execution?.name ?? execution?.tool?.name ?? execution?.call?.name
        const sessionId = execution?.agent?.session?.id
        const agent = sessionId && store.findBySession(sessionId)
        // 团队中枢工具只对画布上已绑定的 Agent 开放：
        // 未绑定 Agent 的会话不是团队成员，一律拒绝——既不能冒充身份，也不能跨团队调用。
        if (typeof name === 'string' && name.startsWith('team_hub_') && !agent) {
          return { reason: '当前会话未绑定团队 Agent，不是团队成员，不能使用团队中枢工具' }
        }
        if (agent?.permissions?.denyTools?.includes(name)) {
          return { reason: `团队权限策略禁止 Agent「${agent.name}」使用工具 ${name}` }
        }
        // 创建 Agent 单独授权：未勾选 canCreateAgent 的会话一律拦截。
        if (name === 'team_hub_create_agent' && agent && agent.permissions?.canCreateAgent !== true) {
          return { reason: `Agent「${agent.name}」未被授权创建 Agent，请在编辑→高级设定里勾选 canCreateAgent` }
        }
        return undefined
      } catch { return undefined }
    }))
  })

  // 软约束：在 agent/created 里给对应会话的 Agent 注入身份与职责边界。
  // agent.ctx 上的 effect 随 agent 卸载回收；同时在插件 effect 里保留 disposer。
  ctx.effect(() => {
    const disposers = new Map()
    const off = ctx.on('agent/created', (agent) => {
      try {
        const sessionId = agent?.session?.id
        const config = sessionId && store.findBySession(sessionId)
        if (!config) return
        const text = boundariesOf(config)
        const message = createUserMessage({
          content: [{ type: 'text', text }],
          source: { kind: 'team-hub', form: 'boundary' },
        })
        const d = agent.ctx.effect(() => agent.inject(message))
        disposers.set(sessionId, d)
      } catch (error) { warn('注入边界失败:', error?.message) }
    })
    return () => { off?.(); for (const d of disposers.values()) try { d?.() } catch {} }
  })
}

/** 系统审批监视器：把本团队 Agent 的审批审计事件镜像成卡片即时信息标签，决定后自动移除。 */
function registerApprovalWatcher(ctx, store) {
  ctx.on('session/event', (session, event) => {
    try {
      const sessionId = session?.id
      const agent = sessionId && store.findBySession(sessionId)
      if (!agent) return
      // 跟踪该 Agent 最新回复：assistant/message 事件落盘时缓存文本+时间，供卡片中部覆盖式展示。
      if (event.type === 'assistant/message') {
        const content = event.data?.message?.content
        const text = Array.isArray(content)
          ? content.filter((b) => b && typeof b.text === 'string').map((b) => b.text).join('').trim()
          : ''
        if (text) {
          agent.lastReply = text.slice(0, 8000)
          agent.lastReplyAt = Date.now()
          store.save()
        }
      }
      if (event.type === 'approval/asked') {
        const d = event.data || {}
        const panelId = 'approval-' + String(d.id || '')
        store.submitPanel({
          id: panelId,
          agentId: agent.id,
          agentName: agent.name,
          title: '审批请求',
          template: 'none',
          contentType: 'approval',
          content: d.reason || '',
          location: 'agentCard',
          source: 'approvalWatcher',
          questions: [{ id: 'approval', question: d.toolName ? `工具 ${d.toolName} 请求审批` : '审批请求', detail: d.reason || '' }],
        })
      } else if (event.type === 'approval/decided') {
        const d = event.data || {}
        if (d.id) store.removePanel('approval-' + String(d.id))
      }
    } catch (error) { warn('审批监视失败:', error?.message) }
  })
}

export function apply(ctx) {
  const store = createStore()
  part('服务', () => ctx.provide('teamHub', store))
  part('HTTP API', () => mountApi(ctx, store))
  part('工具', () => registerTools(ctx, store))
  part('权限', () => registerPolicies(ctx, store))
  part('审批监视', () => registerApprovalWatcher(ctx, store))
  // 迁移：旧版本从会话创建的 Agent 可能没有 workspaceId，画布按工作区过滤时就看不到。
  // 等 workspaceRegistry 就绪后按 sessionId 反查补上（冷启动 ctx.get 可能拿不到服务）。
  ctx.inject(['workspaceRegistry'], (svcCtx) => {
    try {
      const registry = svcCtx.get('workspaceRegistry')
      const list = registry?.list?.() || []
      for (const a of store.snapshot().agents) {
        if (a.workspaceId || !a.sessionId) continue
        const ws = list.find((w) => (w.sessionIds || []).includes(a.sessionId))
        if (ws) store.upsertAgent({ ...a, workspaceId: ws.id })
      }
    } catch (error) { warn('工作区迁移失败:', error?.message) }
  })
  log(`已加载；看板文件 ${store.file}`)
}
