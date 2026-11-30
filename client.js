/**
 * @restregular/dsh-team-hub — Client half: canvas-style team board.
 * 整文件包在 IIFE 里，避免与其它插件的顶层 const/let 共享全局词法作用域。
 */
(() => {
  const MODULE_ID = '@restregular/dsh-team-hub'
  const loader = window.__ModuleLoader__
  if (!loader || typeof loader.load !== 'function') return
  if (loader.factories?.has?.(MODULE_ID)) return

  loader.load({
    id: MODULE_ID,
    factory(require) {
      const React = require('react')
      let ReactDOM
      try { ReactDOM = require('react-dom') } catch (err) { console.warn('[team-hub] react-dom 不可用，弹窗将内联渲染:', err?.message) }
      const { useState, useEffect, useRef, useCallback, useMemo } = React
      const h = React.createElement
      const PANEL_ID = 'team-hub'
      const NS = 'teamHub'
      const API = '/team-hub/api'
      const TAB_KIND = 'team-hub-canvas'
      const TAB_ID = '@restregular/dsh-team-hub/canvas'
      // 生成 requestId：http 非安全上下文（如 127.0.0.1 之外的局域网/移动端）里
      // crypto.randomUUID 不存在，必须回退，否则实例化/刷新 Agent 会抛 "crypto.randomUUID is not a function"。
      const uuid = () => {
        try {
          if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID()
        } catch {}
        try {
          const b = new Uint8Array(16)
          if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(b)
          else for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256)
          b[6] = (b[6] & 0x0f) | 0x40
          b[8] = (b[8] & 0x3f) | 0x80
          const hex = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
          return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
        } catch {}
        return `${Date.now().toString(16)}-${Math.random().toString(16).slice(2)}`
      }
      let boundWorkspace = null
      let boundWorkspaceTitle = ''
      let sidebarRightSvc = null
      // 进入主面板时的默认视图：侧栏入口 → 缩略图画布列表；工作区右键菜单 → 直接进该画布。
      let entryView = 'list'

      /* ------------------------------------------------------------- 数据 */
      async function api(path, options = {}) {
        const opts = { ...options }
        if (opts.body && typeof opts.body !== 'string') {
          opts.body = JSON.stringify(opts.body)
          opts.headers = { 'content-type': 'application/json', ...(opts.headers || {}) }
        }
        const res = await fetch(API + path, opts)
        let data
        try { data = await res.json() } catch { throw new Error(`HTTP ${res.status}`) }
        if (!data?.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`)
        return data.value
      }

      // 即时信息区尺寸（按 agentId 存 localStorage）。
      const SPOT_SIZE_KEY = MODULE_ID + ':spot-size:'
      // 看板记录「已查看」标记：存在 localStorage，跨刷新保持。卡片右侧只列未查看的记录。
      const SEEN_KEY = MODULE_ID + ':seen-panels'
      function loadSeen() {
        try { return new Set(JSON.parse(localStorage.getItem(SEEN_KEY) || '[]')) } catch { return new Set() }
      }
      function saveSeen(set) {
        try { localStorage.setItem(SEEN_KEY, JSON.stringify([...set])) } catch {}
      }
      const seenPanels = loadSeen()
      // 实例化/刷新时发送的初始化提示词模板（可在设置页修改，存 board.settings.initPromptTemplate）。
      const DEFAULT_INIT_TEMPLATE = [
        '你现在是团队中的「{name}」。',
        '{identity}',
        '{duties}',
        '{permissions}',
        '{restore}',
        '请确认已了解上述设定，等待团队协作消息。',
      ].join('\n')
      let initTemplate = DEFAULT_INIT_TEMPLATE

      const STATUS_LABEL = {
        uninstantiated: '还未实例化', idle: '空闲', working: '工作中',
        done: '已完成', failed: '失败', archived: '已归档',
      }
      function statusOf(agent) { return agent?.sessionId ? (agent.status || 'idle') : 'uninstantiated' }
      /** 以会话的实时 running 状态为准：结束的会话不再停留在橙色 working。 */
      function effectiveStatus(agent, statusMap) {
        const base = statusOf(agent)
        if (!agent?.sessionId || !statusMap) return base
        const st = typeof statusMap.get === 'function' ? statusMap.get(agent.sessionId) : null
        if (!st) return base
        if (st.running === true) return 'working'
        if (base === 'working') return 'idle'
        return base
      }
      function initText(agent, restoreText) {
        const parts = []
        if (agent.identity) parts.push(`身份：${agent.identity}`)
        if (agent.duties) parts.push(`职责边界：${agent.duties}`)
        const perm = agent.permissions || {}
        if (perm.denyTools?.length) parts.push(`禁止使用的工具：${perm.denyTools.join('、')}（硬约束，由系统强制执行）。`)
        if (perm.writeFiles?.length) parts.push(`允许写入的文件范围：${perm.writeFiles.join('、')}。`)
        if (perm.readFiles?.length) parts.push(`可读文件范围：${perm.readFiles.join('、')}。`)
        parts.push(perm.canCreateAgent
          ? '你已获授权，可使用 team_hub_create_agent 在团队画布上创建新的 Agent 卡片。'
          : '你未被授权创建 Agent，请不要调用 team_hub_create_agent（硬约束，由系统强制执行）。')
        const tpl = initTemplate || DEFAULT_INIT_TEMPLATE
        return tpl
          .replace(/\{name\}/g, agent.name || 'Agent')
          .replace(/\{identity\}/g, agent.identity || '')
          .replace(/\{duties\}/g, agent.duties || '')
          .replace(/\{permissions\}/g, parts.filter(Boolean).join('\n'))
          .replace(/\{restore\}/g, restoreText?.trim() || '')
          .split(/\r?\n/).filter((line) => line.trim() !== '').join('\n')
      }

      /** 把 TeamHub 会话重命名为【TeamHub】${Agent名称}，便于在会话列表里识别归属。 */
      async function renameTeamSession(ctx, sessionId, agentName) {
        if (!sessionId || !agentName) return
        try {
          await ctx.sessions.using(sessionId, { source: 'teamHub' }, async (ref) => {
            await ref.ready
            const res = await ref.binding.session.rename(`【TeamHub】${agentName}`)
            if (res && res.ok === false) throw new Error(res.error?.message || '重命名失败')
          })
        } catch (err) { console.warn('[team-hub] rename session failed:', err?.message) }
      }

      /** 用宿主原生 /permission 命令设置会话权限（与输入框权限组件同一个写入路径）。 */
      async function applySessionPermission(ctx, sessionId, preset) {
        if (!preset || !sessionId) return
        const ref = ctx.sessions.retain(sessionId, { source: 'teamHub' })
        try {
          await ref.ready
          const live = ref.binding?.session
          if (!live || typeof live.command !== 'function') return
          const res = await live.command(`/permission ${preset}`)
          if (res && res.ok === false) throw new Error(res.error?.message || '设置权限失败')
          if (res && res.value && res.value.matched === false) throw new Error('宿主没有 /permission 命令')
        } finally { ref.release?.() }
      }

      /* -------------------------------------------------------- 事件解析 */
      function contentText(content) {
        if (!Array.isArray(content)) return ''
        return content.filter((b) => b && typeof b.text === 'string').map((b) => b.text).join('')
      }

      /**
       * 读取某个会话当前排队（未处理）的消息文本。
       * 宿主 session.state 返回 queue: [{ placement:'queued'|'steering'|'context', content:[...] }]，
       * 只取有文本的消息；'context' 是系统上下文注入，不是用户/团队消息，跳过。
       */
      async function pendingQueueTexts(ctx, sessionId) {
        try {
          const res = await ctx.remote.session.state({ sessionId })
          if (!res || res.ok === false) return []
          const value = res.value ?? res
          const queue = Array.isArray(value?.queue) ? value.queue : []
          const texts = []
          for (const item of queue) {
            if (!item || item.placement === 'context') continue
            const text = contentText(item.content)
            if (text.trim()) texts.push({ text, placement: item.placement })
          }
          return texts
        } catch (err) { console.warn('[team-hub] read queue failed:', err?.message); return [] }
      }
      function cleanUserText(text) {
        return String(text || '')
          .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
          .replace(/^\s*以下是(?:本项目|与)[\s\S]*?(?:记忆摘要|相关的记忆)/gm, '')
          .trim()
      }
      function escapeHtml(s) {
        return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
      }
      function parseEvent(ev) {
        if (!ev) return null
        const d = ev.data || {}
        const seq = typeof ev.seq === 'number' ? ev.seq : Date.now()
        switch (ev.type) {
          case 'assistant/message': {
            const text = contentText(d.message?.content)
            return text ? { kind: 'assistant', text, seq } : null
          }
          case 'user/message': {
            const text = cleanUserText(contentText(d.content))
            return text ? { kind: 'user', text, seq } : null
          }
          case 'tool/call': return { kind: 'tool', text: `调用工具 ${d.name || ''}`, seq }
          case 'tool/result': {
            const text = contentText(d.message?.content) || '工具结果'
            return { kind: d.error ? 'error' : 'tool', text, seq }
          }
          case 'turn/end': {
            const reason = d.reason && typeof d.reason === 'object' ? (d.reason.kind || d.reason.reason || 'complete') : d.reason
            return { kind: 'turn', text: `本轮结束${reason ? `（${reason}）` : ''}`, seq }
          }
          default: return null
        }
      }

      function useAgentFeed(ctx, sessionId) {
        const [feed, setFeed] = useState([])
        useEffect(() => {
          setFeed([])
          if (!sessionId || !ctx?.sessions?.retain) return
          let ref, off, disposed = false
          const read = () => {
            if (disposed || !ref) return
            const entries = ref.binding?.eventSource?.getSnapshot()?.entries || []
            const items = []
            for (const e of entries) {
              const parsed = parseEvent(e?.event)
              if (parsed) items.push(parsed)
            }
            setFeed(items.slice(-20))
          }
          try {
            ref = ctx.sessions.retain(sessionId, { source: 'teamHub' })
            Promise.resolve(ref?.ready).then(() => {
              if (disposed) { ref?.release?.(); return }
              read()
              off = ref.binding?.eventSource?.subscribe(read)
            }).catch((err) => console.warn('[team-hub] feed ready failed:', err?.message))
          } catch (err) { console.warn('[team-hub] retain failed:', err?.message) }
          return () => { disposed = true; off?.(); ref?.release?.() }
        }, [ctx, sessionId])
        return feed
      }

      // 权限预设目录与原生输入框用同一个来源（remote.permissionPresets.catalog），
      // 保证选择器里的选项/标签与宿主 /permission 完全一致。
      const PERMISSION_LABELS = {
        zh: { 'read-only': '仅可查看', 'workspace-write': '工作区内修改', 'danger-full-access': '完全权限', auto: '自动审查', custom: '自定义' },
        en: { 'read-only': 'Read Only', 'workspace-write': 'Workspace Write', 'danger-full-access': 'Full access', auto: 'Auto review', custom: 'Custom' },
      }
      function permissionLabel(option, lang) {
        return (PERMISSION_LABELS[lang] || {})[option.value] || option.name || option.value
      }
      function usePermissionCatalog(ctx) {
        const [catalog, setCatalog] = useState(null)
        useEffect(() => {
          let alive = true
          const load = async () => {
            try {
              const r = await ctx?.remote?.permissionPresets?.catalog?.()
              if (alive && r && r.ok !== false) setCatalog((r.value ?? r) || null)
            } catch (err) { console.warn('[team-hub] permission catalog failed:', err?.message) }
          }
          load()
          return () => { alive = false }
        }, [ctx])
        return catalog
      }

      /**
       * 审批/提问的 Remote 事件监听器。
       * - 审批：统一只读镜像，next() 交还原生审批 UI；卡片给出「跳到会话审批」，不提供接管按钮。
       * - ask 提问：mirror / takeover / mirrorTakeover 三策略，modeRef 让监听器读到最新设置。
       */
      // 审批接管 resolver 放在工厂闭包层：主面板与右侧栏画布会各挂载一个 TeamHubPage，
      // 接管 waterfall 的实例与显示卡片的实例可能不是同一个，必须共享这张表。
      const approvalResolvers = new Map()
      // 系统 ask（user-questions/request）待答状态也放工厂层：主面板与右侧栏各注册一个 $on，
      // waterfall 只有第一个监听器收到事件，待答必须共享，不能放单个组件 state。
      const askState = new Map() // sid -> { questions, resolve } 接管模式（可回答）
      const askMirrorMap = new Map() // sid -> { questions } 镜像模式（只读，原生 UI 回答）
      const askSubscribers = new Set()
      const emitAsk = () => { for (const fn of askSubscribers) fn() }
      function answerAsk(sid, answers) {
        const st = askState.get(sid)
        if (!st) return
        askState.delete(sid)
        emitAsk()
        st.resolve({ answers })
      }
      function useRemoteNotices(ctx, modeRef, askModeRef) {
        const [notices, setNotices] = useState({})
        const resolvers = { current: approvalResolvers }
        useEffect(() => {
          if (!ctx?.remote?.$on) return
          // 关键：转发到 client 后 request 里没有 agent 字段，session 身份在 $on 回调的 this（agent-scoped
          // context）上——宿主原生 question 插件就是用 ctx.sessions.scopeOf(this) 取 sessionId。
          // 旧代码用 request.agent.session.id 恒为 undefined，导致 307 行直接 next()、临时区不显示。
          const sidOf = (payload, owner) => {
            try {
              const s = ctx.sessions?.scopeOf?.(owner)
              if (s != null) return String(s)
            } catch {}
            return payload?.agent?.session?.id
          }
          const push = (kind, payload, sid) => {
            if (!sid) return
            const text = kind === 'approval'
              ? `审批请求：${payload.toolName || ''}${payload.reason ? ` — ${payload.reason}` : ''}`
              : `提问：${(payload.questions || []).map((q) => q.question || q.title || '').join(' / ')}`
            setNotices((m) => ({ ...m, [sid]: [...(m[sid] || []), { kind, text, ts: Date.now() }].slice(-8) }))
          }
          // 审批统一为只读镜像：卡片只显示「跳到会话审批」，交还原生审批 UI 处理。
          // 不再按 takeover/mirrorTakeover 注册 resolver——本插件的 $on 监听器排在原生审批 UI
          // 之后拿不到 waterfall 事件（见记忆 7189b80b），旧设置里残留的接管值若仍注册 resolver
          // 会造成永不 settle 的挂起请求。故这里无条件 next()，并给气泡留一条审计通知。
          const onApproval = function (request, next) {
            push('approval', request, sidOf(request, this))
            return next()
          }
          // 系统 ask：镜像/接管三策略，与审批一致；接管时返回 {answers} 而不是 next()。
          const onQuestion = function (request, next) {
            const sid = sidOf(request, this)
            const mode = askModeRef?.current || 'mirror'
            if (!sid) return next()
            const questions = (request.questions || []).map((q) => ({
              id: String(q.id || Math.random().toString(36).slice(2)),
              question: String(q.question || ''),
              detail: q.detail === undefined ? undefined : String(q.detail),
              header: q.header === undefined ? undefined : String(q.header),
              options: Array.isArray(q.options) ? q.options.map((o) => ({ label: String(o.label || ''), description: o.description === undefined ? undefined : String(o.description) })) : undefined,
              multiSelect: q.multiSelect === true,
              input: true, // 系统 ask 统一给输入框（原生也支持 custom）
            }))
            // 镜像模式：只读标签镜像到临时区 + 记录气泡，交还原生 UI 回答。
            push('question', request, sid)
            if (mode !== 'takeover' && mode !== 'mirrorTakeover') {
              askMirrorMap.set(sid, { questions })
              emitAsk()
              if (request.signal) {
                if (request.signal.aborted) { askMirrorMap.delete(sid); emitAsk() }
                else request.signal.addEventListener('abort', () => { askMirrorMap.delete(sid); emitAsk() }, { once: true })
              }
              return next()
            }
            return new Promise((resolve) => {
              let done = false
              const settle = (answers) => {
                if (done) return
                done = true
                askState.delete(sid)
                emitAsk()
                resolve({ answers })
              }
              askState.set(sid, { questions, resolve: settle })
              emitAsk()
              if (request.signal) {
                if (request.signal.aborted) settle([])
                else request.signal.addEventListener('abort', () => settle([]), { once: true })
              }
            })
          }
          try {
            const offA = ctx.remote.$on('approval/request', onApproval)
            const offQ = ctx.remote.$on('user-questions/request', onQuestion)
            return () => { offA?.(); offQ?.() }
          } catch (err) { console.warn('[team-hub] remote notices:', err?.message) }
        }, [ctx])
        const judgeApproval = useCallback((sid, outcome) => {
          const r = resolvers.current.get(sid)
          if (r) r(outcome)
        }, [])
        return { notices, judgeApproval }
      }
      /** 订阅工厂级系统 ask 状态：返回当前所有待答 ask，变化即重渲染。 */
      function useAskState() {
        const [, force] = useState(0)
        useEffect(() => {
          const fn = () => force((v) => v + 1)
          askSubscribers.add(fn)
          return () => askSubscribers.delete(fn)
        }, [])
        return [
          ...Array.from(askState.entries()).map(([sid, st]) => ({ sid, ...st, readOnly: false })),
          ...Array.from(askMirrorMap.entries()).map(([sid, st]) => ({ sid, ...st, readOnly: true })),
        ]
      }

      /* ----------------------------------------------------------- 图标 */
      function HubIcon({ size = 16, active }) {
        return h('svg', {
          width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
          stroke: 'currentColor', 'stroke-width': active ? 2.2 : 1.8,
          'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': true,
        },
          h('rect', { x: 3, y: 3, width: 7, height: 7, rx: 2 }),
          h('rect', { x: 14, y: 14, width: 7, height: 7, rx: 2 }),
          h('path', { d: 'M10 6.5h4a3 3 0 0 1 3 3V14' }),
          h('path', { d: 'M6.5 10v4a3 3 0 0 0 3 3H14' }),
        )
      }

      /** 按缩放生成鼠标指针：白底+深色描边在深浅背景都清晰，尺寸随 zoom 变化。 */
      function makeCursor(scale, grabbing) {
        const s = Math.max(0.6, Math.min(2.2, scale || 1))
        const size = Math.round(28 * s)
        const sw = (1.6 * s).toFixed(2)
        const path = grabbing
          ? `M9 12 V7 a2 2 0 0 1 4 0 v4 a2 2 0 0 1 4 0 v1 a2 2 0 0 1 4 0 v5 c0 4-3 7-7 7 h-2 c-3 0-5-2-6-4 l-3-5 a2 2 0 0 1 3-2 l3 3 z`
          : `M5 2 L5 22 L10 17 L14 25 L18 23 L14 15 L21 15 Z`
        const raw = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 28 28"><path d="${path}" fill="#ffffff" stroke="#111827" stroke-width="${sw}" stroke-linejoin="round"/></svg>`
        const hx = Math.round((grabbing ? 12 : 5) * s)
        const hy = Math.round((grabbing ? 8 : 2) * s)
        return `url("data:image/svg+xml,${encodeURIComponent(raw)}") ${hx} ${hy}, ${grabbing ? 'grabbing' : 'grab'}`
      }

      /* ------------------------------------------------------------- 样式 */
      const CSS = `
.th-root { position:relative; display:flex; flex-direction:column; width:100%; height:100%; min-height:0; overflow:hidden; background:var(--dsw-alias-bg-base); color:var(--dsw-alias-label-primary); font-family:inherit; user-select:none; -webkit-user-select:none; }
.th-root button, .th-root input, .th-root textarea { user-select:none; -webkit-user-select:none; }
.th-root input, .th-root textarea { user-select:text; -webkit-user-select:text; }
.th-compact .th-bar { padding:8px 10px; gap:6px; }
.th-compact .th-title, .th-compact .th-sub { font-size:11px; }
.th-compact .th-ws-chip { max-width:120px; font-size:10px; }
.th-compact .th-btn { padding:4px 8px; font-size:11px; }
.th-compact .th-zoom button { width:20px; height:20px; }
.th-compact .th-zoom span { min-width:38px; font-size:10px; }
/* 工作区画布缩略图概览 */
.th-thumbs { flex:1 1 auto; min-height:0; overflow:auto; padding:12px; display:grid; grid-template-columns:repeat(auto-fill,minmax(180px,1fr)); gap:12px; align-content:start; }
.th-thumb { appearance:none; text-align:left; border:1px solid var(--dsw-alias-border-l2); border-radius:12px; background:var(--dsw-alias-bg-layer-2); padding:10px; cursor:pointer; transition:border-color .16s ease, transform .16s ease, box-shadow .16s ease; color:var(--dsw-alias-label-primary); font-family:inherit; }
.th-thumb:hover { border-color:var(--dsw-alias-brand-primary); transform:translateY(-2px); box-shadow:0 8px 20px rgba(0,0,0,.14); }
.th-thumb.on { border-color:var(--dsw-alias-brand-primary); box-shadow:0 0 0 2px color-mix(in srgb, var(--dsw-alias-brand-primary) 28%, transparent); }
.th-thumb-title { display:flex; align-items:center; gap:6px; font-size:12px; font-weight:650; margin-bottom:8px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.th-thumb-title svg { flex:0 0 auto; color:var(--dsw-alias-brand-primary); }
.th-thumb-canvas { position:relative; display:block; width:100%; height:92px; border-radius:8px; overflow:hidden; background-color:var(--dsw-alias-bg-base); background-image:linear-gradient(to right, var(--dsw-alias-border-l1) 1px, transparent 1px), linear-gradient(to bottom, var(--dsw-alias-border-l1) 1px, transparent 1px); background-size:12px 12px; border:1px solid var(--dsw-alias-border-l1); }
.th-thumb-svg { position:absolute; inset:0; width:100%; height:100%; }
.th-thumb-minis { position:absolute; inset:0; display:flex; flex-wrap:wrap; align-content:flex-start; justify-content:center; gap:6px; padding:6px; overflow:hidden; }
.th-thumb-mini { flex:0 0 auto; width:52px; height:44px; box-sizing:border-box; display:flex; flex-direction:column; align-items:center; justify-content:center; gap:2px; border:1px solid var(--dsw-alias-border-l2); border-radius:8px; background:var(--dsw-alias-bg-layer-1); padding:2px; overflow:hidden; }
.th-thumb-mini-icon { font-size:15px; line-height:1.1; max-width:100%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.th-thumb-mini-name { font-size:9px; line-height:1.2; color:var(--dsw-alias-label-primary); max-width:100%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.th-thumb-meta { font-size:10px; color:var(--dsw-alias-label-secondary); margin-top:7px; }
.th-thumb-empty { display:flex; align-items:center; justify-content:center; height:100%; font-size:11px; color:var(--dsw-alias-label-secondary); opacity:.7; }
.th-bar { display:flex; align-items:center; gap:10px; padding:10px 16px; border-bottom:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-bg-layer-1); flex:0 0 auto; z-index:5; flex-wrap:wrap; }
.th-title { font-size:15px; font-weight:650; letter-spacing:.2px; display:flex; align-items:center; gap:8px; }
.th-title svg { color:var(--dsw-alias-brand-primary); }
.th-sub { font-size:12px; color:var(--dsw-alias-label-secondary); }
.th-ws-chip { display:inline-flex; align-items:center; gap:5px; padding:3px 9px; border-radius:999px; font-size:11.5px; border:1px solid var(--dsw-alias-border-l2); color:var(--dsw-alias-label-secondary); background:var(--dsw-alias-bg-layer-2); max-width:240px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.th-ws-chip.bound { color:var(--dsw-alias-brand-primary); border-color:var(--dsw-alias-brand-primary); }
.th-spacer { flex:1 1 auto; }
.th-btn { appearance:none; border:1px solid var(--dsw-alias-border-l2); background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-primary); border-radius:8px; padding:6px 12px; font-size:12px; cursor:pointer; transition:background .16s ease, transform .16s ease, border-color .16s ease; }
.th-btn:hover { background:var(--dsw-alias-interactive-bg-hover); }
.th-btn:active { transform:scale(.96); }
.th-btn.primary { background:var(--dsw-alias-button-primary-fill); border-color:transparent; color:var(--dsw-alias-bg-base); }
.th-btn.danger { color:var(--dsw-alias-state-error-primary); }
.th-btn:disabled { opacity:.45; cursor:not-allowed; }
.th-zoom { display:inline-flex; align-items:center; gap:2px; border:1px solid var(--dsw-alias-border-l2); border-radius:8px; overflow:hidden; }
.th-zoom button { appearance:none; border:0; background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-primary); width:26px; height:26px; font-size:14px; cursor:pointer; transition:background .16s ease; }
.th-zoom button:hover { background:var(--dsw-alias-interactive-bg-hover); }
.th-zoom span { min-width:46px; text-align:center; font-size:11px; color:var(--dsw-alias-label-secondary); font-variant-numeric:tabular-nums; }
.th-canvas { position:relative; flex:1 1 auto; min-height:0; overflow:hidden; background-color:var(--dsw-alias-bg-layer-1); background-image:linear-gradient(to right, var(--dsw-alias-border-l1) 1px, transparent 1px), linear-gradient(to bottom, var(--dsw-alias-border-l1) 1px, transparent 1px); background-size:24px 24px; cursor:var(--th-cursor, grab); }
.th-canvas *, .th-node, .th-node * { cursor:var(--th-cursor, grab) !important; }
.th-canvas .th-btn, .th-canvas button { cursor:var(--th-cursor, grab) !important; }
.th-stage { position:absolute; inset:0; pointer-events:none; }
.th-world { position:absolute; left:0; top:0; transform-origin:0 0; pointer-events:none; }
.th-world > * { pointer-events:auto; }
.th-links { position:absolute; inset:0; width:100%; height:100%; pointer-events:none; overflow:visible; }
.th-link { stroke:var(--dsw-alias-brand-primary); stroke-width:1.8; opacity:.38; fill:none; }
.th-packet { fill:var(--dsw-alias-brand-primary); }
.th-node { position:absolute; width:236px; will-change:transform; transition:transform .18s cubic-bezier(.2,.8,.2,1); }
.th-node.dragging-node { transition:none; z-index:20; }
/* Agent 卡片左侧外部：未查看看板提交记录窄列表 */
.th-card-unread { position:absolute; right:calc(100% + 10px); top:0; width:150px; max-height:150px; display:flex; flex-direction:column; background:var(--dsw-alias-bg-layer-1); border:1px solid var(--dsw-alias-brand-primary); border-radius:10px; box-shadow:0 4px 14px rgba(0,0,0,.16); overflow:hidden; cursor:default; }
.th-unread-title { flex:0 0 auto; padding:5px 8px; font-size:10px; font-weight:700; color:var(--dsw-alias-brand-primary); background:color-mix(in srgb, var(--dsw-alias-brand-primary) 10%, transparent); border-bottom:1px solid var(--dsw-alias-border-l1); }
.th-unread-list { flex:1 1 auto; min-height:0; overflow-y:auto; padding:4px; display:flex; flex-direction:column; gap:3px; }
.th-unread-row { display:flex; align-items:center; gap:2px; }
.th-unread-item { appearance:none; flex:1 1 auto; min-width:0; text-align:left; border:0; border-radius:6px; background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-primary); font-size:10.5px; line-height:1.35; padding:5px 7px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-family:inherit; }
.th-unread-dismiss { appearance:none; flex:0 0 auto; border:0; background:transparent; color:var(--dsw-alias-label-secondary); font-size:13px; line-height:1; padding:4px 5px; border-radius:5px; }
.th-unread-dismiss:hover { background:var(--dsw-alias-interactive-bg-hover); color:var(--dsw-alias-state-error-primary); }
.th-unread-item:hover { background:var(--dsw-alias-interactive-bg-hover); color:var(--dsw-alias-brand-primary); }
.th-card-unread, .th-card-unread * { cursor:default !important; }
.th-unread-item, .th-unread-dismiss { cursor:pointer !important; }
/* Agent 卡片右侧外部：即时信息区（最新一条覆盖旧内容） */
.th-card-spot { position:absolute; left:calc(100% + 10px); top:0; width:210px; display:flex; flex-direction:column; background:var(--dsw-alias-bg-layer-1); border:1px solid var(--dsw-alias-state-warn-primary); border-radius:10px; box-shadow:0 4px 14px rgba(0,0,0,.16); overflow:hidden; cursor:default; animation:th-pop .28s ease both; }
.th-spot-tabs { flex:0 0 auto; display:flex; gap:2px; padding:3px 4px; border-bottom:1px solid var(--dsw-alias-border-l1); background:color-mix(in srgb, var(--dsw-alias-state-warn-primary) 8%, transparent); overflow-x:auto; scrollbar-width:none; -ms-overflow-style:none; }
.th-spot-tabs::-webkit-scrollbar { display:none; }
.th-spot-tab { appearance:none; flex:0 0 auto; border:0; border-radius:5px; padding:2px 7px; font-size:10px; font-weight:700; color:var(--dsw-alias-label-secondary); background:transparent; font-family:inherit; }
.th-spot-tab.on { color:var(--dsw-alias-bg-base); background:var(--dsw-alias-state-warn-primary); }
.th-spot-content { flex:1 1 auto; min-height:0; overflow-y:auto; scrollbar-width:thin; scrollbar-color:var(--dsw-alias-scrollbar-bg-l2, var(--dsw-alias-border-l2)) transparent; }
.th-spot-content::-webkit-scrollbar { width:5px; }
.th-spot-content::-webkit-scrollbar-track { background:transparent; }
.th-spot-content::-webkit-scrollbar-thumb { background:var(--dsw-alias-scrollbar-bg-l2, var(--dsw-alias-border-l2)); border-radius:3px; }
.th-spot-content::-webkit-scrollbar-thumb:hover { background:var(--dsw-alias-scrollbar-hover, var(--dsw-alias-brand-primary)); }
.th-spot-body { height:100%; min-height:120px; overflow:hidden; background:var(--dsw-alias-bg-layer-2); }
.th-spot-frame { width:100%; height:100%; border:0; display:block; background:#fff; }
.th-spot-qtitle { display:flex; align-items:center; gap:5px; padding:4px 7px; font-size:10px; color:var(--dsw-alias-label-secondary); border-bottom:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-bg-layer-2); }
.th-spot-qtype { font-size:9px; font-weight:700; padding:1px 5px; border-radius:4px; background:var(--dsw-alias-state-warn-primary); color:var(--dsw-alias-bg-base); }
.th-spot-q { padding:5px 7px; display:flex; flex-direction:column; gap:3px; }
.th-spot-qitem { padding:3px 0; border-bottom:1px solid var(--dsw-alias-border-l1); }
.th-spot-qheader { font-size:9px; font-weight:700; color:var(--dsw-alias-label-secondary); line-height:1.3; }
.th-spot-question { font-size:11px; font-weight:600; color:var(--dsw-alias-label-primary); line-height:1.3; }
.th-spot-detail { font-size:10px; color:var(--dsw-alias-label-secondary); line-height:1.3; white-space:pre-wrap; word-break:break-word; }
.th-spot-pager { display:flex; align-items:center; justify-content:center; gap:6px; font-size:10px; color:var(--dsw-alias-label-secondary); padding-bottom:3px; border-bottom:1px solid var(--dsw-alias-border-l1); }
.th-spot-pager button { appearance:none; border:1px solid var(--dsw-alias-border-l2); background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-primary); border-radius:5px; width:20px; height:18px; line-height:1; cursor:pointer; font-size:12px; }
.th-spot-pager button:disabled { opacity:.35; cursor:not-allowed; }
.th-spot-note { font-size:10px; color:var(--dsw-alias-label-secondary); padding:5px 6px; border-radius:5px; background:var(--dsw-alias-bg-layer-2); text-align:center; }
.th-spot-options { display:flex; flex-direction:column; gap:3px; margin-top:3px; }
.th-spot-option { display:flex; align-items:center; gap:6px; width:100%; text-align:left; appearance:none; border:1px solid var(--dsw-alias-border-l2); border-radius:6px; background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-primary); font-size:10.5px; font-family:inherit; cursor:pointer !important; padding:5px 7px; line-height:1.35; transition:all .14s ease; }
.th-spot-option:hover { border-color:var(--dsw-alias-brand-primary); background:var(--dsw-alias-interactive-bg-hover); }
.th-spot-option.on { border-color:var(--dsw-alias-brand-primary); background:color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, var(--dsw-alias-bg-layer-1)); }
.th-spot-radio { flex:0 0 auto; width:11px; height:11px; border-radius:50%; border:1.5px solid var(--dsw-alias-label-secondary); position:relative; }
.th-spot-radio.on { border-color:var(--dsw-alias-brand-primary); }
.th-spot-radio.on::after { content:''; position:absolute; inset:2px; border-radius:50%; background:var(--dsw-alias-brand-primary); }
.th-spot-option-label { flex:0 0 auto; font-weight:600; }
.th-spot-option-desc { flex:1 1 auto; color:var(--dsw-alias-label-secondary); font-size:9.5px; }
.th-spot-actions { display:flex; gap:4px; flex-wrap:wrap; margin-top:3px; }
.th-spot-actions .th-btn { flex:1 1 auto; min-width:60px; padding:4px 8px; font-size:11px; }
.th-card-spot textarea.th-spot-input { min-height:36px; margin-top:5px; padding:5px 7px; line-height:1.3; }
.th-spot-empty { padding:8px; text-align:center; font-size:10px; color:var(--dsw-alias-label-secondary); }
.th-card-spot, .th-card-spot * { cursor:default !important; }
.th-spot-tab, .th-spot-option, .th-spot-actions .th-btn, .th-card-spot input, .th-card-spot textarea { cursor:pointer !important; }
.th-card-spot input, .th-card-spot textarea { cursor:text !important; }
.th-spot-resize { position:absolute; right:0; bottom:0; width:14px; height:14px; cursor:nwse-resize !important; z-index:3; background:linear-gradient(135deg, transparent 45%, var(--dsw-alias-state-warn-primary) 45%, var(--dsw-alias-state-warn-primary) 60%, transparent 60%, transparent 72%, var(--dsw-alias-state-warn-primary) 72%, var(--dsw-alias-state-warn-primary) 86%, transparent 86%); opacity:.6; }
.th-spot-resize:hover { opacity:1; }
.th-spot-min, .th-spot-close { appearance:none; flex:0 0 auto; display:inline-flex; align-items:center; justify-content:center; border:0; background:transparent; color:var(--dsw-alias-label-secondary); font-size:13px; line-height:1; padding:2px 5px; border-radius:4px; cursor:pointer !important; font-family:inherit; }
/* 最小化/关闭两个窗口按钮钉在标签栏最右侧，与内容标签之间自动留白 */
.th-spot-min { margin-left:auto; }
.th-spot-close { margin-left:1px; }
.th-spot-min:hover { background:var(--dsw-alias-interactive-bg-hover); color:var(--dsw-alias-brand-primary); }
.th-spot-close:hover { background:var(--dsw-alias-interactive-bg-hover); color:var(--dsw-alias-state-error-primary); }
.th-spot-collapsed { position:absolute; left:calc(100% + 10px); top:0; display:inline-flex; align-items:center; gap:4px; appearance:none; border:1px solid var(--dsw-alias-state-warn-primary); background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-secondary); border-radius:14px; padding:4px 9px; font-size:10px; font-family:inherit; cursor:pointer !important; white-space:nowrap; box-shadow:0 3px 10px rgba(0,0,0,.14); }
.th-spot-collapsed:hover { color:var(--dsw-alias-state-warn-primary); }
.th-spot-collapsed-count { display:inline-flex; align-items:center; justify-content:center; min-width:15px; height:15px; padding:0 4px; border-radius:8px; background:var(--dsw-alias-state-warn-primary); color:var(--dsw-alias-bg-base); font-size:9px; font-weight:700; }
.th-card { position:relative; width:236px; border:1px solid var(--dsw-alias-border-l2); border-radius:14px; background:var(--dsw-alias-bg-layer-1); box-shadow:0 6px 22px rgba(0,0,0,.14); overflow:hidden; transition:box-shadow .18s ease, border-color .18s ease; }
.th-card:hover { box-shadow:0 10px 32px rgba(0,0,0,.22); border-color:var(--dsw-alias-brand-primary); }
/* 当前会话对应的 Agent 卡片：加粗高亮边框 + 外发光，突出显示 */
.th-node-active .th-card { border:2px solid var(--dsw-alias-brand-primary); box-shadow:0 0 0 4px color-mix(in srgb, var(--dsw-alias-brand-primary) 24%, transparent), 0 10px 32px rgba(0,0,0,.22); }
.th-node-active .th-head { background:color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, var(--dsw-alias-bg-layer-2)); }
.th-node-active::after { content:'当前会话'; position:absolute; right:6px; top:-9px; z-index:2; font-size:9px; font-weight:700; line-height:1; padding:3px 6px; border-radius:6px; background:var(--dsw-alias-brand-primary); color:var(--dsw-alias-bg-base); }
.th-enter { animation:th-pop .28s ease both; }
@keyframes th-pop { from { opacity:0; } to { opacity:1; } }
/* 卡片上方外部的气泡：约两行高，实时内容向上滚屏 */
.th-bubble-out { position:absolute; left:0; right:0; bottom:100%; margin-bottom:8px; height:46px; border:1px solid var(--dsw-alias-border-l2); border-radius:12px; background:var(--dsw-alias-bg-overlay); box-shadow:0 6px 18px rgba(0,0,0,.16); overflow:hidden; cursor:pointer; transition:border-color .16s ease, opacity .16s ease; }
.th-bubble-out:hover { border-color:var(--dsw-alias-brand-primary); }
.th-bubble-out::after { content:''; position:absolute; left:24px; bottom:-6px; width:10px; height:10px; background:var(--dsw-alias-bg-overlay); border-right:1px solid var(--dsw-alias-border-l2); border-bottom:1px solid var(--dsw-alias-border-l2); transform:rotate(45deg); }
.th-bubble-track { display:flex; flex-direction:column; animation:th-bubble-roll .5s cubic-bezier(.2,.8,.2,1) both; }
@keyframes th-bubble-roll { from { transform:translateY(100%); opacity:0; } to { transform:translateY(0); opacity:1; } }
.th-bline { display:flex; align-items:center; gap:6px; height:23px; padding:0 10px; font-size:11px; white-space:nowrap; color:var(--dsw-alias-label-secondary); }
.th-bline .th-btag { flex:0 0 auto; font-size:9px; padding:1px 5px; border-radius:5px; background:var(--dsw-alias-bg-layer-2); }
.th-bline.assistant .th-btag { color:var(--dsw-alias-brand-primary); }
.th-bline.tool .th-btag { color:var(--dsw-alias-state-warn-primary); }
.th-bline.error .th-btag, .th-bline.approval .th-btag, .th-bline.question .th-btag { color:var(--dsw-alias-state-error-primary); }
.th-bline .th-btext { overflow:hidden; text-overflow:ellipsis; }
.th-head { display:flex; align-items:center; gap:9px; padding:11px 12px; cursor:grab; user-select:none; border-bottom:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-bg-layer-2); }
.th-head:active { cursor:grabbing; }
.th-emoji { font-size:22px; line-height:1; width:28px; text-align:center; }
.th-name { font-size:13px; font-weight:650; flex:1 1 auto; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.th-dot { width:8px; height:8px; border-radius:50%; background:var(--dsw-alias-state-idle-primary); transition:background .3s ease, box-shadow .3s ease; }
.th-dot.uninstantiated { background:transparent; border:1px dashed var(--dsw-alias-state-idle-primary); opacity:.7; }
.th-dot.working { background:var(--dsw-alias-state-warn-primary); box-shadow:0 0 0 4px color-mix(in srgb, var(--dsw-alias-state-warn-primary) 18%, transparent); animation:th-pulse 1.4s ease-in-out infinite; }
.th-dot.done { background:var(--dsw-alias-state-success-primary); }
.th-dot.failed, .th-dot.archived { background:var(--dsw-alias-state-error-primary); }
@keyframes th-pulse { 0%,100%{opacity:1} 50%{opacity:.45} }
.th-body { padding:10px 12px; font-size:11.5px; color:var(--dsw-alias-label-secondary); line-height:1.55; }
.th-role { display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; min-height:34px; }
.th-last { margin-top:8px; padding-top:8px; border-top:1px dashed var(--dsw-alias-border-l1); color:var(--dsw-alias-label-primary); line-height:1.5; }
.th-last-text { display:-webkit-box; -webkit-line-clamp:3; -webkit-box-orient:vertical; overflow:hidden; text-overflow:ellipsis; word-break:break-word; }
.th-last-tag { display:inline-block; font-size:9px; padding:1px 5px; margin-right:6px; border-radius:5px; background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-secondary); vertical-align:middle; }
.th-last-reply { color:var(--dsw-alias-brand-primary); }
.th-last-reply .th-last-tag { background:color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent); color:var(--dsw-alias-brand-primary); }
.th-foot { display:flex; gap:6px; padding:9px 12px; border-top:1px solid var(--dsw-alias-border-l1); }
.th-foot .th-btn { flex:1 1 auto; padding:5px 6px; font-size:11px; text-align:center; }
.th-toast { position:absolute; left:50%; bottom:22px; transform:translateX(-50%) translateY(12px); background:var(--dsw-alias-bg-overlay); border:1px solid var(--dsw-alias-border-l2); color:var(--dsw-alias-label-primary); padding:9px 16px; border-radius:10px; font-size:12px; opacity:0; pointer-events:none; transition:opacity .24s ease, transform .24s ease; z-index:50; box-shadow:0 8px 28px rgba(0,0,0,.2); }
.th-toast.show { opacity:1; transform:translateX(-50%) translateY(0); }
.th-overlay { position:fixed; inset:0; background:rgba(0,0,0,.42); display:flex; align-items:center; justify-content:center; z-index:100; animation:th-fade .18s ease both; }
@keyframes th-fade { from{opacity:0} to{opacity:1} }
.th-modal { width:460px; max-width:92vw; max-height:86vh; overflow:auto; background:var(--dsw-alias-bg-layer-1); border:1px solid var(--dsw-alias-border-l2); border-radius:16px; padding:20px; box-shadow:0 24px 70px rgba(0,0,0,.4); animation:th-rise .24s cubic-bezier(.2,.8,.2,1) both; }
@keyframes th-rise { from{opacity:0; transform:translateY(18px) scale(.97)} to{opacity:1; transform:none} }
.th-modal h3 { margin:0 0 14px; font-size:16px; }
.th-field { display:flex; flex-direction:column; gap:5px; margin-bottom:12px; flex:1 1 auto; min-width:0; }
.th-field label { font-size:11px; color:var(--dsw-alias-label-secondary); }
.th-form { width:480px; padding:0; }
.th-form-head { display:flex; align-items:center; gap:10px; padding:16px 18px 12px; border-bottom:1px solid var(--dsw-alias-border-l1); }
.th-form-head h3 { margin:0; flex:1 1 auto; }
.th-form-emoji { font-size:24px; }
.th-x { appearance:none; border:0; background:transparent; color:var(--dsw-alias-label-secondary); font-size:22px; line-height:1; cursor:pointer; padding:0 4px; }
.th-x:hover { color:var(--dsw-alias-label-primary); }
.th-form-row { display:flex; gap:12px; padding:14px 18px 0; }
.th-tabs { display:flex; gap:4px; padding:0 18px; border-bottom:1px solid var(--dsw-alias-border-l1); }
.th-tab { appearance:none; border:0; border-bottom:2px solid transparent; background:transparent; color:var(--dsw-alias-label-secondary); padding:8px 14px; font-size:12px; cursor:pointer; transition:color .16s ease, border-color .16s ease; }
.th-tab.on { color:var(--dsw-alias-brand-primary); border-color:var(--dsw-alias-brand-primary); font-weight:600; }
.th-form-body { padding:14px 18px 4px; max-height:52vh; overflow:auto; }
.th-textarea.th-sm { min-height:58px; }
.th-textarea.th-xs { min-height:44px; }
.th-form .th-modal-foot { padding:0 18px 16px; }
.th-check { display:flex; align-items:center; gap:8px; font-size:12px; color:var(--dsw-alias-label-primary); cursor:pointer; margin:2px 0 6px; }
.th-check input { width:15px; height:15px; accent-color:var(--dsw-alias-brand-primary); cursor:pointer; }
.th-hint { font-size:10.5px; color:var(--dsw-alias-label-secondary); line-height:1.5; margin-bottom:12px; }
.th-bind { background:var(--dsw-alias-bg-layer-2); border:1px solid var(--dsw-alias-border-l1); border-radius:8px; padding:8px 10px; font-size:11.5px; color:var(--dsw-alias-label-secondary); margin-bottom:14px; }
.th-input, .th-textarea { width:100%; box-sizing:border-box; background:var(--dsw-alias-bg-base); color:var(--dsw-alias-label-primary); border:1px solid var(--dsw-alias-border-l2); border-radius:8px; padding:8px 10px; font-size:12.5px; font-family:inherit; transition:border-color .16s ease; }
.th-input:focus, .th-textarea:focus { outline:none; border-color:var(--dsw-alias-brand-primary); }
.th-textarea { min-height:72px; resize:vertical; }
.th-modal-foot { display:flex; justify-content:flex-end; gap:8px; margin-top:8px; }
.th-composer { display:flex; align-items:flex-end; gap:8px; padding:12px 18px; border-top:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-bg-layer-1); }
.th-composer .th-cinput { flex:1 1 auto; resize:none; min-height:42px; max-height:130px; border-radius:18px; padding:10px 14px; background:var(--dsw-alias-bg-layer-2); border:1px solid var(--dsw-alias-border-l2); color:var(--dsw-alias-label-primary); font-size:12.5px; font-family:inherit; outline:none; transition:border-color .16s ease; }
.th-composer .th-cinput:focus { border-color:var(--dsw-alias-brand-primary); }
.th-composer .th-send { width:38px; height:38px; border-radius:50%; border:0; background:var(--dsw-alias-button-primary-fill); color:var(--dsw-alias-bg-base); cursor:pointer; font-size:15px; flex:0 0 auto; transition:transform .16s ease, opacity .16s ease; }
.th-composer .th-send:hover { transform:scale(1.06); }
.th-composer .th-send:disabled { opacity:.4; cursor:not-allowed; }
/* 发消息弹窗：两种不同样式/颜色的发送按钮（排队=稳重蓝，插话=醒目橙） */
.th-composer-modal { width:min(540px, 94vw); }
.th-composer-head { display:flex; align-items:center; gap:10px; margin-bottom:10px; }
.th-composer-head h3 { margin:0; flex:1 1 auto; font-size:15px; font-weight:650; }
.th-composer-avatar { font-size:22px; line-height:1; }
.th-composer-input { width:100%; box-sizing:border-box; display:block; resize:vertical; min-height:96px; max-height:280px; border-radius:10px; padding:11px 13px; background:var(--dsw-alias-bg-base); border:1px solid var(--dsw-alias-border-l2); color:var(--dsw-alias-label-primary); font-size:12.5px; line-height:1.6; font-family:inherit; outline:none; transition:border-color .16s ease, box-shadow .16s ease; }
.th-composer-input::placeholder { color:var(--dsw-alias-label-secondary); opacity:.75; }
.th-composer-input:focus { border-color:var(--dsw-alias-brand-primary); box-shadow:0 0 0 3px color-mix(in srgb, var(--dsw-alias-brand-primary) 14%, transparent); }
.th-composer-modal .th-hint { box-sizing:border-box; }
.th-composer-actions { display:flex; gap:10px; margin-top:12px; }
.th-send-btn { flex:1 1 0; display:flex; align-items:center; justify-content:center; gap:7px; appearance:none; border-radius:9px; padding:10px 12px; font-size:12.5px; font-weight:650; font-family:inherit; cursor:pointer; transition:transform .16s ease, box-shadow .16s ease, opacity .16s ease; }
.th-send-btn:hover:not(:disabled) { transform:translateY(-1px); }
.th-send-btn:disabled { opacity:.45; cursor:not-allowed; }
.th-send-btn.preferred { box-shadow:0 0 0 2px color-mix(in srgb, currentColor 35%, transparent); }
.th-send-queue { border:1px solid var(--dsw-alias-brand-primary); background:color-mix(in srgb, var(--dsw-alias-brand-primary) 10%, var(--dsw-alias-bg-layer-2)); color:var(--dsw-alias-brand-primary); }
.th-send-steer { border:1px solid var(--dsw-alias-state-warn-primary); background:color-mix(in srgb, var(--dsw-alias-state-warn-primary) 12%, var(--dsw-alias-bg-layer-2)); color:var(--dsw-alias-state-warn-primary); }
.th-send-ico { font-size:14px; line-height:1; }
.th-send-def { font-size:9px; padding:1px 5px; border-radius:5px; background:color-mix(in srgb, currentColor 22%, transparent); color:inherit; border:1px solid color-mix(in srgb, currentColor 45%, transparent); line-height:1.2; }
.th-send-btn:not(.preferred) .th-send-def { display:none; }
.th-setting-block { display:flex; flex-wrap:wrap; align-items:center; gap:8px; margin-top:16px; padding-top:14px; border-top:1px solid var(--dsw-alias-border-l1); }
.th-setting-block .th-field-label { flex:0 0 100%; font-size:12px; font-weight:650; color:var(--dsw-alias-label-primary); }
.th-setting-block .th-hint { flex:0 0 100%; margin:0; }
.th-field-label { font-size:12px; font-weight:650; color:var(--dsw-alias-label-primary); }
/* 会话标题旁「创建Agent」按钮 */
.th-create-agent-btn { appearance:none; display:inline-flex; align-items:center; gap:4px; border:1px solid var(--dsw-alias-border-l2); background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-primary); border-radius:7px; padding:3px 7px; font-size:11px; font-weight:400; font-family:inherit; white-space:nowrap; cursor:pointer; transition:all .16s ease; }
.th-create-agent-btn:hover { background:var(--dsw-alias-interactive-bg-hover); border-color:var(--dsw-alias-brand-primary); color:var(--dsw-alias-brand-primary); }
.th-create-agent-btn svg { flex:0 0 auto; }
.th-create-agent-btn.done { color:var(--dsw-alias-state-success-primary, var(--dsw-alias-brand-primary)); border-color:var(--dsw-alias-state-success-primary, var(--dsw-alias-brand-primary)); }
/* 从会话创建 Agent 弹窗 */
.th-create-modal { width:min(520px, 94vw); }
.th-create-body { max-height:70vh; overflow-y:auto; }
.th-create-modes { display:flex; gap:8px; flex-wrap:wrap; margin-top:8px; }
.th-create-status { padding:40px 20px; text-align:center; font-size:12px; color:var(--dsw-alias-label-secondary); animation:th-pulse 1.2s ease-in-out infinite; }
.th-create-error { padding:16px; border-radius:8px; background:color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent); color:var(--dsw-alias-state-error-primary); font-size:12px; word-break:break-word; }
.th-create-review-hint { margin-bottom:12px; padding:8px 10px; border-radius:8px; background:var(--dsw-alias-bg-layer-2); font-size:11px; color:var(--dsw-alias-label-secondary); }
.th-create-body .th-field { margin-bottom:10px; }
.th-create-body .th-field label { display:block; font-size:11px; font-weight:650; margin-bottom:4px; color:var(--dsw-alias-label-primary); }
@keyframes th-slide { from{opacity:0; transform:translateX(10px)} to{opacity:1; transform:none} }
/* 团队看板独立界面（整屏） */
.th-board-view { display:flex; flex-direction:column; width:100%; height:100%; min-height:0; background:var(--dsw-alias-bg-base); color:var(--dsw-alias-label-primary); font-family:inherit; }
.th-board-head { display:flex; align-items:center; gap:10px; padding:12px 18px; border-bottom:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-bg-layer-1); flex:0 0 auto; }
.th-board-head h3 { margin:0; font-size:15px; font-weight:650; }
.th-board-tabs { display:flex; gap:4px; flex-wrap:wrap; padding:8px 16px 0; border-bottom:1px solid var(--dsw-alias-border-l1); flex:0 0 auto; }
.th-board-columns { flex:1 1 auto; min-height:0; display:flex; gap:10px; padding:12px 16px 16px; }
.th-board-left { flex:0 0 300px; display:flex; flex-direction:column; min-height:0; border:1px solid var(--dsw-alias-border-l1); border-radius:10px; background:var(--dsw-alias-bg-layer-1); overflow:hidden; }
.th-board-right { position:relative; flex:1 1 auto; min-width:0; min-height:0; display:flex; flex-direction:column; }
.th-filter-bar { display:flex; flex-direction:column; gap:8px; padding:10px; border-bottom:1px solid var(--dsw-alias-border-l1); flex:0 0 auto; }
.th-filter-bar .th-input { padding:8px 10px; font-size:12px; }
.th-board-section-title { padding:10px 12px; font-size:12px; font-weight:650; border-bottom:1px solid var(--dsw-alias-border-l1); }
.th-board-records { flex:1 1 auto; min-height:0; overflow:auto; padding:8px; display:flex; flex-direction:column; gap:6px; }
.th-board-record { position:relative; display:flex; align-items:center; gap:4px; border:1px solid var(--dsw-alias-border-l1); border-radius:8px; background:var(--dsw-alias-bg-base); color:var(--dsw-alias-label-primary); transition:border-color .16s ease, background .16s ease; }
.th-board-record:hover { border-color:var(--dsw-alias-brand-primary); background:var(--dsw-alias-interactive-bg-hover); }
.th-board-rec-main { appearance:none; flex:1 1 auto; min-width:0; display:flex; flex-direction:column; gap:3px; text-align:left; border:0; background:transparent; color:inherit; padding:8px 4px 8px 10px; cursor:pointer; font-family:inherit; }
.th-board-rec-more { appearance:none; flex:0 0 auto; border:0; background:transparent; color:var(--dsw-alias-label-secondary); font-size:16px; line-height:1; padding:6px 8px; cursor:pointer; border-radius:6px; }
.th-board-rec-more:hover { background:var(--dsw-alias-interactive-bg-hover); color:var(--dsw-alias-brand-primary); }
.th-board-rec-menu { position:absolute; right:4px; top:calc(100% - 2px); z-index:90; min-width:150px; background:var(--dsw-alias-bg-overlay); border:1px solid var(--dsw-alias-border-l2); border-radius:8px; box-shadow:0 8px 24px rgba(0,0,0,.22); padding:4px; }
.th-board-rec-menu-item { appearance:none; display:block; width:100%; text-align:left; border:0; background:transparent; color:var(--dsw-alias-label-primary); border-radius:6px; padding:7px 9px; font-size:12px; cursor:pointer; font-family:inherit; }
.th-board-rec-menu-item:hover { background:var(--dsw-alias-interactive-bg-hover); }
.th-board-rec-menu-item.danger { color:var(--dsw-alias-state-error-primary); }
.th-board-rec-title { font-size:12px; font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.th-board-rec-time { font-size:10px; color:var(--dsw-alias-label-secondary); }
.th-board-rec-tpl { font-size:9px; color:var(--dsw-alias-brand-primary); align-self:flex-start; border:1px solid var(--dsw-alias-border-l2); border-radius:5px; padding:1px 5px; }
/* 展示舞台工具栏 */
.th-stage-toolbar { position:absolute; right:8px; top:8px; z-index:12; display:inline-flex; align-items:center; gap:2px; border:1px solid var(--dsw-alias-border-l2); border-radius:8px; background:var(--dsw-alias-bg-layer-1); box-shadow:0 2px 8px rgba(0,0,0,.12); overflow:hidden; }
.th-stage-toolbar button { appearance:none; border:0; background:transparent; color:var(--dsw-alias-label-primary); width:24px; height:24px; font-size:13px; cursor:pointer; }
.th-stage-toolbar button:hover { background:var(--dsw-alias-interactive-bg-hover); }
.th-stage-toolbar span { min-width:42px; text-align:center; font-size:10.5px; color:var(--dsw-alias-label-secondary); font-variant-numeric:tabular-nums; }
/* 展示区始终白色网格；overflow hidden 由内部 world 层 transform 平移 */
.th-panel-stage { position:relative; flex:1 1 auto; min-height:0; overflow:hidden; cursor:var(--th-cursor, grab); background-color:#ffffff; background-image:linear-gradient(to right, #e8ecf3 1px, transparent 1px), linear-gradient(to bottom, #e8ecf3 1px, transparent 1px); background-size:22px 22px; border:1px solid var(--dsw-alias-border-l1); border-radius:10px; }
.th-panel-stage *, .th-panel-card, .th-panel-card * { cursor:var(--th-cursor, grab) !important; }
.th-stage-toolbar, .th-stage-toolbar * { cursor:pointer !important; }
.th-panel-card button, .th-panel-head button { cursor:pointer !important; }
.th-panel-world { position:absolute; left:0; top:0; transform-origin:0 0; width:100%; height:100%; }
/* 自定义样式下拉框 */
.th-dropdown { position:relative; }
.th-dropdown-btn { appearance:none; width:100%; box-sizing:border-box; display:flex; align-items:center; justify-content:space-between; gap:8px; border:1px solid var(--dsw-alias-border-l2); background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-primary); border-radius:8px; padding:8px 10px; font-size:12px; cursor:pointer; font-family:inherit; transition:border-color .16s ease; }
.th-dropdown-btn:hover,.th-dropdown-btn.open { border-color:var(--dsw-alias-brand-primary); }
.th-dd-placeholder { color:var(--dsw-alias-label-secondary); }
.th-dd-arrow { font-size:10px; color:var(--dsw-alias-label-secondary); }
.th-dropdown-menu { position:absolute; left:0; right:0; top:calc(100% + 4px); z-index:80; max-height:240px; overflow:auto; background:var(--dsw-alias-bg-overlay); border:1px solid var(--dsw-alias-border-l2); border-radius:8px; box-shadow:0 8px 24px rgba(0,0,0,.2); padding:4px; }
.th-dropdown-item { appearance:none; display:block; width:100%; text-align:left; border:0; background:transparent; color:var(--dsw-alias-label-primary); border-radius:6px; padding:7px 9px; font-size:12px; cursor:pointer; font-family:inherit; }
.th-dropdown-item:hover { background:var(--dsw-alias-interactive-bg-hover); }
.th-dropdown-item.on { color:var(--dsw-alias-brand-primary); font-weight:650; background:color-mix(in srgb, var(--dsw-alias-brand-primary) 10%, transparent); }
.th-panel-card { position:absolute; display:flex; flex-direction:column; background:var(--dsw-alias-bg-layer-1); border:1px solid var(--dsw-alias-border-l2); border-radius:10px; box-shadow:0 6px 20px rgba(0,0,0,.18); overflow:hidden; }
.th-panel-head { display:flex; align-items:center; justify-content:space-between; gap:8px; padding:6px 10px; font-size:12px; font-weight:650; cursor:move; user-select:none; background:var(--dsw-alias-bg-layer-2); border-bottom:1px solid var(--dsw-alias-border-l1); }
.th-panel-frame { flex:1 1 auto; width:100%; border:0; background:#fff; }
.th-panel-resize { position:absolute; right:0; bottom:0; width:16px; height:16px; cursor:nwse-resize; background:linear-gradient(135deg, transparent 50%, var(--dsw-alias-border-l2) 50%); }
.th-task-list { display:flex; flex-direction:column; gap:6px; max-height:220px; overflow:auto; }
.th-task-item { display:flex; align-items:flex-start; gap:8px; padding:7px 8px; border:1px solid var(--dsw-alias-border-l1); border-radius:8px; background:var(--dsw-alias-bg-layer-1); }
.th-task-status { flex:0 0 auto; appearance:none; border:0; border-radius:6px; font-size:10px; padding:2px 7px; cursor:pointer; background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-secondary); }
.th-task-status.doing { color:var(--dsw-alias-state-warn-primary); }
.th-task-status.done { color:var(--dsw-alias-state-success-primary); }
.th-task-body { flex:1 1 auto; min-width:0; }
.th-task-title { font-size:12px; color:var(--dsw-alias-label-primary); }
.th-task-detail { font-size:10.5px; color:var(--dsw-alias-label-secondary); margin-top:2px; word-break:break-word; }
.th-muted { font-size:11px; color:var(--dsw-alias-label-secondary); text-align:center; padding:12px; }
/* 实例信息面板 */
.th-info-modal { width:min(620px, 94vw); padding:0; }
.th-info-emoji { font-size:22px; line-height:1; }
.th-info-body { padding:4px 18px 18px; max-height:70vh; overflow-y:auto; box-sizing:border-box; }
.th-info-section { margin-top:14px; padding-top:12px; border-top:1px solid var(--dsw-alias-border-l1); }
.th-info-sec-title { font-size:12px; font-weight:700; color:var(--dsw-alias-brand-primary); margin-bottom:8px; }
.th-info-kv { display:flex; align-items:flex-start; gap:10px; padding:4px 0; font-size:11.5px; line-height:1.5; }
.th-info-k { flex:0 0 118px; color:var(--dsw-alias-label-secondary); }
.th-info-v { flex:1 1 auto; min-width:0; color:var(--dsw-alias-label-primary); word-break:break-word; white-space:pre-wrap; }
.th-info-note { font-size:11px; color:var(--dsw-alias-label-secondary); margin-bottom:8px; }
.th-info-model-list { display:flex; flex-wrap:wrap; gap:6px; }
.th-info-opt { appearance:none; border:1px solid var(--dsw-alias-border-l2); background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-primary); border-radius:7px; padding:5px 9px; font-size:11px; font-family:inherit; cursor:pointer; transition:all .16s ease; }
.th-info-opt:hover:not(:disabled) { border-color:var(--dsw-alias-brand-primary); }
.th-info-opt.on { border-color:var(--dsw-alias-brand-primary); background:color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, var(--dsw-alias-bg-layer-1)); font-weight:650; }
.th-info-opt:disabled { opacity:.5; cursor:not-allowed; }
.th-form-head .th-info-emoji + h3 { margin:0; flex:1 1 auto; }
/* 右侧栏里的紧凑画布 */
.th-side { display:flex; flex-direction:column; height:100%; min-height:0; font-family:inherit; color:var(--dsw-alias-label-primary); background:var(--dsw-alias-bg-base); }
.th-side-bar { display:flex; align-items:center; gap:8px; padding:10px 12px; border-bottom:1px solid var(--dsw-alias-border-l1); font-size:12px; flex:0 0 auto; }
.th-side-list { flex:1 1 auto; min-height:0; overflow:auto; padding:10px 12px; display:flex; flex-direction:column; gap:8px; }
.th-side-card { border:1px solid var(--dsw-alias-border-l2); border-radius:10px; padding:9px 10px; background:var(--dsw-alias-bg-layer-1); cursor:pointer; transition:border-color .16s ease; }
.th-side-card:hover { border-color:var(--dsw-alias-brand-primary); }
.th-side-row { display:flex; align-items:center; gap:8px; }
.th-side-row .th-name { font-size:12px; }
.th-side-msg { margin-top:6px; font-size:10.5px; color:var(--dsw-alias-label-secondary); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
/* 独立设置页 */
.th-settings { display:flex; flex-direction:column; width:100%; height:100%; min-height:0; background:var(--dsw-alias-bg-base); color:var(--dsw-alias-label-primary); font-family:inherit; }
.th-settings-head { display:flex; align-items:center; gap:12px; padding:12px 18px; border-bottom:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-bg-layer-1); flex:0 0 auto; }
.th-settings-head .th-title { font-size:15px; font-weight:650; }
.th-settings-body { flex:1 1 auto; min-height:0; display:flex; overflow:hidden; }
.th-settings-rail { flex:0 0 190px; display:flex; flex-direction:column; gap:4px; padding:14px 10px; border-right:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-bg-layer-1); overflow:auto; }
.th-settings-tab { appearance:none; border:0; background:transparent; color:var(--dsw-alias-label-secondary); text-align:left; padding:9px 12px; border-radius:8px; font-size:12.5px; cursor:pointer; transition:background .16s ease, color .16s ease; }
.th-settings-tab:hover { background:var(--dsw-alias-interactive-bg-hover); }
.th-settings-tab.on { background:color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent); color:var(--dsw-alias-brand-primary); font-weight:650; }
.th-settings-content { flex:1 1 auto; min-width:0; overflow:auto; padding:18px 22px; }
.th-settings-title { margin:0 0 14px; font-size:16px; }
.th-settings-pane { display:flex; flex-direction:column; gap:14px; }
.th-settings-groups { display:flex; flex-direction:column; gap:22px; }
.th-settings-group { border:1px solid var(--dsw-alias-border-l1); border-radius:12px; padding:14px; background:var(--dsw-alias-bg-layer-1); }
.th-preset-head { display:flex; align-items:center; justify-content:space-between; gap:12px; }
.th-preset-grid { display:grid; grid-template-columns:repeat(auto-fill,minmax(300px,1fr)); gap:12px; align-content:start; }
.th-preset-card { border:1px solid var(--dsw-alias-border-l2); border-radius:12px; background:var(--dsw-alias-bg-layer-1); padding:12px; display:flex; flex-direction:column; gap:8px; transition:border-color .16s ease; }
.th-preset-card:hover { border-color:var(--dsw-alias-brand-primary); }
.th-preset-card-head { display:flex; align-items:center; gap:8px; }
.th-preset-title { flex:1 1 auto; font-size:13px; font-weight:650; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.th-preset-actions { display:flex; gap:6px; flex:0 0 auto; }
.th-preset-actions .th-btn { padding:4px 9px; font-size:11px; }
.th-preset-preview { font-size:11.5px; color:var(--dsw-alias-label-secondary); line-height:1.5; white-space:pre-wrap; word-break:break-word; max-height:96px; overflow:hidden; background:var(--dsw-alias-bg-base); border-radius:8px; padding:8px 10px; }
      `

      /** 全局注入样式一次：会话头按钮/portal 弹窗都在 TeamHubPage 之外，必须在 apply 时就注入。 */
      function ensureStyles() {
        let el = document.querySelector('[data-team-hub-style]')
        if (!el) {
          el = document.createElement('style')
          el.setAttribute('data-team-hub-style', MODULE_ID)
          document.head.appendChild(el)
        }
        // 插件热更新时旧 style 可能残留，内容必须刷新为最新 CSS。
        if (el.textContent !== CSS) el.textContent = CSS
      }
      function useStyles() { ensureStyles() }

      /* ----------------------------------------------------------- 组件 */
      const BUBBLE_KIND = {
        assistant: '回复', user: '用户', tool: '工具', error: '错误',
        turn: '完成', approval: '审批', question: '提问',
      }
      const CARD_W = 236
      const CARD_H = 168

      /** 两卡片最近边中点连线：按中心差选主轴，取对应边的中点。 */
      function edgePoints(a, b) {
        const ac = { x: a.x + CARD_W / 2, y: a.y + CARD_H / 2 }
        const bc = { x: b.x + CARD_W / 2, y: b.y + CARD_H / 2 }
        const dx = bc.x - ac.x, dy = bc.y - ac.y
        if (Math.abs(dx) >= Math.abs(dy)) {
          return dx >= 0
            ? { x1: a.x + CARD_W, y1: ac.y, x2: b.x, y2: bc.y }
            : { x1: a.x, y1: ac.y, x2: b.x + CARD_W, y2: bc.y }
        }
        return dy >= 0
          ? { x1: ac.x, y1: a.y + CARD_H, x2: bc.x, y2: b.y }
          : { x1: ac.x, y1: a.y, x2: bc.x, y2: b.y + CARD_H }
      }

      function BubbleOut({ items, status, onClick }) {
        const tail = items.slice(-2)
        return h('div', { className: 'th-bubble-out', title: '点击查看原生会话', onClick },
          h('div', { className: 'th-bubble-track', key: tail.map((i) => i.kind + i.seq).join('-') },
            tail.length
              ? tail.map((it, i) => h('div', { className: `th-bline ${it.kind}`, key: i },
                  h('span', { className: 'th-btag' }, BUBBLE_KIND[it.kind] || it.kind),
                  h('span', { className: 'th-btext' }, it.text.slice(0, 46)),
                ))
              : h('div', { className: 'th-bline' },
                  h('span', { className: 'th-btag' }, STATUS_LABEL[status] || status),
                  h('span', { className: 'th-btext' }, status === 'working' ? '正在工作…' : '暂无实时内容'),
                ),
          ),
        )
      }

      /**
       * Agent 卡片右侧即时信息区：多标签。
       * - content：文本/Markdown 等展示型共用一个标签，新提交覆盖旧的；
       * - question：Agent 提交的问题（选项/输入框），回答后调用 onAnswer 移除本标签；
       * - approval：检测到的系统审批，按模式只读镜像 / 在此审批 / 跳转原生。
       */
      function SpotCard({ tabs, approvalMode, onAnswer, onDismiss, onJudge, onJump, scale = 1, sizeKey, viewState, onViewState }) {
        const list = tabs || []
        const [activeKey, setActiveKey] = useState(null)
        // viewState 由外层按 Agent 持有：卡片「临时消息」按钮可重新打开已关闭的即时信息区。
        const setViewState = (v) => onViewState?.(v)
        const [draft, setDraft] = useState({})
        const [approvalReason, setApprovalReason] = useState('') // 审批卡补充说明（独立字符串 state，不能复用 setDraftFor 的对象结构）
        const [qPage, setQPage] = useState(0) // 多问题分页：一页一题
        // 尺寸按 Agent 持久化，默认 210x230；拖拽右下角改宽高，屏幕位移除以缩放换算世界坐标。
        const [size, setSize] = useState(() => {
          try {
            const saved = sizeKey && localStorage.getItem(SPOT_SIZE_KEY + sizeKey)
            if (saved) { const v = JSON.parse(saved); if (v && v.w > 0 && v.h > 0) return v }
          } catch {}
          return { w: 210, h: 230 }
        })
        const sizeRef = useRef(size)
        useEffect(() => { sizeRef.current = size }, [size])
        const persistSize = (v) => {
          setSize(v)
          try { if (sizeKey) localStorage.setItem(SPOT_SIZE_KEY + sizeKey, JSON.stringify(v)) } catch {}
        }
        const onResizeDown = (ev) => {
          ev.stopPropagation()
          ev.preventDefault()
          const start = { x: ev.clientX, y: ev.clientY, w: sizeRef.current.w, h: sizeRef.current.h }
          const s = scale || 1
          const move = (e) => {
            persistSize({
              w: Math.max(160, Math.min(560, start.w + (e.clientX - start.x) / s)),
              h: Math.max(120, Math.min(620, start.h + (e.clientY - start.y) / s)),
            })
          }
          const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up) }
          window.addEventListener('pointermove', move)
          window.addEventListener('pointerup', up)
        }
        // 新出现的问题/审批标签自动切过去（阻塞式提问需要用户立刻看到）。
        const seenKeysRef = useRef(null)
        useEffect(() => {
          const keys = list.map((t) => t.key)
          if (seenKeysRef.current === null) {
            // 首次挂载：有交互型标签就默认选中它，否则沿用第一个。
            const interactive = list.find((t) => t.kind === 'question' || t.kind === 'approval')
            seenKeysRef.current = keys
            if (interactive) setActiveKey(interactive.key)
            return
          }
          const fresh = keys.filter((k) => !seenKeysRef.current.includes(k))
          seenKeysRef.current = keys
          if (fresh.length) setViewState('open') // 新提交自动重开，避免漏看
          const freshTab = list.find((t) => fresh.includes(t.key) && (t.kind === 'question' || t.kind === 'approval' || t.kind === 'ask'))
          if (freshTab) setActiveKey(freshTab.key)
        }, [list.map((t) => t.key).join(',')])
        const cur = list.find((t) => t.key === activeKey) || list[0] || null
        const effectiveKey = cur?.key || null
        const selected = list.find((t) => t.key === effectiveKey) || list[0] || null
        const setDraftFor = (qid, patch) => setDraft((d) => ({ ...d, [qid]: { ...(d[qid] || {}), ...patch } }))
        const questionsOf = (tab) => (tab.kind === 'ask' ? tab.questions : (tab.panel?.questions || []))
        const submitQuestion = () => {
          if (!selected || (selected.kind !== 'question' && selected.kind !== 'ask') || selected.readOnly) return
          const answers = questionsOf(selected).map((q) => {
            const v = draft[q.id] || {}
            return { id: q.id, selected: Array.isArray(v.selected) ? v.selected : (v.selected ? [v.selected] : []), custom: v.custom || '' }
          })
          onAnswer?.(selected.panel || selected, answers)
        }
        if (viewState !== 'open') {
          // 完全关闭：无徽标，直到有新内容；最小化：保留可点小徽标。
          if (viewState === 'closed') return null
          return h('button', {
            className: 'th-spot-collapsed', title: '展开即时信息',
            onClick: () => setViewState('open'),
          }, '⚡ 即时信息', list.length ? h('span', { className: 'th-spot-collapsed-count' }, list.length) : null)
        }
        return h('div', { className: 'th-card-spot', title: '即时信息（拖动右下角调整大小）',
          style: { width: size.w, height: size.h } },
          h('div', { className: 'th-spot-tabs' },
            list.map((tab) => h('button', {
              key: tab.key,
              className: `th-spot-tab ${selected?.key === tab.key ? 'on' : ''}`,
              onClick: () => { setActiveKey(tab.key); setQPage(0) },
            }, ({ content: '📄', question: '❓', ask: '❔', approval: '🔒' })[tab.kind] || tab.kind)),
            // 最小化/关闭两个窗口按钮钉在标签栏最右侧靠边（margin-left:auto 吸收剩余空间）。
            h('button', {
              type: 'button', className: 'th-spot-min', title: '最小化（新内容会自动展开）',
              onClick: () => setViewState('min'),
            }, h('svg', { width: 12, height: 12, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'aria-hidden': true },
              h('path', { d: 'M5 12h14' }))),
            h('button', {
              type: 'button', className: 'th-spot-close', title: '关闭（新内容会自动展开）',
              onClick: () => setViewState('closed'),
            }, h('svg', { width: 12, height: 12, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'aria-hidden': true },
              h('path', { d: 'M6 6l12 12M18 6L6 18' }))),
          ),
          selected ? h('div', { className: 'th-spot-content' },
            selected.kind === 'approval'
              ? (() => {
                  // 两类审批卡：source==='approvalWatcher' 是系统审批镜像，只能跳到会话用原生 UI 裁决；
                  // 其余是插件工具提交的审批卡，可在此点允许/拒绝，结果作为新消息继续任务。
                  const p = selected.panel || {}
                  const systemApproval = p.source === 'approvalWatcher'
                  const reason = approvalReason
                  return h('div', { className: 'th-spot-q' },
                    h('div', { className: 'th-spot-question' }, (p.questions || [])[0]?.question || '审批请求'),
                    (p.questions || [])[0]?.detail
                      ? h('div', { className: 'th-spot-detail' }, p.questions[0].detail) : null,
                    systemApproval
                      ? h('div', null,
                          h('div', { className: 'th-spot-actions' },
                            h('button', { className: 'th-btn primary', onClick: () => onJump?.() }, '跳到会话审批'),
                          ),
                          h('div', { className: 'th-spot-note' }, '系统审批：请在会话界面完成审批'),
                        )
                      : h('div', null,
                          p.blocking
                            ? h('div', { className: 'th-spot-note' }, '阻塞中：请选择允许/拒绝后任务才会继续')
                            : null,
                          h('input', {
                            className: 'th-input th-sm th-spot-input', placeholder: '补充说明（可选）',
                            value: reason, onChange: (e) => setApprovalReason(e.target.value),
                            style: { marginBottom: 6 },
                          }),
                          h('div', { className: 'th-spot-actions' },
                            h('button', {
                              className: 'th-btn primary',
                              onClick: () => onJudge?.('allowed-once', reason, p),
                            }, '允许'),
                            h('button', {
                              className: 'th-btn danger',
                              onClick: () => onJudge?.('rejected', reason, p),
                            }, '拒绝'),
                          ),
                        ),
                  )
                })()
              : (selected.kind === 'question' || selected.kind === 'ask')
                ? (() => {
                    const qs = questionsOf(selected)
                    const total = qs.length
                    const page = Math.min(qPage, Math.max(0, total - 1))
                    const q = qs[page]
                    return h('div', { className: 'th-spot-q' },
                    total > 1 ? h('div', { className: 'th-spot-pager' },
                      h('button', { type: 'button', disabled: page <= 0, onClick: () => setQPage(Math.max(0, page - 1)) }, '‹'),
                      h('span', null, `${page + 1} / ${total}`),
                      h('button', { type: 'button', disabled: page >= total - 1, onClick: () => setQPage(Math.min(total - 1, page + 1)) }, '›'),
                    ) : null,
                    q ? h('div', { key: q.id, className: 'th-spot-qitem' },
                      q.header ? h('div', { className: 'th-spot-qheader' }, q.header) : null,
                      h('div', { className: 'th-spot-question' }, q.question),
                      q.detail ? h('div', { className: 'th-spot-detail' }, q.detail) : null,
                      (q.options || []).length
                        ? h('div', { className: 'th-spot-options' }, (q.options || []).map((o) => {
                            const picked = q.multiSelect
                              ? ((draft[q.id]?.selected || []).includes(o.label))
                              : (draft[q.id]?.selected === o.label)
                            return h('button', {
                              key: o.label, type: 'button',
                              className: `th-spot-option ${picked ? 'on' : ''}`,
                              onClick: () => {
                                const v = draft[q.id] || {}
                                if (q.multiSelect) {
                                  const cur = v.selected || []
                                  setDraftFor(q.id, { selected: cur.includes(o.label) ? cur.filter((x) => x !== o.label) : [...cur, o.label] })
                                } else {
                                  // 单选再点一次已选项 = 取消勾选。
                                  setDraftFor(q.id, { selected: v.selected === o.label ? '' : o.label })
                                }
                              },
                            },
                              h('span', { className: `th-spot-radio ${picked ? 'on' : ''}` }),
                              h('span', { className: 'th-spot-option-label' }, o.label),
                              o.description ? h('span', { className: 'th-spot-option-desc' }, o.description) : null,
                            )
                          }))
                        : null,
                      q.input ? h('textarea', {
                        className: 'th-textarea th-sm th-spot-input', placeholder: '输入回答…',
                        value: draft[q.id]?.custom || '',
                        onChange: (e) => setDraftFor(q.id, { custom: e.target.value }),
                      }) : null,
                    ) : null,
                    selected.readOnly
                      ? h('div', { className: 'th-spot-note' }, '只读镜像：请在原生会话中回答')
                      : h('div', { className: 'th-spot-actions' },
                          h('button', { className: 'th-btn primary', onClick: submitQuestion }, '提交回答'),
                          h('button', { className: 'th-btn', onClick: () => onDismiss?.(selected.panel || selected) }, '跳过'),
                        ),
                    )
                  })()
                : h('div', { className: 'th-spot-body' },
                    h('iframe', {
                      className: 'th-spot-frame', sandbox: 'allow-scripts', title: selected.panel.title || '即时信息',
                      srcDoc: WRAP_HTML(selected.panel.template === 'custom'
                        ? (selected.panel.renderCode || `<pre>${escapeHtml(selected.panel.content || '')}</pre>`)
                        : renderPanelBody(selected.panel), true),
                    }),
                  ),
          ) : h('div', { className: 'th-spot-empty' }, '暂无内容'),
          h('div', { className: 'th-spot-resize', onPointerDown: onResizeDown, title: '拖动调整尺寸' }),
        )
      }

      function AgentCard({ agent, feed, notices, statusMap, active, unreadPanels, cardSpot, spotViewState, onSpotViewState, approvalMode, spotScale = 1, onSpotAnswer, onSpotDismiss, onJudge, onJumpApproval, onPanelClick, onPanelDismiss, onDragStart, onMessage, onOpen, onEdit, onRemove, onStatus, onInstantiate, onRefresh, onLogs }) {
        const status = effectiveStatus(agent, statusMap)
        const sid = agent.sessionId
        const extra = sid ? (notices[sid] || []) : []
        const all = [...feed, ...extra.map((n) => ({ kind: n.kind, text: n.text, seq: n.ts }))]
        // 存在未裁决的阻塞交互卡（question/approval，插件工具提交、非系统镜像）时，禁用「发消息」「刷新实例」，
        // 直到用户在卡片上回答/裁决（/panel/answer 或 /panel/judge 移除卡后自动恢复）。
        const blocked = (cardSpot || []).some((t) => t.panel && t.panel.blocking && t.panel.source !== 'approvalWatcher'
          && (t.kind === 'approval' || t.kind === 'question' || t.kind === 'ask'))
        return h('div', {
          className: `th-node th-enter ${active ? 'th-node-active' : ''}`,
          style: { transform: `translate(${agent.x}px, ${agent.y}px)` },
          'data-agent': agent.id,
          title: active ? '当前会话对应的 Agent' : undefined,
        },
          sid ? h(BubbleOut, { items: all, status, onClick: () => onOpen(agent) })
            : h('div', { className: 'th-bubble-out', style: { opacity: .65 }, title: '实例化后显示实时内容' },
                h('div', { className: 'th-bline' },
                  h('span', { className: 'th-btag' }, '未实例化'),
                  h('span', { className: 'th-btext' }, '点击「实例化」创建会话'),
                ),
              ),
          h('div', { className: 'th-card' },
            h('div', { className: 'th-head', onPointerDown: (e) => onDragStart(e, agent) },
              h('span', { className: 'th-emoji' }, agent.icon || '🤖'),
              h('span', { className: 'th-name', title: agent.name }, agent.name),
              h('span', { className: `th-dot ${status}`, title: STATUS_LABEL[status] || status }),
            ),
            h('div', { className: 'th-body' },
              h('div', { className: 'th-role' }, agent.duties || agent.identity || '暂无职责说明'),
              // 单块覆盖式最新内容：发给它的消息 与 它自己的最新回复，取时间更新的一条。
              (() => {
                const msgAt = Number(agent.lastMessageAt) || 0
                const replyAt = Number(agent.lastReplyAt) || 0
                const isReply = replyAt > msgAt && !!agent.lastReply
                const text = isReply ? agent.lastReply : agent.lastMessage
                if (!text) return null
                return h('div', {
                  className: `th-last ${isReply ? 'th-last-reply' : ''}`,
                  title: `${isReply ? '最新回复' : '收到的消息'}：${text}`,
                },
                  h('span', { className: 'th-last-tag' }, isReply ? '最新回复' : '收到的消息'),
                  h('span', { className: 'th-last-text' }, text),
                )
              })(),
            ),
            !sid
              ? h('div', null,
                  h('div', { className: 'th-foot' },
                    h('button', { className: 'th-btn primary', onClick: () => onInstantiate(agent) }, '实例化'),
                    h('button', { className: 'th-btn', onClick: () => onEdit(agent) }, '编辑'),
                    h('button', { className: 'th-btn danger', onClick: () => onRemove(agent) }, '移除'),
                  ),
                  h('div', { className: 'th-foot' },
                    h('button', { className: 'th-btn', onClick: () => onLogs(agent) }, '实例信息'),
                  ),
                )
              : h('div', null,
                  h('div', { className: 'th-foot' },
                    h('button', { className: 'th-btn primary', disabled: blocked, title: blocked ? '请先完成阻塞的问题/审批' : undefined, onClick: () => onMessage(agent) }, '发消息'),
                    h('button', { className: 'th-btn', title: '重新打开临时消息', onClick: () => onSpotViewState?.('open') }, '临时消息'),
                    h('button', { className: 'th-btn', onClick: () => onLogs(agent) }, '实例信息'),
                  ),
                  h('div', { className: 'th-foot' },
                    h('button', { className: 'th-btn', disabled: blocked, title: blocked ? '请先完成阻塞的问题/审批' : undefined, onClick: () => onRefresh(agent) }, '刷新实例'),
                    h('button', { className: 'th-btn', onClick: () => onEdit(agent) }, '编辑'),
                    h('button', { className: 'th-btn danger', onClick: () => onRemove(agent) }, '移除'),
                  ),
                ),
          ),
          // 卡片左侧外部：未查看的看板提交记录窄列表。
          unreadPanels && unreadPanels.length
            ? h('div', { className: 'th-card-unread' },
                h('div', { className: 'th-unread-title' }, `📋 新提交 (${unreadPanels.length})`),
                h('div', { className: 'th-unread-list' },
                  unreadPanels.map((p) => h('div', { key: p.id, className: 'th-unread-row' },
                    h('button', {
                      className: 'th-unread-item', title: p.title || '看板',
                      onClick: () => onPanelClick?.(p),
                    }, p.title || '看板'),
                    h('button', {
                      className: 'th-unread-dismiss', title: '标记已读（不跳转）',
                      onClick: (e) => { e.stopPropagation(); onPanelDismiss?.(p) },
                    }, '×'),
                  )),
                ),
              )
            : null,
          // 卡片右侧外部：Agent 即时信息区（多标签：内容覆盖页 + question 页 + approval 页）。
          cardSpot && cardSpot.length
            ? h(SpotCard, {
                tabs: cardSpot, approvalMode, scale: spotScale, sizeKey: agent.id,
                viewState: spotViewState || 'open', onViewState: (v) => onSpotViewState?.(v),
                onAnswer: onSpotAnswer, onDismiss: onSpotDismiss,
                onJudge: (outcome, reason, panel) => onJudge?.(outcome, reason, panel),
                onJump: onJumpApproval,
              })
            : null,
        )
      }

      function AgentForm({ agent, t, lang, catalog, presets, workspaceTitle, onClose, onSave }) {
        const [form, setForm] = useState(agent || { icon: '🤖', name: '', identity: '', duties: '', permissions: { denyTools: '', writeFiles: '', readFiles: '', canCreateAgent: false }, defaultPermission: '', contextLimit: 0 })
        const [tab, setTab] = useState('basic')
        const set = (k, v) => setForm((f) => ({ ...f, [k]: v }))
        const setPerm = (k, v) => setForm((f) => ({ ...f, permissions: { ...f.permissions, [k]: v } }))
        const split = (v) => String(v || '').split(/[,，\n]/).map((s) => s.trim()).filter(Boolean)
        const field = (label, control) => h('div', { className: 'th-field' }, h('label', null, label), control)
        const pre = (key) => (presets?.[key] || []).map((p) => ({ label: p.label || String(p.value).split('\n')[0], value: p.value ?? p }))
        return h('div', { className: 'th-overlay', onPointerDown: (e) => { if (e.target === e.currentTarget) onClose() } },
          h('div', { className: 'th-modal th-form' },
            h('div', { className: 'th-form-head' },
              h('span', { className: 'th-form-emoji' }, form.icon || '🤖'),
              h('h3', null, agent ? t('editAgent') : t('newAgent')),
              h('button', { className: 'th-x', onClick: onClose, title: t('cancel') }, '×'),
            ),
            h('div', { className: 'th-form-row' },
              field(t('icon'), h('input', { className: 'th-input', value: form.icon, onChange: (e) => set('icon', e.target.value), style: { maxWidth: 72 } })),
              field(t('name'), h('input', { className: 'th-input', value: form.name, onChange: (e) => set('name', e.target.value), placeholder: '例如：研究员' })),
            ),
            h('div', { className: 'th-tabs' },
              h('button', { className: `th-tab ${tab === 'basic' ? 'on' : ''}`, onClick: () => setTab('basic') }, t('basicTab')),
              h('button', { className: `th-tab ${tab === 'refresh' ? 'on' : ''}`, onClick: () => setTab('refresh') }, t('refreshTab')),
              h('button', { className: `th-tab ${tab === 'perm' ? 'on' : ''}`, onClick: () => setTab('perm') }, t('permTab')),
              h('button', { className: `th-tab ${tab === 'session' ? 'on' : ''}`, onClick: () => setTab('session') }, t('sessionTab')),
            ),
            h('div', { className: 'th-form-body' },
              tab === 'basic'
                ? h('div', null,
                    !agent && h('div', { className: 'th-bind' }, '🔗 ', t('newAgentHint'), '：', workspaceTitle || t('noWorkspace')),
                    h(PresetField, { label: t('identity'), value: form.identity, options: pre('identity'), onChange: (v) => set('identity', v), placeholder: t('identity'), rows: 3 }),
                    h(PresetField, { label: t('duties'), value: form.duties, options: pre('duties'), onChange: (v) => set('duties', v), placeholder: t('duties'), rows: 4 }),
                  )
                : tab === 'refresh'
                  ? h('div', null,
                      h(PresetField, { label: t('savePrompt'), value: form.savePrompt || '', options: pre('savePrompt'), onChange: (v) => set('savePrompt', v), placeholder: t('defaultSavePrompt'), rows: 4 }),
                      h(PresetField, { label: t('restorePrompt'), value: form.restorePrompt || '', options: pre('restorePrompt'), onChange: (v) => set('restorePrompt', v), placeholder: t('defaultRestorePrompt'), rows: 3 }),
                    )
                  : tab === 'perm'
                    ? h('div', null,
                        field(t('denyTools'), h('textarea', { className: 'th-textarea th-xs', value: form.permissions.denyTools || '', onChange: (e) => setPerm('denyTools', e.target.value), placeholder: '每行一个工具名，如 bash / pwsh（硬约束）' })),
                        h('div', { className: 'th-form-row' },
                          field(t('writeFiles'), h('textarea', { className: 'th-textarea th-xs', value: form.permissions.writeFiles || '', onChange: (e) => setPerm('writeFiles', e.target.value), placeholder: '每行一个可写路径（提示约束）' })),
                          field(t('readFiles'), h('textarea', { className: 'th-textarea th-xs', value: form.permissions.readFiles || '', onChange: (e) => setPerm('readFiles', e.target.value), placeholder: '每行一个可读路径（提示约束）' })),
                        ),
                        h('label', { className: 'th-check' },
                          h('input', { type: 'checkbox', checked: !!form.permissions.canCreateAgent, onChange: (e) => setPerm('canCreateAgent', e.target.checked) }),
                          h('span', null, t('canCreateAgent')),
                        ),
                        h('div', { className: 'th-hint' }, t('canCreateAgentHint')),
                      )
                    : h('div', null,
                        field(t('defaultPermission'), h(Dropdown, {
                          value: form.defaultPermission || '',
                          onChange: (v) => set('defaultPermission', v),
                          options: [
                            { value: '', label: t('inheritPermission') },
                            ...(catalog?.options || []).map((o) => ({ value: o.value, label: permissionLabel(o, lang) })),
                          ],
                          placeholder: t('inheritPermission'),
                        })),
                        h('div', { className: 'th-hint' }, t('defaultPermissionHint')),
                        field(t('contextLimit'), h('input', {
                          className: 'th-input', type: 'number', min: 0, max: 100, step: 5,
                          value: form.contextLimit || 0,
                          onChange: (e) => set('contextLimit', Math.max(0, Math.min(100, Number(e.target.value) || 0))),
                          placeholder: '0',
                        })),
                        h('div', { className: 'th-hint' }, t('contextLimitHint')),
                      ),
            ),
            h('div', { className: 'th-modal-foot' },
              h('button', { className: 'th-btn', onClick: onClose }, t('cancel')),
              h('button', {
                className: 'th-btn primary', disabled: !form.name?.trim(),
                onClick: () => onSave({
                  ...form,
                  permissions: {
                    denyTools: split(form.permissions.denyTools),
                    writeFiles: split(form.permissions.writeFiles),
                    readFiles: split(form.permissions.readFiles),
                    canCreateAgent: !!form.permissions.canCreateAgent,
                  },
                }),
              }, t('save')),
            ),
          ),
        )
      }

      /** 预设下拉（自定义样式）：选预设填入输入框，编辑后下拉切到「自定义」。 */
      function PresetField({ label, value, options, onChange, placeholder, rows = 3 }) {
        const matched = (options || []).find((o) => o.value === value)
        // 下拉的 value 必须命中某个 option：预设命中→该预设 value；有内容但不匹配→自定义；空→无。
        const choice = matched ? matched.value : (value ? '__custom__' : '')
        const ddOptions = [
          { value: '', label: '— 无 —' },
          ...(options || []).map((o) => ({ value: o.value, label: o.label })),
          ...(value ? [{ value: '__custom__', label: '自定义' }] : []),
        ]
        return h('div', { className: 'th-field' },
          h('label', null, label),
          h(Dropdown, {
            value: choice, options: ddOptions, placeholder: '— 无 —',
            onChange: (v) => {
              if (v === '__custom__') return
              onChange(v)
            },
          }),
          h('textarea', {
            className: 'th-textarea th-sm', value: value || '',
            onChange: (e) => onChange(e.target.value), placeholder,
            style: { minHeight: rows * 22 + 16 },
          }),
        )
      }

      /** 预设卡片：显示名称+内容预览，可编辑、删除。 */
      function PresetCard({ item, t, onChange, onDelete }) {
        const [editing, setEditing] = useState(false)
        return h('div', { className: 'th-preset-card' },
          h('div', { className: 'th-preset-card-head' },
            editing
              ? h('input', {
                  className: 'th-input', value: item.label || '', placeholder: t('presetName'),
                  onChange: (e) => onChange({ ...item, label: e.target.value }),
                })
              : h('span', { className: 'th-preset-title', title: item.label }, item.label || t('unnamedPreset')),
            h('div', { className: 'th-preset-actions' },
              h('button', { className: 'th-btn', onClick: () => setEditing((v) => !v) }, editing ? t('done') : t('editPreset')),
              h('button', { className: 'th-btn danger', onClick: onDelete }, t('delete')),
            ),
          ),
          editing
            ? h('textarea', {
                className: 'th-textarea', value: item.value || '', placeholder: t('presetContent'),
                style: { minHeight: 120 }, onChange: (e) => onChange({ ...item, value: e.target.value }),
              })
            : h('div', { className: 'th-preset-preview' }, item.value || t('empty')),
        )
      }

      /** 某个分类下的预设列表管理：新建预设按钮 + 卡片网格。 */
      function PresetManager({ items, t, onChange, hint }) {
        const list = Array.isArray(items) ? items : []
        const add = () => onChange([...list, { label: `${t('newPreset')} ${list.length + 1}`, value: '' }])
        const update = (i, item) => onChange(list.map((x, j) => (j === i ? item : x)))
        const remove = (i) => onChange(list.filter((_, j) => j !== i))
        return h('div', { className: 'th-settings-pane' },
          h('div', { className: 'th-preset-head' },
            h('div', { className: 'th-hint', style: { margin: 0 } }, hint || t('presetHint')),
            h('button', { className: 'th-btn primary', onClick: add }, `+ ${t('newPreset')}`),
          ),
          list.length === 0
            ? h('div', { className: 'th-muted' }, t('noPresets'))
            : h('div', { className: 'th-preset-grid' },
                list.map((p, i) => h(PresetCard, {
                  key: i, item: p, t, onChange: (next) => update(i, next), onDelete: () => remove(i),
                })),
              ),
        )
      }

      /** 独立设置页（全局设置）：标签页分类；目前只有「预设」一个标签，四类预设在其中分组展示。改动即自动保存。 */
      function SettingsView({ t, onBack, notify, onSettingsChanged }) {
        const [data, setData] = useState(null)
        const [tab, setTab] = useState('presets')
        const [initDraft, setInitDraft] = useState(null)
        const [saving, setSaving] = useState(false)
        const dataRef = useRef(null)
        const timerRef = useRef(null)
        useEffect(() => {
          api('/settings').then((d) => {
            setData(d); dataRef.current = d
            setInitDraft(d?.settings?.initPromptTemplate || DEFAULT_INIT_TEMPLATE)
          }).catch(() => {
            const empty = { presets: {}, settings: { initPromptTemplate: DEFAULT_INIT_TEMPLATE } }
            setData(empty); dataRef.current = empty; setInitDraft(DEFAULT_INIT_TEMPLATE)
          })
          return () => { if (timerRef.current) clearTimeout(timerRef.current) }
        }, [])
        // 预设变动即自动写盘（防抖 300ms，避免逐字符请求与乱序响应覆盖新编辑）：
        // 用 dataRef 保存最新快照，定时把最新值整体 POST，不用响应回写 UI（本地已是最新）。
        const persist = useCallback(() => {
          if (timerRef.current) clearTimeout(timerRef.current)
          setSaving(true)
          timerRef.current = setTimeout(async () => {
            try { await api('/settings', { method: 'POST', body: dataRef.current }) }
            catch (e) { console.warn('[team-hub] auto-save settings failed:', e?.message); notify?.(t('saveFailed')) }
            finally { setSaving(false) }
          }, 300)
        }, [notify, t])
        const cats = [
          { key: 'identity', label: t('presetIdentity'), hint: t('presetHintIdentity') },
          { key: 'duties', label: t('presetDuties'), hint: t('presetHintDuties') },
          { key: 'savePrompt', label: t('presetSave'), hint: t('presetHintSave') },
          { key: 'restorePrompt', label: t('presetRestore'), hint: t('presetHintRestore') },
        ]
        const setList = (key, list) => {
          const next = { ...(dataRef.current || { presets: {}, settings: {} }),
            presets: { ...(dataRef.current?.presets || {}), [key]: list } }
          dataRef.current = next
          setData(next)   // 立即更新 UI
          persist()       // 防抖写盘
        }
        // 通用设置里的实例化首句模板：编辑即写盘并刷新 initText 使用的缓存。
        const setSetting = (key, value) => {
          const next = { ...(dataRef.current || { presets: {}, settings: {} }),
            settings: { ...(dataRef.current?.settings || {}), [key]: value } }
          dataRef.current = next
          setData(next)
          persist()
          onSettingsChanged?.(next.settings)
        }
        const setInitTemplate = (value) => {
          setInitDraft(value)
          initTemplate = value
          setSetting('initPromptTemplate', value)
        }
        return h('div', { className: 'th-settings' },
          h('div', { className: 'th-settings-head' },
            h('button', { className: 'th-btn', onClick: onBack }, `◀ ${t('backToHome')}`),
            h('span', { className: 'th-title' }, '⚙ ', t('settings')),
            h('span', { className: 'th-spacer' }),
            h('span', { className: 'th-sub' }, saving ? t('saving') : t('autoSaved')),
          ),
          h('div', { className: 'th-settings-body' },
            h('div', { className: 'th-settings-rail' },
              h('button', { className: `th-settings-tab ${tab === 'presets' ? 'on' : ''}`, onClick: () => setTab('presets') }, t('presetTab')),
              h('button', { className: `th-settings-tab ${tab === 'general' ? 'on' : ''}`, onClick: () => setTab('general') }, t('generalTab')),
            ),
            h('div', { className: 'th-settings-content' },
              tab === 'presets'
                ? h('div', null,
                    h('h3', { className: 'th-settings-title' }, t('presetTab')),
                    h('div', { className: 'th-hint' }, t('presetHint')),
                    !data
                      ? h('div', { className: 'th-muted' }, t('loading'))
                      : h('div', { className: 'th-settings-groups' },
                          cats.map((c) => h('div', { key: c.key, className: 'th-settings-group' },
                            h(PresetManager, {
                              items: data.presets?.[c.key], t, hint: c.hint,
                              onChange: (list) => setList(c.key, list),
                            }),
                          )),
                        ),
                  )
                : h('div', null,
                    h('h3', { className: 'th-settings-title' }, t('generalTab')),
                    h('div', { className: 'th-hint' }, t('initTemplateHint')),
                    initDraft === null
                      ? h('div', { className: 'th-muted' }, t('loading'))
                      : h('div', { className: 'th-settings-group' },
                          h('label', { className: 'th-field' },
                            h('label', null, t('initTemplateLabel')),
                            h('textarea', {
                              className: 'th-textarea', value: initDraft,
                              onChange: (e) => setInitTemplate(e.target.value),
                              style: { minHeight: 180 },
                            }),
                          ),
                          h('button', {
                            className: 'th-btn', onClick: () => setInitTemplate(DEFAULT_INIT_TEMPLATE),
                          }, t('resetDefault')),
                          h('div', { className: 'th-setting-block' },
                            h('div', { className: 'th-field-label' }, t('sendDefaultMode')),
                            h('div', { className: 'th-hint' }, t('sendDefaultModeHint')),
                            [['queue', t('sendQueue')], ['steer', t('sendSteer')]].map(([v, label]) => h('button', {
                              key: v,
                              className: `th-btn ${(data?.settings?.sendDefaultMode || 'queue') === v ? 'primary' : ''}`,
                              onClick: () => setSetting('sendDefaultMode', v),
                            }, label)),
                          ),
                          // 审批模式设置项已移除：takeover/mirrorTakeover 在本架构下无法抢占原生审批 UI
                          // 的 waterfall，接管按钮点了无反应（见记忆 7189b80b），审批统一固定为只读镜像。
                          // ask 三策略是独立通道、仍然有效，故保留其设置项。
                          h('div', { className: 'th-setting-block' },
                            h('div', { className: 'th-field-label' }, t('askMode')),
                            h('div', { className: 'th-hint' }, t('askModeHint')),
                            [['mirror', t('approvalMirror')], ['takeover', t('approvalTakeover')], ['mirrorTakeover', t('approvalMirrorTakeover')]].map(([v, label]) => h('button', {
                              key: v,
                              className: `th-btn ${(data?.settings?.askMode || 'mirror') === v ? 'primary' : ''}`,
                              onClick: () => setSetting('askMode', v),
                            }, label)),
                          ),
                          h('div', { className: 'th-setting-block' },
                            h('div', { className: 'th-field-label' }, t('generateAgentModelMode')),
                            h('div', { className: 'th-hint' }, t('generateAgentModelHint')),
                            [['current', t('genModelCurrent')], ['specified', t('genModelSpecified')], ['manual', t('genModelManual')]].map(([v, label]) => h('button', {
                              key: v,
                              className: `th-btn ${(data?.settings?.generateAgentModelMode || 'current') === v ? 'primary' : ''}`,
                              onClick: () => setSetting('generateAgentModelMode', v),
                            }, label)),
                            (data?.settings?.generateAgentModelMode || 'current') === 'specified'
                              ? h('input', {
                                  className: 'th-input', placeholder: 'provider/model',
                                  value: data?.settings?.generateAgentModelSpec || '',
                                  onChange: (e) => setSetting('generateAgentModelSpec', e.target.value),
                                  style: { marginTop: 8 },
                                }) : null,
                          ),
                        ),
                  ),
            ),
          ),
        )
      }

      /** 发消息弹窗：两个不同样式的发送按钮（排队 / 插话），默认策略由设置决定，弹窗内点按钮即按该方式发送。 */
      function Composer({ agent, t, initialMode = 'queue', onClose, onSend }) {
        const [text, setText] = useState('')
        const [mode, setMode] = useState(initialMode)
        const submit = (m) => { if (text.trim()) onSend(text.trim(), m) }
        return h('div', { className: 'th-overlay', onPointerDown: (e) => { if (e.target === e.currentTarget) onClose() } },
          h('div', { className: 'th-modal th-composer-modal' },
            h('div', { className: 'th-composer-head' },
              h('span', { className: 'th-composer-avatar' }, agent.icon || '🤖'),
              h('h3', null, `${t('sendMessage')} · ${agent.name}`),
              h('button', { className: 'th-x', onClick: onClose, title: t('cancel') }, '×'),
            ),
            h('div', { className: 'th-hint', style: { margin: '0 0 10px' } }, t('sendModeHint')),
            h('textarea', {
              className: 'th-cinput th-composer-input', autoFocus: true, value: text,
              onChange: (e) => setText(e.target.value),
              onKeyDown: (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(mode) } },
              placeholder: '写一条消息或任务…（Enter 按当前策略发送，Shift+Enter 换行）',
            }),
            h('div', { className: 'th-composer-actions' },
              h('button', {
                className: `th-send-btn th-send-queue ${mode === 'queue' ? 'preferred' : ''}`,
                disabled: !text.trim(),
                title: t('sendQueue') + '（等对方本轮结束再处理）',
                onClick: () => submit('queue'),
              }, h('span', { className: 'th-send-ico' }, '🕒'), h('span', null, t('sendQueue')),
                mode === 'queue' ? h('span', { className: 'th-send-def' }, t('defaultTag')) : null),
              h('button', {
                className: `th-send-btn th-send-steer ${mode === 'steer' ? 'preferred' : ''}`,
                disabled: !text.trim(),
                title: t('sendSteer') + '（立即打断插入下一步）',
                onClick: () => submit('steer'),
              }, h('span', { className: 'th-send-ico' }, '⚡'), h('span', null, t('sendSteer')),
                mode === 'steer' ? h('span', { className: 'th-send-def' }, t('defaultTag')) : null),
            ),
            h('div', { className: 'th-modal-foot' }, h('span', { className: 'th-hint' }, `${t('defaultTag')}：${mode === 'queue' ? t('sendQueue') : t('sendSteer')}（设置页可改；点另一个按钮即临时改用该方式）`)),
          ),
        )
      }

      /** 刷新实例弹窗：设置保存/恢复进度提示词，把 Agent 换绑到新会话。 */
      function RefreshModal({ agent, t, onClose, onRun }) {
        const [saveText, setSaveText] = useState(agent.savePrompt || t('defaultSavePrompt'))
        const [restoreText, setRestoreText] = useState(agent.restorePrompt || t('defaultRestorePrompt'))
        // 手动刷新不阻塞：点「开始」立即关闭弹窗，刷新转入后台排队执行。
        const submit = () => { onRun({ saveText, restoreText }); onClose() }
        return h('div', { className: 'th-overlay', onPointerDown: (e) => { if (e.target === e.currentTarget) onClose() } },
          h('div', { className: 'th-modal' },
            h('h3', null, `${t('refreshInstance')} · ${agent.name}`),
            h('div', { className: 'th-bind' }, t('refreshHint')),
            h('div', { className: 'th-field' },
              h('label', null, t('savePrompt')),
              h('textarea', { className: 'th-textarea', value: saveText, onChange: (e) => setSaveText(e.target.value) }),
            ),
            h('div', { className: 'th-field' },
              h('label', null, t('restorePrompt')),
              h('textarea', { className: 'th-textarea', value: restoreText, onChange: (e) => setRestoreText(e.target.value) }),
            ),
            h('div', { className: 'th-hint' }, t('refreshBackgroundHint')),
            h('div', { className: 'th-modal-foot' },
              h('button', { className: 'th-btn', onClick: onClose }, t('cancel')),
              h('button', { className: 'th-btn primary', onClick: submit }, t('startRefresh')),
            ),
          ),
        )
      }

      /** 数字格式化（token / 毫秒）。 */
      function fmtNum(n) {
        const v = Number(n) || 0
        return v >= 1_000_000 ? `${(v / 1_000_000).toFixed(1)}M` : v >= 1000 ? `${(v / 1000).toFixed(1)}k` : String(v)
      }
      function fmtMs(ms) {
        const v = Number(ms) || 0
        return v >= 60000 ? `${(v / 60000).toFixed(1)}min` : v >= 1000 ? `${(v / 1000).toFixed(1)}s` : `${Math.round(v)}ms`
      }

      /**
       * 实例信息面板：Agent 全部信息 + 绑定会话信息（会话名/工作区/统计/token/上下文/模型/权限）。
       * 数据经插件 HTTP API 从 Host 投影读取（与会话界面底部同源），模型/权限切换也走 Host 端点。
       */
      function InstanceInfoPanel({ t, agent, workspaces, onClose, notify }) {
        const [info, setInfo] = useState(null)
        const [catalog, setCatalog] = useState(null)
        const [permCatalog, setPermCatalog] = useState(null)
        const [busy, setBusy] = useState('')
        const agentId = agent?.id
        const sid = agent?.sessionId
        const wsTitle = (workspaces || []).find((w) => w.workspaceId === agent?.workspaceId)?.displayTitle
          || (workspaces || []).find((w) => w.workspaceId === agent?.workspaceId)?.title
          || agent?.workspaceId || '—'
        // 全部改走插件自己的 HTTP API（Host 侧 ctx.sessionController / ctx.permissionPresets 冷读），
        // 不依赖客户端 fiber 的 ctx.remote 方法——后者在本插件里不稳定。
        useEffect(() => {
          let alive = true
          const loadInfo = async () => {
            if (!sid) return
            try {
              const d = await api(`/instance-info?id=${encodeURIComponent(agentId)}`)
              if (alive) setInfo(d || null)
            } catch (err) { console.warn('[team-hub] instance info failed:', err?.message) }
          }
          loadInfo()
          const id = setInterval(loadInfo, 5000)
          return () => { alive = false; clearInterval(id) }
        }, [agentId, sid])

        useEffect(() => {
          let alive = true
          if (sid) {
            api('/model-catalog').then((c) => { if (alive) setCatalog(c || null) }).catch(() => {})
          }
          api('/permission-catalog').then((c) => { if (alive) setPermCatalog(c || null) }).catch(() => {})
          return () => { alive = false }
        }, [sid])

        const switchModel = async (m) => {
          if (!sid || !m) return
          setBusy('model')
          try {
            const effort = m.reasoningEffort || m.reasoning?.defaultEffort
            await api('/model-select', { method: 'POST', body: {
              id: agentId, provider: m.provider, model: m.id,
              ...(effort ? { reasoningEffort: effort } : {}),
            } })
            notify?.(`模型已切换为 ${m.name || m.id}`)
            setInfo((x) => x ? { ...x, model: { provider: m.provider, model: m.id } } : x)
          } catch (e) { notify?.(`切换模型失败: ${e.message}`) }
          finally { setBusy('') }
        }
        const switchPerm = async (preset) => {
          if (!sid || !preset) return
          setBusy('perm')
          try {
            await api('/permission-set', { method: 'POST', body: { id: agentId, preset } })
            notify?.(`权限已切换为 ${preset}`)
            setInfo((x) => x ? { ...x, permission: preset } : x)
          } catch (e) { notify?.(`切换权限失败: ${e.message}`) }
          finally { setBusy('') }
        }

        const kv = (label, value) => h('div', { className: 'th-info-kv' },
          h('span', { className: 'th-info-k' }, label),
          h('span', { className: 'th-info-v', title: String(value ?? '') }, value === null || value === undefined || value === '' ? '—' : String(value)),
        )
        const section = (title, children) => h('div', { className: 'th-info-section' },
          h('div', { className: 'th-info-sec-title' }, title), children,
        )
        const st = info?.stats || {}
        const usage = info?.usage || {}
        const ctxInfo = info?.context || {}
        const permOptions = permCatalog?.options || []
        const curModel = info?.model

        return h('div', { className: 'th-overlay', onPointerDown: (e) => { if (e.target === e.currentTarget) onClose() } },
          h('div', { className: 'th-modal th-info-modal' },
            h('div', { className: 'th-form-head' },
              h('span', { className: 'th-info-emoji' }, agent?.icon || '🤖'),
              h('h3', null, `实例信息 · ${agent?.name || 'Agent'}`),
              h('button', { className: 'th-x', onClick: onClose }, '×'),
            ),
            h('div', { className: 'th-info-body' },
              section('Agent 设定',
                kv('图标', agent?.icon), kv('名称', agent?.name),
                kv('身份设定', agent?.identity), kv('职责边界', agent?.duties),
                kv('禁用工具', (agent?.permissions?.denyTools || []).join('、')),
                kv('可写文件', (agent?.permissions?.writeFiles || []).join('、')),
                kv('可读文件', (agent?.permissions?.readFiles || []).join('、')),
                kv('可创建 Agent', agent?.permissions?.canCreateAgent ? '是' : '否'),
                kv('默认权限', agent?.defaultPermission || '继承宿主'),
                kv('上下文上限自动刷新', agent?.contextLimit ? `${agent.contextLimit}%` : '关闭'),
              ),
              section('会话信息',
                kv('绑定会话', sid || '未实例化'),
                kv('会话名称', info?.title || '—'),
                kv('所属工作区', wsTitle),
                kv('会话统计', `${st.turns || 0} 轮 / ${st.steps || 0} 步`),
                kv('模型用时', fmtMs(st.llmMs)),
                kv('工具用时', fmtMs(st.toolMs)),
                kv('首 token 平均', st.ttftSteps ? fmtMs((st.ttftMs || 0) / st.ttftSteps) : '—'),
                kv('输出速度', st.decodeMs ? `${fmtNum((st.decodeTokens || 0) / (st.decodeMs / 1000))} tok/s` : '—'),
              ),
              section('Token 用量',
                kv('总 token', usage.totalTokens !== undefined ? fmtNum(usage.totalTokens) : '—'),
                kv('缓存命中率', usage.cacheHitPercent !== null && usage.cacheHitPercent !== undefined ? `${usage.cacheHitPercent}%` : '—'),
                kv('其中输入', fmtNum(usage.inputTokens)),
                kv('其中输出', fmtNum(usage.outputTokens)),
              ),
              section('上下文已用',
                kv('占用', ctxInfo.window ? `${fmtNum(ctxInfo.used)} / ${fmtNum(ctxInfo.window)}（${ctxInfo.percent}%）` : (ctxInfo.used !== null ? fmtNum(ctxInfo.used) : '—')),
              ),
              !sid ? null : section('当前模型（可切换）',
                h('div', { className: 'th-info-note' }, `当前：${curModel ? `${curModel.provider}/${curModel.model}` : '沿用会话默认'}`),
                h('div', { className: 'th-info-model-list' },
                  (catalog?.groups || []).flatMap((g) => (g.models || []).map((m) => h('button', {
                    key: g.id + '/' + m.id,
                    className: `th-info-opt ${curModel && curModel.provider === g.id && curModel.model === m.id ? 'on' : ''}`,
                    disabled: busy === 'model',
                    onClick: () => switchModel({ provider: g.id, id: m.id, name: m.name, reasoning: m.reasoning }),
                  }, `${g.name} · ${m.name}`))),
                ),
                (catalog?.groups || []).length === 0 ? h('div', { className: 'th-info-note' }, catalog ? '模型目录暂不可用' : '正在加载模型列表…') : null,
              ),
              !sid ? null : section('当前权限（可切换）',
                h('div', { className: 'th-info-note' }, `当前：${info?.permission || '—'}`),
                h('div', { className: 'th-info-model-list' },
                  permOptions.map((o) => h('button', {
                    key: o.value,
                    className: `th-info-opt ${info?.permission === o.value ? 'on' : ''}`,
                    title: o.description || o.name,
                    disabled: busy === 'perm',
                    onClick: () => switchPerm(o.value),
                  }, `${o.name}（${o.value}）`)),
                ),
                permOptions.length === 0 ? h('div', { className: 'th-info-note' }, '权限目录暂不可用') : null,
              ),
            ),
          ),
        )
      }

      /** 会话标题旁的「创建Agent」按钮：自带弹窗状态，portal 到 body 不被标题栏裁剪。 */
      function CreateAgentHeaderButton({ sessionId }) {
        const [open, setOpen] = useState(false)
        const [done, setDone] = useState(false)
        const addIcon = h('svg', {
          width: 13, height: 13, viewBox: '0 0 24 24', fill: 'none',
          stroke: 'currentColor', 'stroke-width': 1.7, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': true,
        },
          h('path', { d: 'M16 19v-1.5a3.5 3.5 0 0 0-3.5-3.5h-5A3.5 3.5 0 0 0 4 17.5V19' }),
          h('circle', { cx: 10, cy: 7.5, r: 3.2 }),
          h('path', { d: 'M18 8v6M15 11h6' }),
        )
        const btn = h('button', {
          type: 'button', className: `th-create-agent-btn ${done ? 'done' : ''}`,
          title: '根据当前会话内容创建一个 Agent',
          onClick: () => { setDone(false); setOpen(true) },
        }, done ? [h('span', null, '✓'), h('span', null, '已创建')] : [addIcon, h('span', null, '创建Agent')])
        if (!open) return btn
        return h('span', null, btn,
          h(CreateAgentModal, {
            sessionId,
            onClose: () => setOpen(false),
            onCreated: () => { setDone(true); setTimeout(() => setDone(false), 3000) },
          }),
        )
      }

      /**
       * 从会话创建 Agent 的弹窗（portal 到 body，避免被会话标题栏 overflow 裁剪）。
       * 动态字段由 LLM 生成，静态字段（模型/提示词/权限）自动取当前会话，可编辑后创建。
       */
      function CreateAgentModal({ sessionId, onClose, onCreated }) {
        const [phase, setPhase] = useState('choose') // choose / generating / review / error
        const [mode, setMode] = useState('current') // current / specified / manual
        const [specified, setSpecified] = useState('')
        const [models, setModels] = useState([])
        const [chosenModel, setChosenModel] = useState(null)
        const [form, setForm] = useState(null)
        const [err, setErr] = useState('')
        // 生成用模型的默认策略来自设置页；设置里选「每次手动选择」则弹窗里默认 manual。
        useEffect(() => {
          api('/settings').then((d) => {
            const s = d?.settings || {}
            const m = ['current', 'specified', 'manual'].includes(s.generateAgentModelMode) ? s.generateAgentModelMode : 'current'
            setMode(m)
            if (s.generateAgentModelSpec) setSpecified(s.generateAgentModelSpec)
          }).catch(() => {})
        }, [])

        const loadModels = useCallback(async () => {
          try {
            const c = await api('/model-catalog')
            const list = []
            for (const g of (c?.groups || [])) {
              for (const m of (g.models || [])) list.push({ provider: g.id, model: m.id, name: `${g.name} · ${m.name}` })
            }
            setModels(list)
            return list
          } catch { return [] }
        }, [])
        useEffect(() => { loadModels() }, [loadModels])

        const generate = async () => {
          let genModel = null
          if (mode === 'current') genModel = null // 交给 Host 用当前会话模型
          else if (mode === 'manual') {
            genModel = chosenModel || null
            if (!genModel) { setErr('请先选择用于生成的模型'); setPhase('error'); return }
          } else {
            const found = models.find((m) => `${m.provider}/${m.model}` === specified)
            if (!found) { setErr('请填写有效的模型，如 provider/model'); setPhase('error'); return }
            genModel = { provider: found.provider, model: found.model }
          }
          setPhase('generating'); setErr('')
          try {
            const agent = await api('/agent-from-session', { method: 'POST', body: {
              sessionId,
              generateModel: genModel,
              model: null, // 建卡时沿用当前会话模型（Host 侧 sessionModelOf 获取）
            } })
            setForm(agent)
            setPhase('review')
          } catch (e) { setErr(e.message || '生成失败'); setPhase('error') }
        }

        const setField = (k, v) => setForm((f) => ({ ...f, [k]: v }))
        const finish = async () => {
          try {
            const saved = await api('/agent', { method: 'POST', body: form })
            onCreated?.(saved)
            onClose()
          } catch (e) { setErr(e.message || '保存失败'); setPhase('error') }
        }

        const body = h('div', { className: 'th-modal th-create-modal' },
          h('div', { className: 'th-form-head' },
            h('h3', null, '从会话创建 Agent'),
            h('button', { className: 'th-x', onClick: onClose }, '×'),
          ),
          h('div', { className: 'th-create-body' },
            phase === 'choose' ? h('div', null,
              h('div', { className: 'th-field-label' }, '生成用的模型'),
              h('div', { className: 'th-hint' }, '大模型将根据当前会话内容生成 Agent 的名称、图标、身份与职责边界。'),
              h('div', { className: 'th-create-modes' },
                [['current', '当前会话模型'], ['specified', '指定模型'], ['manual', '每次手动选择']].map(([v, label]) =>
                  h('button', { key: v, className: `th-btn ${mode === v ? 'primary' : ''}`, onClick: () => setMode(v) }, label)),
              ),
              mode === 'specified' ? h('input', {
                className: 'th-input', placeholder: '如 deepseek/deepseek-chat',
                value: specified, onChange: (e) => setSpecified(e.target.value),
                style: { marginTop: 10 },
              }) : null,
              mode === 'manual' ? h('div', { style: { marginTop: 10 } },
                h(Dropdown, {
                  value: chosenModel ? `${chosenModel.provider}/${chosenModel.model}` : '',
                  placeholder: '选择模型',
                  options: models.map((m) => ({ value: `${m.provider}/${m.model}`, label: m.name })),
                  onChange: (v) => { const f = models.find((m) => `${m.provider}/${m.model}` === v); if (f) setChosenModel(f) },
                }),
              ) : null,
              h('div', { className: 'th-modal-foot' },
                h('button', { className: 'th-btn', onClick: onClose }, '取消'),
                h('button', { className: 'th-btn primary', onClick: generate }, '开始生成'),
              ),
            ) : null,
            phase === 'generating' ? h('div', { className: 'th-create-status' }, '正在根据会话内容生成 Agent 设定…') : null,
            phase === 'error' ? h('div', null,
              h('div', { className: 'th-create-error' }, err || '生成失败'),
              h('div', { className: 'th-modal-foot' },
                h('button', { className: 'th-btn', onClick: onClose }, '关闭'),
                h('button', { className: 'th-btn primary', onClick: generate }, '重试'),
              ),
            ) : null,
            phase === 'review' && form ? h('div', null,
              h('div', { className: 'th-create-review-hint' }, '已生成设定，可修改后创建。模型与权限取自当前会话。'),
              h('div', { className: 'th-form-row' },
                h('div', { className: 'th-field' }, h('label', null, '图标'),
                  h('input', { className: 'th-input', value: form.icon || '', onChange: (e) => setField('icon', e.target.value), style: { maxWidth: 72 } })),
                h('div', { className: 'th-field' }, h('label', null, '名称'),
                  h('input', { className: 'th-input', value: form.name || '', onChange: (e) => setField('name', e.target.value) })),
              ),
              h('div', { className: 'th-field' }, h('label', null, '身份设定'),
                h('textarea', { className: 'th-textarea th-sm', value: form.identity || '', onChange: (e) => setField('identity', e.target.value), style: { minHeight: 60 } })),
              h('div', { className: 'th-field' }, h('label', null, '职责边界'),
                h('textarea', { className: 'th-textarea th-sm', value: form.duties || '', onChange: (e) => setField('duties', e.target.value), style: { minHeight: 80 } })),
              h('div', { className: 'th-info-note' }, `模型：${form.model || '（当前会话模型）'} · 权限：${form.defaultPermission || '（继承宿主）'}`),
              h('div', { className: 'th-modal-foot' },
                h('button', { className: 'th-btn', onClick: onClose }, '取消'),
                h('button', { className: 'th-btn primary', disabled: !form.name?.trim(), onClick: finish }, '创建 Agent'),
              ),
            ) : null,
          ),
        )
        const overlay = h('div', { className: 'th-overlay', style: { zIndex: 3000 }, onPointerDown: (e) => { if (e.target === e.currentTarget) onClose() } }, body)
        return ReactDOM?.createPortal ? ReactDOM.createPortal(overlay, document.body) : overlay
      }

      /* ------- 团队看板：按 contentType 美化渲染 Agent 提交的内容 ------- */
      const PANEL_CSS = `
        *{box-sizing:border-box}body{margin:0;padding:0;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;font-size:13px;color:#1f2430;line-height:1.6;background:#fff}
        /* iframe 文档自身的滚动条：细样式 + 主题色滑块，与宿主面板一致 */
        html{scrollbar-width:thin;scrollbar-color:rgba(120,140,180,.45) transparent}
        html::-webkit-scrollbar{width:6px;height:6px}
        html::-webkit-scrollbar-track{background:transparent}
        html::-webkit-scrollbar-thumb{background:rgba(120,140,180,.45);border-radius:3px}
        html::-webkit-scrollbar-thumb:hover{background:rgba(79,140,255,.75)}
        *{scrollbar-width:thin;scrollbar-color:rgba(120,140,180,.45) transparent}
        *::-webkit-scrollbar{width:6px;height:6px}
        *::-webkit-scrollbar-track{background:transparent}
        *::-webkit-scrollbar-thumb{background:rgba(120,140,180,.45);border-radius:3px}
        .p-wrap{padding:14px 16px}
        .p-card{background:#fff;border:1px solid #e6e8ee;border-radius:12px;box-shadow:0 2px 10px rgba(20,30,60,.05);overflow:hidden}
        .p-head{padding:9px 14px;background:linear-gradient(90deg,#eef4ff,#f7f9ff);border-bottom:1px solid #e3e9f5;font-weight:650;font-size:12.5px;color:#24406e;display:flex;align-items:center;gap:8px}
        .p-badge{font-size:10px;font-weight:600;padding:2px 7px;border-radius:6px;background:#4f8cff;color:#fff;letter-spacing:.3px}
        .p-body{padding:12px 14px}
        pre{margin:0;white-space:pre-wrap;word-break:break-word;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12px;color:#2b3240;background:#f7f9fc;border:1px solid #eceff5;border-radius:8px;padding:10px 12px}
        /* plaintext：带左侧强调线的段落 */
        .p-text{white-space:pre-wrap;word-break:break-word;background:#fbfcff;border-left:3px solid #4f8cff;border-radius:0 8px 8px 0;padding:10px 14px;color:#2b3240}
        .p-text .p-line{min-height:1.2em}
        /* markdown */
        .md h1{font-size:20px;margin:2px 0 10px;padding-bottom:6px;border-bottom:2px solid #eef1f6}
        .md h2{font-size:17px;margin:14px 0 8px;padding-bottom:5px;border-bottom:1px solid #eef1f6}
        .md h3{font-size:15px;margin:12px 0 6px}
        .md p{margin:7px 0}
        .md strong{color:#173a6b}.md em{color:#5b6472}
        .md a{color:#2f6fe0;text-decoration:none}.md a:hover{text-decoration:underline}
        .md code{background:#f0f3f9;border:1px solid #e3e8f2;border-radius:5px;padding:1px 5px;font-family:ui-monospace,Consolas,monospace;font-size:11.5px;color:#b23a63}
        .md pre{background:#1f2430;color:#e8ecf5;border:0;padding:12px;border-radius:8px;margin:9px 0}
        .md pre code{background:none;border:0;color:inherit;padding:0}
        .md blockquote{margin:9px 0;padding:6px 12px;border-left:3px solid #9bb4e0;background:#f6f9ff;color:#4a5568;border-radius:0 6px 6px 0}
        .md ul,.md ol{margin:7px 0;padding-left:22px}.md li{margin:3px 0}
        .md hr{border:0;border-top:1px solid #eceff5;margin:12px 0}
        /* table (csv / md table)：宽表格在 iframe 内横向滚动，不挤压单元格、不撑破面板 */
        table{display:block;max-width:100%;width:max-content;min-width:100%;overflow-x:auto;border-collapse:collapse;font-size:12px;margin:2px 0;scrollbar-width:thin;scrollbar-color:rgba(120,140,180,.45) transparent}
        table::-webkit-scrollbar{height:6px}table::-webkit-scrollbar-track{background:transparent}
        table::-webkit-scrollbar-thumb{background:rgba(120,140,180,.45);border-radius:3px}
        th,td{border:1px solid #e6e9f0;padding:7px 10px;text-align:left;white-space:nowrap}
        th{background:#f2f6fd;color:#24406e;font-weight:650;position:sticky;top:0}
        tr:nth-child(even) td{background:#fafbfe}
        /* list */
        .p-list{list-style:none;margin:0;padding:0}
        .p-list li{display:flex;align-items:flex-start;gap:9px;padding:7px 4px;border-bottom:1px solid #eef1f6}
        .p-list li:last-child{border-bottom:0}
        .p-list .p-idx{flex:0 0 auto;min-width:20px;height:20px;border-radius:6px;background:#eaf1ff;color:#2f6fe0;font-size:11px;font-weight:650;display:flex;align-items:center;justify-content:center;padding:0 5px}
        /* json */
        .p-json{margin:0;font-family:ui-monospace,Consolas,monospace;font-size:12px;line-height:1.55}
        .p-json .k{color:#7b3fa1}.p-json .s{color:#0a7d55}.p-json .n{color:#b45309}.p-json .b{color:#c026d3}.p-json .null{color:#94a3b8}.p-json .punc{color:#64748b}
      `
      // 紧凑版：即时信息区用的小卡片，去掉大 padding 和阴影，提高空间利用率。
      const SPOT_COMPACT_CSS = `
        .p-wrap{padding:4px 6px}
        .p-card{border:0;box-shadow:none;border-radius:0}
        .p-head{padding:3px 6px;font-size:11px;border-radius:5px}
        .p-body{padding:4px 6px}
        .p-text{padding:5px 8px;font-size:11.5px;line-height:1.4}
        .md h1{font-size:14px;margin:2px 0 4px;padding-bottom:3px}.md h2{font-size:13px;margin:5px 0 3px;padding-bottom:2px}.md h3{font-size:12px;margin:4px 0 2px}
        .md p{margin:3px 0}.md ul,.md ol{margin:3px 0;padding-left:16px}.md li{margin:1px 0}
        .md blockquote{margin:4px 0;padding:3px 8px}.md pre{padding:6px 8px;margin:4px 0;font-size:11px}
        table{font-size:11px}th,td{padding:3px 6px}
        pre{padding:6px 8px;font-size:11px}
      `
      const WRAP_HTML = (body, compact = false) => `<!doctype html><html><head><meta charset="utf-8"><style>${PANEL_CSS}${compact ? SPOT_COMPACT_CSS : ''}</style></head><body><div class="p-wrap">${body}</div></body></html>`

      /** 极简 Markdown → HTML（够用的常见语法：标题/粗斜体/行内代码/代码块/引用/列表/链接/分割线/表格）。 */
      function mdToHtml(src) {
        const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        const inline = (s) => esc(s)
          .replace(/`([^`]+)`/g, '<code>$1</code>')
          .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
          .replace(/(^|[^*])\*([^*]+)\*/g, '$1<em>$2</em>')
          .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>')
        const lines = String(src || '').split(/\r?\n/)
        const out = []
        let i = 0, inCode = false, codeBuf = []
        const flushTable = (rows) => {
          if (!rows.length) return ''
          const cells = rows.map((r) => r.split('|').map((c) => c.trim()).filter((_, idx, a) => idx > 0 && idx < a.length - 1))
          const head = cells[0]
          const isSep = (r) => r.every((c) => /^:?-+:?$/.test(c))
          let html = '<table><thead><tr>' + head.map((c) => `<th>${inline(c)}</th>`).join('') + '</tr></thead><tbody>'
          const bodyRows = cells.length > 1 && isSep(cells[1]) ? cells.slice(2) : cells.slice(1)
          for (const r of bodyRows) html += '<tr>' + r.map((c) => `<td>${inline(c)}</td>`).join('') + '</tr>'
          return html + '</tbody></table>'
        }
        while (i < lines.length) {
          const ln = lines[i]
          if (/^```/.test(ln)) { inCode = !inCode; if (!inCode) out.push('<pre><code>' + esc(codeBuf.join('\n')) + '</code></pre>'); codeBuf = []; i++; continue }
          if (inCode) { codeBuf.push(ln); i++; continue }
          if (/^\s*$/.test(ln)) { i++; continue }
          if (/^#{1,3}\s/.test(ln)) { const m = /^(#{1,3})\s+(.*)$/.exec(ln); out.push(`<h${m[1].length}>${inline(m[2])}</h${m[1].length}>`); i++; continue }
          if (/^(---|\*\*\*|___)\s*$/.test(ln)) { out.push('<hr>'); i++; continue }
          if (/^>\s?/.test(ln)) { out.push('<blockquote>' + inline(ln.replace(/^>\s?/, '')) + '</blockquote>'); i++; continue }
          if (/^\s*([-*+]|\d+\.)\s+/.test(ln)) {
            const ordered = /^\s*\d+\.\s+/.test(ln), items = []
            while (i < lines.length && /^\s*([-*+]|\d+\.)\s+/.test(lines[i])) {
              items.push(lines[i].replace(/^\s*([-*+]|\d+\.)\s+/, '')); i++
            }
            out.push(`<${ordered ? 'ol' : 'ul'}>` + items.map((x) => `<li>${inline(x)}</li>`).join('') + `</${ordered ? 'ol' : 'ul'}>`)
            continue
          }
          if (/^\s*\|.*\|\s*$/.test(ln)) {
            const rows = []
            while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) { rows.push(lines[i].trim()); i++ }
            out.push(flushTable(rows)); continue
          }
          out.push('<p>' + inline(ln) + '</p>'); i++
        }
        if (inCode) out.push('<pre><code>' + esc(codeBuf.join('\n')) + '</code></pre>')
        return out.join('')
      }

      /** JSON → 带语法着色的 HTML。 */
      function jsonToHtml(src) {
        let data
        try { data = JSON.parse(src) } catch { return `<pre>${escapeHtml(src)}</pre>` }
        return `<pre class="p-json">${syntaxJson(JSON.stringify(data, null, 2))}</pre>`
      }
      function syntaxJson(text) {
        // 必须在原文上做 token 化再逐段 escapeHtml：先 escape 会把引号变成 &quot;，导致 key/string 正则匹配不到。
        const re = /("(?:\\.|[^"\\])*"\s*:)|("(?:\\.|[^"\\])*")|(\b-?\d+(?:\.\d+)?\b)|(\btrue\b|\bfalse\b)|(\bnull\b)/g
        let out = '', last = 0, m
        while ((m = re.exec(text)) !== null) {
          out += escapeHtml(text.slice(last, m.index))
          const [full, k, s, n, b, z] = m
          if (k) out += `<span class="k">${escapeHtml(k)}</span>`
          else if (s) out += `<span class="s">${escapeHtml(s)}</span>`
          else if (n) out += `<span class="n">${escapeHtml(n)}</span>`
          else if (b) out += `<span class="b">${escapeHtml(b)}</span>`
          else if (z) out += `<span class="null">${escapeHtml(z)}</span>`
          last = m.index + full.length
        }
        return out + escapeHtml(text.slice(last))
      }

      /** CSV → 表格（支持引号内逗号）。 */
      function csvToHtml(src) {
        const parse = (line) => {
          const out = [], re = /("(?:[^"]|"")*"|[^,]*)(,|$)/g
          let m
          while ((m = re.exec(line)) !== null && m[1] !== '' || (m && m[2] === '')) {
            out.push(m[1].startsWith('"') ? m[1].slice(1, -1).replace(/""/g, '"') : m[1])
            if (m[2] === '') break
          }
          return out
        }
        const rows = String(src || '').split(/\r?\n/).filter((l) => l.trim() !== '').map(parse)
        if (!rows.length) return '<pre>（空 CSV）</pre>'
        const head = rows[0]
        let html = '<table><thead><tr>' + head.map((c) => `<th>${escapeHtml(c)}</th>`).join('') + '</tr></thead><tbody>'
        for (const r of rows.slice(1)) html += '<tr>' + head.map((_, i) => `<td>${escapeHtml(r[i] || '')}</td>`).join('') + '</tr>'
        return html + '</tbody></table>'
      }

      /** list → 编号列表。 */
      function listToHtml(src) {
        const items = String(src || '').split(/\r?\n/).map((l) => l.replace(/^\s*([-*+]|\d+[.)])\s+/, '').trim()).filter(Boolean)
        return '<ol class="p-list">' + items.map((x, i) => `<li><span class="p-idx">${i + 1}</span><span>${escapeHtml(x)}</span></li>`).join('') + '</ol>'
      }

      function renderPanelBody(panel) {
        const type = panel.contentType || 'plaintext'
        const content = panel.content || ''
        let inner
        switch (type) {
          case 'markdown': inner = `<div class="md">${mdToHtml(content)}</div>`; break
          case 'html': inner = content; break
          case 'csv': inner = csvToHtml(content); break
          case 'list': inner = listToHtml(content); break
          case 'json': inner = jsonToHtml(content); break
          case 'plaintext':
          default:
            inner = `<div class="p-text">${content.split(/\r?\n/).map((l) => `<div class="p-line">${escapeHtml(l) || '&nbsp;'}</div>`).join('')}</div>`
        }
        const label = ({ plaintext: 'TEXT', markdown: 'MARKDOWN', html: 'HTML', csv: 'CSV', list: 'LIST', json: 'JSON' })[type] || 'TEXT'
        return `<div class="p-card"><div class="p-head"><span class="p-badge">${label}</span><span>${escapeHtml(panel.title || '看板')}</span></div><div class="p-body">${inner}</div></div>`
      }

      function PanelCard({ panel, onClose, onLayout, scale = 1 }) {
        const [pos, setPos] = useState(() => panel.layout || { x: 0, y: 0, width: 460, height: 260 })
        const dragRef = useRef(null)
        const [size, setSize] = useState({ w: pos.width || 460, h: pos.height || 260 })
        // 舞台缩放后，屏幕像素差要除以 scale 才是世界坐标位移。
        const s = scale || 1
        const onPointerDown = (ev) => {
          if (ev.target.closest('.th-panel-resize') || ev.target.closest('button')) return
          dragRef.current = { sx: ev.clientX, sy: ev.clientY, ox: pos.x || 0, oy: pos.y || 0 }
          ev.currentTarget.setPointerCapture?.(ev.pointerId)
        }
        const onPointerMove = (ev) => {
          if (!dragRef.current) return
          const d = dragRef.current
          setPos((p) => ({ ...p, x: d.ox + (ev.clientX - d.sx) / s, y: d.oy + (ev.clientY - d.sy) / s }))
        }
        const onPointerUp = () => {
          if (!dragRef.current) return
          dragRef.current = null
          onLayout?.(panel.id, { ...pos, width: size.w, height: size.h })
        }
        const onResizeDown = (ev) => {
          ev.stopPropagation()
          const start = { x: ev.clientX, y: ev.clientY, w: size.w, h: size.h }
          ev.currentTarget.setPointerCapture?.(ev.pointerId)
          const move = (e) => setSize({ w: Math.max(220, start.w + (e.clientX - start.x) / s), h: Math.max(120, start.h + (e.clientY - start.y) / s) })
          const up = () => {
            window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up)
            onLayout?.(panel.id, { ...pos, width: size.w, height: size.h })
          }
          window.addEventListener('pointermove', move); window.addEventListener('pointerup', up)
        }
        const body = panel.template === 'custom'
          ? (panel.renderCode || `<pre>${escapeHtml(panel.content || '')}</pre>`)
          : renderPanelBody(panel)
        return h('div', {
          className: 'th-panel-card',
          style: { left: pos.x || 0, top: pos.y || 0, width: size.w, height: size.h },
        },
          h('div', { className: 'th-panel-head', onPointerDown, onPointerMove, onPointerUp },
            h('span', null, `${panel.agentName || 'Agent'} · ${panel.title || '看板'}`),
            h('button', { className: 'th-x', title: '关闭（不删除记录）', onClick: () => onClose(panel.id) }, '×'),
          ),
          h('iframe', {
            className: 'th-panel-frame', sandbox: 'allow-scripts', title: panel.title || 'panel',
            srcDoc: WRAP_HTML(body),
          }),
          h('div', { className: 'th-panel-resize', onPointerDown: onResizeDown, title: '拖动调整尺寸' }),
        )
      }

      /** 自定义样式下拉框：完全用 div 渲染，不依赖原生 select。 */
      function Dropdown({ value, options, onChange, placeholder }) {
        const [open, setOpen] = useState(false)
        const ref = useRef(null)
        useEffect(() => {
          if (!open) return
          const close = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false) }
          document.addEventListener('pointerdown', close)
          return () => document.removeEventListener('pointerdown', close)
        }, [open])
        const current = options.find((o) => o.value === value)
        return h('div', { className: 'th-dropdown', ref },
          h('button', {
            type: 'button', className: `th-dropdown-btn ${open ? 'open' : ''}`,
            onClick: () => setOpen((v) => !v),
          },
            h('span', { className: value ? '' : 'th-dd-placeholder' }, current?.label || placeholder || ''),
            h('span', { className: 'th-dd-arrow' }, open ? '▴' : '▾'),
          ),
          open ? h('div', { className: 'th-dropdown-menu' },
            options.map((o) => h('button', {
              type: 'button', key: o.value,
              className: `th-dropdown-item ${o.value === value ? 'on' : ''}`,
              onClick: () => { onChange(o.value); setOpen(false) },
            }, o.label)),
          ) : null,
        )
      }

      /** 看板记录项：点击主体加入展示区；右侧「…」菜单含复制、删除。 */
      function RecordItem({ panel, name, t, onOpen, onCopy, onDelete }) {
        const [menu, setMenu] = useState(false)
        const ref = useRef(null)
        useEffect(() => {
          if (!menu) return
          const close = (e) => { if (ref.current && !ref.current.contains(e.target)) setMenu(false) }
          document.addEventListener('pointerdown', close)
          return () => document.removeEventListener('pointerdown', close)
        }, [menu])
        return h('div', { className: 'th-board-record', ref },
          h('button', { className: 'th-board-rec-main', onClick: onOpen, title: t('addToStage') },
            h('span', { className: 'th-board-rec-title' }, `${name} · ${panel.title || '看板'}`),
            h('span', { className: 'th-board-rec-time' }, new Date(panel.updatedAt || panel.createdAt || Date.now()).toLocaleString()),
            h('span', { className: 'th-board-rec-tpl' }, panel.contentType || panel.template || 'none'),
          ),
          h('button', {
            className: 'th-board-rec-more', title: t('more'),
            onClick: (e) => { e.stopPropagation(); setMenu((v) => !v) },
          }, '⋯'),
          menu ? h('div', { className: 'th-board-rec-menu' },
            h('button', { className: 'th-board-rec-menu-item', onClick: () => { setMenu(false); onCopy() } }, `📋 ${t('copyPanel')}`),
            h('button', {
              className: 'th-board-rec-menu-item danger', onClick: () => { setMenu(false); onDelete() },
            }, `🗑 ${t('deletePanel')}`),
          ) : null,
        )
      }

      /** 团队看板独立界面：顶部标签始终含「看板」+全部 Agent；每页左右两区。 */
      function TeamBoardPanel({ t, agents, onClose, onSettings, refreshKey, notify, autoAddPanel, onAutoAddConsumed }) {
        const [panels, setPanels] = useState([])
        const [tab, setTab] = useState('__all__')
        // 右区展示的记录 id（与左侧列表、筛选分离）；关闭只是隐藏，不删记录。
        const [shown, setShown] = useState({})
        // 「看板」页的筛选条件。
        const [filterAgent, setFilterAgent] = useState('')
        const [filterRecord, setFilterRecord] = useState('')
        const [filterTime, setFilterTime] = useState('all') // all / today / 7d / 30d
        // 展示舞台的缩放与平移（整块看板相对视口）。
        const [stageZoom, setStageZoom] = useState(1)
        const [stagePan, setStagePan] = useState({ x: 0, y: 0 })
        const [stagePanning, setStagePanning] = useState(false)
        const stageRef = useRef(null)
        const stagePanRef = useRef(null)
        const stageZoomRef = useRef(1)
        useEffect(() => { stageZoomRef.current = stageZoom }, [stageZoom])
        // 看板舞台也用自定义鼠标样式，尺寸随 stageZoom 变化，拖拽时变抓取手势。
        useEffect(() => {
          const el = stageRef.current
          if (el) el.style.setProperty('--th-cursor', makeCursor(stageZoom, stagePanning))
        }, [stageZoom, stagePanning, tab])
        const setStageZoomClamped = (v) => setStageZoom(Math.min(2.5, Math.max(0.3, Math.round(v * 10) / 10)))
        // Ctrl+滚轮以鼠标为锚点缩放舞台；普通滚轮平移舞台。
        useEffect(() => {
          const el = stageRef.current
          if (!el) return
          const onWheel = (ev) => {
            ev.preventDefault()
            const rect = el.getBoundingClientRect()
            const mx = ev.clientX - rect.left, my = ev.clientY - rect.top
            if (ev.ctrlKey || ev.metaKey) {
              const old = stageZoomRef.current
              const next = Math.min(2.5, Math.max(0.3, Math.round((old + (ev.deltaY < 0 ? 0.1 : -0.1)) * 10) / 10))
              if (next === old) return
              setStagePan((p) => ({ x: mx - (mx - p.x) / old * next, y: my - (my - p.y) / old * next }))
              setStageZoom(next)
            } else {
              setStagePan((p) => ({ x: p.x - ev.deltaX, y: p.y - ev.deltaY }))
            }
          }
          el.addEventListener('wheel', onWheel, { passive: false })
          return () => el.removeEventListener('wheel', onWheel)
        }, [tab])
        // 拖拽空白处平移舞台；点在卡片上不触发。
        const onStagePointerDown = (ev) => {
          if (ev.button !== 0) return
          if (ev.target.closest('.th-panel-card')) return
          stagePanRef.current = { sx: ev.clientX, sy: ev.clientY, ox: stagePan.x, oy: stagePan.y }
          setStagePanning(true)
        }
        const onStagePointerMove = (ev) => {
          const d = stagePanRef.current
          if (!d) return
          setStagePan({ x: d.ox + ev.clientX - d.sx, y: d.oy + ev.clientY - d.sy })
        }
        const onStagePointerUp = () => { stagePanRef.current = null; setStagePanning(false) }
        const load = useCallback(async () => {
          try {
            const all = (await api('/panels')) || []
            // 卡片即时信息区（agentCard）只显示在卡片上，不进团队看板记录列表。
            setPanels(all.filter((p) => p.location !== 'agentCard'))
          } catch {}
        }, [])
        useEffect(() => { load(); const id = setInterval(load, 5000); return () => clearInterval(id) }, [load])
        useEffect(() => { load() }, [refreshKey, load])
        // 从卡片新提交标题点进来：把该记录自动加入展示区（看板页），并标记已查看。
        useEffect(() => {
          if (!autoAddPanel) return
          const p = panels.find((x) => x.id === autoAddPanel)
          if (!p) return // 等 panels 加载完成
          setTab('__all__')
          setShown((s) => {
            const cur = s['__all__'] || []
            return cur.includes(p.id) ? s : { ...s, ['__all__']: [...cur, p.id] }
          })
          seenPanels.add(p.id); saveSeen(seenPanels)
          onAutoAddConsumed?.()
        }, [autoAddPanel, panels])

        const agentById = useMemo(() => Object.fromEntries((agents || []).map((a) => [a.id, a])), [agents])
        const nameOf = (p) => p.agentName || agentById[p.agentId]?.name || '未知 Agent'
        const byAgent = useMemo(() => {
          const m = new Map()
          for (const p of panels) {
            const k = p.agentId || 'unknown'
            if (!m.has(k)) m.set(k, [])
            m.get(k).push(p)
          }
          return m
        }, [panels])

        // 左区记录列表：看板页=全部（可按 Agent/记录/时间筛选）；Agent 页=该 Agent 的提交。
        const leftList = useMemo(() => {
          if (tab !== '__all__') return byAgent.get(tab) || []
          let list = panels.slice()
          if (filterAgent) list = list.filter((p) => (p.agentId || 'unknown') === filterAgent)
          if (filterRecord) {
            const q = filterRecord.toLowerCase()
            list = list.filter((p) => String(p.title || '').toLowerCase().includes(q)
              || String(p.content || '').toLowerCase().includes(q))
          }
          if (filterTime !== 'all') {
            const now = Date.now()
            const span = filterTime === 'today' ? 86400000 : filterTime === '7d' ? 7 * 86400000 : 30 * 86400000
            list = list.filter((p) => now - (p.updatedAt || p.createdAt || 0) <= span)
          }
          return list.sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0))
        }, [tab, byAgent, panels, filterAgent, filterRecord, filterTime])

        const shownIds = shown[tab] || []
        const shownPanels = shownIds.map((id) => panels.find((p) => p.id === id)).filter(Boolean)
        const addToStage = (id) => {
          // 在看板里查看（加入展示区）也算已查看，卡片右侧未读列表随即移除。
          if (!seenPanels.has(id)) { seenPanels.add(id); saveSeen(seenPanels) }
          setShown((s) => {
            const cur = s[tab] || []
            return cur.includes(id) ? s : { ...s, [tab]: [...cur, id] }
          })
        }
        const closePanel = (id) => setShown((s) => ({ ...s, [tab]: (s[tab] || []).filter((x) => x !== id) }))
        const setLayout = async (id, layout) => {
          try { await api('/panel', { method: 'POST', body: { id, layout } }); load() } catch {}
        }
        const deletePanel = async (id) => {
          try {
            await api('/panel?id=' + encodeURIComponent(id), { method: 'DELETE' })
            setShown((s) => Object.fromEntries(Object.entries(s).map(([k, v]) => [k, v.filter((x) => x !== id)])))
            load()
          } catch {}
        }
        const copyPanel = async (p) => {
          // 完整复制看板内容（含标题、类型、正文与渲染代码）到剪贴板。
          const full = [`# ${p.title || '看板'}`, `Agent: ${nameOf(p)}`, `类型: ${p.contentType || 'plaintext'}`, '', p.content || '']
          if (p.renderCode) full.push('', '--- 渲染代码 ---', p.renderCode)
          const text = full.join('\n')
          try {
            if (navigator?.clipboard?.writeText) await navigator.clipboard.writeText(text)
            else {
              const ta = document.createElement('textarea'); ta.value = text
              document.body.appendChild(ta); ta.select(); document.execCommand?.('copy'); ta.remove()
            }
            notify?.(t('copied'))
          } catch { notify?.(t('copyFailed')) }
        }

        const recordItem = (p) => h(RecordItem, {
          key: p.id, panel: p, name: nameOf(p), t,
          onOpen: () => addToStage(p.id), onCopy: () => copyPanel(p), onDelete: () => deletePanel(p.id),
        })

        const leftPane = tab === '__all__'
          ? h('div', { className: 'th-board-left' },
              h('div', { className: 'th-filter-bar' },
                h(Dropdown, {
                  value: filterAgent, onChange: setFilterAgent, placeholder: t('filterAllAgents'),
                  options: [{ value: '', label: t('filterAllAgents') }, ...(agents || []).map((a) => ({ value: a.id, label: `${a.icon || '🤖'} ${a.name}` }))],
                }),
                h('input', { className: 'th-input', value: filterRecord, onChange: (e) => setFilterRecord(e.target.value), placeholder: t('filterRecord') }),
                h(Dropdown, {
                  value: filterTime, onChange: setFilterTime,
                  options: [
                    { value: 'all', label: t('filterTimeAll') },
                    { value: 'today', label: t('filterToday') },
                    { value: '7d', label: t('filter7d') },
                    { value: '30d', label: t('filter30d') },
                  ],
                }),
              ),
              h('div', { className: 'th-board-records' },
                leftList.length ? leftList.map(recordItem) : h('div', { className: 'th-muted' }, t('noPanels')),
              ),
            )
          : h('div', { className: 'th-board-left' },
              h('div', { className: 'th-board-section-title' }, `${nameOf({ agentId: tab, agentName: agentById[tab]?.name })} · ${t('submissions')}`),
              h('div', { className: 'th-board-records' },
                leftList.length ? leftList.map(recordItem) : h('div', { className: 'th-muted' }, t('noPanels')),
              ),
            )

        return h('div', { className: 'th-board-view' },
          h('div', { className: 'th-board-head' },
            h('button', { className: 'th-btn', onClick: onClose }, `◀ ${t('backToHome')}`),
            h('h3', null, `📋 ${t('teamBoard')}`),
            h('span', { className: 'th-spacer' }),
            h('button', { className: 'th-btn', title: t('settings'), onClick: onSettings }, `⚙ ${t('settings')}`),
          ),
          h('div', { className: 'th-board-tabs' },
            h('button', { className: `th-tab ${tab === '__all__' ? 'on' : ''}`, onClick: () => setTab('__all__') }, t('boardTab')),
            (agents || []).map((a) => h('button', {
              key: a.id, className: `th-tab ${tab === a.id ? 'on' : ''}`, onClick: () => setTab(a.id),
            }, `${a.icon || '🤖'} ${a.name}`)),
          ),
          h('div', { className: 'th-board-columns' },
            leftPane,
            h('div', { className: 'th-board-right' },
              h('div', { className: 'th-stage-toolbar' },
                h('button', { title: t('zoomOut'), onClick: () => setStageZoomClamped(stageZoom - 0.1) }, '−'),
                h('span', null, `${Math.round(stageZoom * 100)}%`),
                h('button', { title: t('zoomIn'), onClick: () => setStageZoomClamped(stageZoom + 0.1) }, '+'),
                h('button', { title: t('resetView'), onClick: () => { setStageZoom(1); setStagePan({ x: 0, y: 0 }) } }, '⟳'),
              ),
              h('div', {
                className: 'th-panel-stage',
                ref: stageRef,
                onPointerDown: onStagePointerDown,
                onPointerMove: onStagePointerMove,
                onPointerUp: onStagePointerUp,
              },
                h('div', {
                  className: 'th-panel-world',
                  style: { transform: `translate(${stagePan.x}px, ${stagePan.y}px) scale(${stageZoom})` },
                },
                  shownPanels.map((p) => h(PanelCard, {
                    key: p.id, panel: p, scale: stageZoom, onClose: closePanel, onLayout: setLayout,
                  })),
                ),
              ),
            ),
          ),
        )
      }

      /** 右侧栏紧凑画布：与中央画布共享同一份看板数据，点击卡片打开对应原生会话。 */
      /** 右侧栏里渲染的是同一个完整画布（拖拽/缩放/气泡/连线俱全），不是列表。 */
      function SidebarCanvas(props) {
        return h(TeamHubPage, { ...props, compact: true })
      }

      /** 工作区画布缩略图：列出有卡片的工作区 + 当前工作区（即使还没有卡片）；缩略图 = 画布等比例卡片微缩图。 */
      function ThumbnailGrid({ workspaces, allBoards, currentId, onPick }) {
        const agentsAll = allBoards?.agents || []
        // 有卡片的工作区 + 当前工作区（保证自己所在画布一定在列表里，哪怕是空的）。
        const withCards = (workspaces || []).filter((ws) =>
          agentsAll.some((a) => a.workspaceId === ws.workspaceId) || ws.workspaceId === currentId)
        if (withCards.length === 0) {
          return h('div', { className: 'th-thumbs' }, h('div', { className: 'th-muted' }, '暂无画布'))
        }
        // 缩略图里每个 Agent 是一张小卡片：图标在上、名称在下居中；字体/图标小，超长省略不溢出。
        const thumbMinis = (agents) => h('div', { className: 'th-thumb-minis' },
          agents.map((a) => h('div', { className: 'th-thumb-mini', title: a.name },
            h('div', { className: 'th-thumb-mini-icon' }, a.icon || '🤖'),
            h('div', { className: 'th-thumb-mini-name' }, a.name || 'Agent'),
          )),
        )
        return h('div', { className: 'th-thumbs' },
          withCards.map((ws) => {
            const agents = (allBoards?.agents || []).filter((a) => a.workspaceId === ws.workspaceId)
            return h('button', {
              className: `th-thumb ${currentId === ws.workspaceId ? 'on' : ''}`,
              key: ws.workspaceId,
              onClick: () => onPick(ws.workspaceId),
              title: ws.displayTitle || ws.title || ws.workspaceId,
            },
              h('div', { className: 'th-thumb-title' },
                h('svg', { width: 13, height: 13, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 2 },
                  h('path', { d: 'M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z' }),
                ),
                ws.displayTitle || ws.title || ws.workspaceId,
              ),
              h('div', { className: 'th-thumb-canvas' },
                agents.length === 0
                  ? h('div', { className: 'th-thumb-empty' }, '空画布')
                  : thumbMinis(agents),
              ),
              h('div', { className: 'th-thumb-meta' }, `${agents.length} 个 Agent · ${(ws.sessionIds || []).length} 个会话`),
            )
          }),
        )
      }

      /* --------------------------------------------------------- 主面板 */
      function pickRecentWorkspace(items, sessionsById) {
        let selected, selectedTime = Number.NEGATIVE_INFINITY
        for (const ws of items || []) {
          let latest = Number.NEGATIVE_INFINITY
          for (const id of ws.sessionIds || []) {
            const s = sessionsById?.[id]
            if (s && typeof s.updatedAt === 'number') latest = Math.max(latest, s.updatedAt)
          }
          if (latest === Number.NEGATIVE_INFINITY) latest = Date.parse(ws.createdAt) || 0
          if (!selected || latest > selectedTime) { selected = ws; selectedTime = latest }
        }
        return selected
      }

      function AgentNode({ agent, ctx, notices, statusMap, active, unreadPanels, cardSpot, spotViewState, onSpotViewState, approvalMode, spotScale, onSpotAnswer, onSpotDismiss, onJudge, onJumpApproval, onPanelClick, onPanelDismiss, ...handlers }) {
        const feed = useAgentFeed(ctx, agent.sessionId)
        return h(AgentCard, { agent, feed, notices, statusMap, active, unreadPanels, cardSpot, spotViewState, onSpotViewState, approvalMode, spotScale, onSpotAnswer, onSpotDismiss, onJudge, onJumpApproval, onPanelClick, onPanelDismiss, ...handlers })
      }

      function TeamHubPage(props) {
        useStyles()
        const ctx = props.ctx
        const t = props.t || ((k) => k)
        const openSession = props.openSession
        // 提前声明：下方 pickedWs / expand 按钮会用到，放在 hook 计算之前避免 TDZ。
        const [selectedWsId, setSelectedWsId] = useState(null)
        const useWorkspaces = props.useWorkspaces
        const useSessions = props.useSessions
        const useSessionStatus = props.useSessionStatus
        const statusMap = useSessionStatus ? useSessionStatus((s) => s) : null
        // 所有 hook 必须无条件调用：下面用普通 JS 从 wsItems 派生，避免 selectedWsId / boundWorkspace
        // 变化时多调或少调 hook（那会触发 React「Rendered more hooks」让画布崩溃、侧栏打不开）。
        const wsItems = useWorkspaces ? useWorkspaces((s) => s.items || []) : []
        const sessionByIds = useSessions ? useSessions((s) => s.byId) : null
        const recentWs = wsItems.length ? pickRecentWorkspace(wsItems, null) : null
        // 右侧栏画布绑定「当前会话所属的工作区」——从哪个会话打开就绑哪个工作区。
        // 该槽是 session 作用域，props.sessionId 就是当前会话；按 sessionIds 反查所属工作区。
        const sidebarSessionId = props.compact ? props.sessionId : undefined
        const sidebarWs = sidebarSessionId
          ? wsItems.find((w) => (w.sessionIds || []).includes(sidebarSessionId))
          : null
        // 左侧栏入口（主面板）默认进入缩略图画布列表；仅「工作区右键 → 在团队中枢打开」直接进该画布。
        // 右侧栏紧凑画布（点卡片气泡打开）保持原逻辑：有工作区上下文就直接显示画布，不显示列表。
        const initialOverview = props.compact
          ? (!sidebarWs && !boundWorkspace)
          : (entryView === 'list')
        const boundWs = boundWorkspace
          ? wsItems.find((w) => w.workspaceId === boundWorkspace)
          : null
        // 侧栏从工作区缩略图进入时，以点选的工作区为准。
        const pickedWs = props.compact && selectedWsId
          ? wsItems.find((w) => w.workspaceId === selectedWsId)
          : null
        const workspace = (props.compact && pickedWs)
          || sidebarWs
          || (boundWorkspace ? boundWs || { workspaceId: boundWorkspace, title: boundWorkspaceTitle }
            : (recentWs && sessionByIds ? pickRecentWorkspace([recentWs], sessionByIds) : recentWs))
        const workspaceId = workspace?.workspaceId
        const workspaceTitle = workspace?.title
        // 所有状态必须先声明，再被下面的 hook/回调引用（否则 TDZ 崩溃、侧栏打不开）。
        const [board, setBoard] = useState(null)
        const [removedAgents, setRemovedAgents] = useState([])
        const [archivedIds, setArchivedIds] = useState([])
        const [archiveReady, setArchiveReady] = useState(false)
        const [error, setError] = useState('')
        const [toast, setToast] = useState('')
        const [form, setForm] = useState(null)
        const [composer, setComposer] = useState(null)
        const [sendDefault, setSendDefault] = useState('queue')
        const [refreshing, setRefreshing] = useState(null)
        const [logAgent, setLogAgent] = useState(undefined) // undefined=不显示, null=全部, 对象=某 Agent
        const [view, setView] = useState('list') // 'list' 首页 | 'canvas' 团队画布 | 'board' 团队看板 | 'settings' 设置页
        const [presets, setPresets] = useState(null)
        const [settings, setSettings] = useState({})
        const [boardKey, setBoardKey] = useState(0)
        const composerRef = useRef(null)
        useEffect(() => { composerRef.current = composer }, [composer])
        const loadSettings = useCallback(async () => {
          try {
            const d = await api('/settings')
            setPresets(d?.presets)
            const s = d?.settings || {}
            setSettings(s)
            const m = ['queue', 'steer'].includes(s.sendDefaultMode) ? s.sendDefaultMode : 'queue'
            setSendDefault(m)
            const c = composerRef.current
            if (c && !c.touched) setComposer({ ...c, mode: m })
          } catch {}
        }, [])
        useEffect(() => { loadSettings() }, [loadSettings])
        const approvalModeRef = useRef(settings.approvalMode || 'mirror')
        useEffect(() => { approvalModeRef.current = settings.approvalMode || 'mirror' }, [settings.approvalMode])
        const askModeRef = useRef(settings.askMode || 'mirror')
        useEffect(() => { askModeRef.current = settings.askMode || 'mirror' }, [settings.askMode])
        const { notices, judgeApproval } = useRemoteNotices(ctx, approvalModeRef, askModeRef)
        const askList = useAskState()
        const permissionCatalog = usePermissionCatalog(ctx)
        const lang = String(navigator?.language || '').toLowerCase().startsWith('zh') ? 'zh' : 'en'
        const [pulses, setPulses] = useState([])
        // 侧栏概览：无绑定工作区时展示缩略图，有绑定则直接进入该工作区画布。
        const [overviewMode, setOverviewMode] = useState(initialOverview)
        const [allBoards, setAllBoards] = useState({})
        // 卡片左侧未查看的看板提交记录（按 agentId 分组）；seenPanels 存在 localStorage。
        const [unreadByAgent, setUnreadByAgent] = useState({})
        // 卡片右侧即时信息：每个 Agent 最新一条 location='agentCard' 提交（新提交覆盖旧内容）。
        const [cardSpotByAgent, setCardSpotByAgent] = useState({})
        // 临时消息区（即时信息）的展开状态按 Agent 持有：卡片「临时消息」按钮可在关闭后重新打开。
        const [spotViewByAgent, setSpotViewByAgent] = useState({})
        // 从卡片新提交标题点进来时要自动加入看板展示区的记录 id。
        const [autoAddPanel, setAutoAddPanel] = useState(null)
        const userNavigatedRef = useRef(false) // 用户是否手动点过缩略图/返回列表
        const [zoom, setZoom] = useState(props.compact ? 0.6 : 1)
        const showCanvas = !overviewMode
        const [pan, setPan] = useState({ x: 60, y: 60 })
        const [panning, setPanning] = useState(false)
        const dragRef = useRef(null)
        const worldRef = useRef(null)
        const canvasRef = useRef(null)
        const zoomRef = useRef(zoom)
        const panRef = useRef(pan)
        useEffect(() => { zoomRef.current = zoom }, [zoom])
        useEffect(() => { panRef.current = pan }, [pan])

        const refresh = useCallback(async () => {
          try {
            const q = workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : ''
            setBoard(await api('/state' + q)); setError('')
          } catch (e) { setError(e.message) }
        }, [workspaceId])
        const refreshRemoved = useCallback(async () => {
          try { setRemovedAgents(workspaceId ? await api('/removed?workspaceId=' + encodeURIComponent(workspaceId)) : []) } catch {}
        }, [workspaceId])
        useEffect(() => { refresh(); refreshRemoved() }, [refresh, refreshRemoved])
        useEffect(() => { if (workspaceId) { refresh(); refreshRemoved() } }, [workspaceId, refresh, refreshRemoved])
        // 轮询看板：Agent 通过 team_hub_send 等工具产生的协作消息不会自动推给面板，
        // 定时拉取是新消息/动画能被监控到的前提。即使「隐藏动态」也继续轮询，
        // 这样重新显示时能看到隐藏期间发生的全部协作，而不是只从显示那一刻开始记录。
        useEffect(() => {
          const id = setInterval(() => { if (workspaceId) refresh() }, 2500)
          return () => clearInterval(id)
        }, [refresh, workspaceId])
        // 概览缩略图：拉整份看板，按工作区分组渲染（主面板与侧栏都需要）。
        const refreshAll = useCallback(async () => {
          try {
            const snap = await api('/state')
            setAllBoards(snap)
            // 每个 Agent 的未查看看板记录（排除已 seen 的、以及 agentCard 即时信息——它直接显示在卡片上，不进提醒列表）。
            const groups = {}
            const spots = {}
            const rawSpots = {}
            for (const p of (snap?.panels || [])) {
              const k = p.agentId || 'unknown'
              if (p.location === 'agentCard') {
                ;(rawSpots[k] || (rawSpots[k] = [])).push(p)
                continue
              }
              if (seenPanels.has(p.id)) continue
              ;(groups[k] || (groups[k] = [])).push(p)
            }
            for (const k of Object.keys(groups)) groups[k].sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0))
            // 内容型（plaintext/markdown 等）共享一个"内容"标签，取最新一条；question/approval 各自独立标签。
            for (const k of Object.keys(rawSpots)) {
              const list = rawSpots[k].slice().sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0))
              const tabs = []
              const content = list.find((p) => ['plaintext', 'markdown', 'html', 'csv', 'list', 'json'].includes(p.contentType))
              if (content) tabs.push({ key: 'content', kind: 'content', panel: content })
              for (const p of list) {
                if (['question', 'approval'].includes(p.contentType)) tabs.push({ key: p.id, kind: p.contentType, panel: p })
              }
              spots[k] = tabs
            }
            setUnreadByAgent(groups)
            setCardSpotByAgent(spots)
          } catch {}
        }, [])
        useEffect(() => { refreshAll() }, [refreshAll])
        useEffect(() => {
          const id = setInterval(refreshAll, 4000)
          return () => clearInterval(id)
        }, [refreshAll])
        // 点击卡片右侧的新提交标题：标记已读 → 切到看板界面 → 自动把该记录加入展示区。
        const markPanelSeen = (p) => {
          seenPanels.add(p.id); saveSeen(seenPanels)
          setUnreadByAgent((g) => {
            const next = { ...g }
            if (next[p.agentId]) next[p.agentId] = next[p.agentId].filter((x) => x.id !== p.id)
            return next
          })
        }
        // 点击标题：标记已读 → 切到看板 → 自动加入展示区。
        const openPanelFromCard = useCallback((p) => {
          markPanelSeen(p)
          setAutoAddPanel(p.id)
          setView('board')
        }, [])
        // 点 ×：仅标记已读消掉提醒，不跳转界面。
        const dismissPanelFromCard = useCallback((p) => { markPanelSeen(p) }, [])

        // 消息传递动画：board 里出现新的 Agent→Agent 沟通时，画一次光点飞行。
        const seenCollabRef = useRef(null) // null=尚未初始化（跳过历史），之后为 id 集合
        // 切换工作区时重置，避免把新工作区的历史消息当成新消息触发动画。
        useEffect(() => { seenCollabRef.current = null }, [workspaceId])
        useEffect(() => {
          if (!board) return
          const msgs = [...(board.messages || [])]
            .filter((m) => m && m.id)
            .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))
          const ids = new Set(msgs.map((m) => m.id))
          if (seenCollabRef.current === null) {
            seenCollabRef.current = ids
            return
          }
          const fresh = msgs.filter((m) => !seenCollabRef.current.has(m.id))
          if (!fresh.length) { seenCollabRef.current = ids; return }
          const agents = board.agents || []
          for (const m of fresh) {
            if (agents.some((a) => a.id === m.to)) {
              setPulses((p) => [...p, { id: 'p-' + m.id, from: m.from, to: m.to }])
              setTimeout(() => setPulses((p) => p.filter((x) => x.id !== 'p-' + m.id)), 1400)
            }
          }
          seenCollabRef.current = ids
        }, [board])

        // 侧栏入口（含从会话打开的侧栏画布）一律以缩略图列表为起点；
        // 只有用户点选缩略图才进入具体画布，不再因会话/工作区异步加载而自动跳出列表。
        // sidebarWsId 保留给「全画布」按钮定位当前会话所属工作区，见下方 workspace 派生。
        // keyed main 槽切换 panel 不会卸载组件：重新进入主面板时按 entryView 复位视图。
        useEffect(() => {
          if (props.compact) return
          const info = ctx?.layout?.panelInfo
          if (!info?.subscribe) return
          const read = () => {
            if (info.getSnapshot().activePanelId === PANEL_ID) {
              setOverviewMode(entryView !== 'canvas')
              userNavigatedRef.current = false
            }
          }
          read()
          return info.subscribe(read)
        }, [ctx, props.compact])

        useEffect(() => {
          const src = ctx?.workspaces?.list
          if (!src) return
          const read = () => {
            const snap = src.getSnapshot()
            if (snap?.phase === 'ready') { setArchivedIds(snap.archivedSessionIds || []); setArchiveReady(true) }
          }
          read()
          const off = src.subscribe(read)
          return () => off?.()
        }, [ctx])
        useEffect(() => {
          if (!archiveReady) return
          for (const a of removedAgents) {
            if (a.sessionId && !archivedIds.includes(a.sessionId)) {
              api('/restore', { method: 'POST', body: { id: a.id } })
                .then(() => { notify(`会话已恢复，Agent「${a.name}」已回到画布`); refresh(); refreshRemoved() })
                .catch(() => {})
            }
          }
        }, [archivedIds, archiveReady, removedAgents])

        const setZoomClamped = useCallback((next) => setZoom(Math.min(2, Math.max(0.4, Math.round(next * 10) / 10))), [])
        // Ctrl+滚轮：以鼠标位置为锚点缩放（无限画布，不受固定边界限制）。
        useEffect(() => {
          const el = canvasRef.current
          if (!el) return
          const onWheel = (ev) => {
            // 临时消息区（卡片即时信息区）内部可滚动：放行滚轮给浏览器原生滚动，
            // 否则会被画布缩放/平移吞掉，导致提问/审批内容滚不动、画布反而滚动。
            if (ev.target?.closest?.('.th-card-spot')) return
            ev.preventDefault()
            const rect = el.getBoundingClientRect()
            const mx = ev.clientX - rect.left, my = ev.clientY - rect.top
            if (ev.ctrlKey || ev.metaKey) {
              const old = zoomRef.current
              const next = Math.min(2, Math.max(0.4, Math.round((old + (ev.deltaY < 0 ? 0.1 : -0.1)) * 10) / 10))
              if (next === old) return
              const p = panRef.current
              // 保持鼠标下的世界坐标不变：world = (mouse - pan)/zoom
              const wx = (mx - p.x) / old, wy = (my - p.y) / old
              setPan({ x: mx - wx * next, y: my - wy * next })
              setZoom(next)
            } else {
              // 普通滚轮也可平移画布
              setPan((cur) => ({ x: cur.x - ev.deltaX, y: cur.y - ev.deltaY }))
            }
          }
          el.addEventListener('wheel', onWheel, { passive: false })
          return () => el.removeEventListener('wheel', onWheel)
          // view 变化（设置页/看板切回画布）会让 canvas 元素重新挂载，需重新绑定。
        }, [showCanvas, view])

        // 拖拽空白处平移画布（改 pan transform）；点在卡片上不触发。
        useEffect(() => {
          const el = canvasRef.current
          if (!el) return
          let drag = null
          const down = (ev) => {
            if (ev.button !== 0) return
            if (ev.target.closest('.th-node')) return // 卡片拖拽交给 onDragStart
            drag = { x: ev.clientX, y: ev.clientY, pan: { ...panRef.current } }
            el.classList.add('th-panning')
            setPanning(true)
          }
          const move = (ev) => {
            if (!drag) return
            const dx = ev.clientX - drag.x, dy = ev.clientY - drag.y
            setPan({ x: drag.pan.x + dx, y: drag.pan.y + dy })
          }
          const up = () => { drag = null; el.classList.remove('th-panning'); setPanning(false) }
          el.addEventListener('pointerdown', down)
          window.addEventListener('pointermove', move)
          window.addEventListener('pointerup', up)
          return () => {
            el.removeEventListener('pointerdown', down)
            window.removeEventListener('pointermove', move)
            window.removeEventListener('pointerup', up)
          }
        }, [showCanvas, view])

        // 鼠标指针始终自定义，尺寸随 zoom 变化；用 CSS 变量覆盖整个画布子树。
        // 关键：从设置页/看板切回画布时 canvas 元素重新挂载，必须把 view 放进依赖，
        // 否则新元素拿不到 --th-cursor，自定义鼠标样式丢失。
        useEffect(() => {
          const el = canvasRef.current
          if (el) el.style.setProperty('--th-cursor', makeCursor(zoom, panning))
        }, [zoom, panning, showCanvas, view])

        const notify = useCallback((msg) => {
          setToast(msg)
          setTimeout(() => setToast((cur) => (cur === msg ? '' : cur)), 2600)
        }, [])
        // 协作动态面板已移除；保留 log 以兼容各流程调用点，现为无操作。
        const log = useCallback((_text) => {}, [])

        const onDragStart = useCallback((e, agent) => {
          if (e.button !== 0) return
          if (!worldRef.current) return
          const head = e.currentTarget
          const node = head.closest('.th-node') || head
          const pointerId = e.pointerId
          const scale = zoomRef.current
          dragRef.current = {
            id: agent.id, startX: e.clientX, startY: e.clientY,
            originX: agent.x, originY: agent.y, x: agent.x, y: agent.y, moved: false, scale,
          }
          try { head.setPointerCapture(pointerId) } catch {}
          try { node.classList.add('dragging-node') } catch {}
          const move = (ev) => {
            const d = dragRef.current
            if (!d) return
            const dx = (ev.clientX - d.startX) / d.scale
            const dy = (ev.clientY - d.startY) / d.scale
            if (Math.abs(dx) + Math.abs(dy) > 3) d.moved = true
            d.x = Math.max(0, d.originX + dx)
            d.y = Math.max(0, d.originY + dy)
            setBoard((b) => b ? { ...b, agents: b.agents.map((a) => a.id === d.id ? { ...a, x: d.x, y: d.y } : a) } : b)
          }
          const up = async () => {
            const d = dragRef.current
            try { head.releasePointerCapture?.(pointerId) } catch {}
            try { node.classList.remove('dragging-node') } catch {}
            window.removeEventListener('pointermove', move)
            window.removeEventListener('pointerup', up)
            dragRef.current = null
            if (!d?.moved) return
            try { await api('/move', { method: 'POST', body: { id: d.id, x: d.x, y: d.y } }) }
            catch (err) { notify(`保存位置失败: ${err.message}`) }
          }
          window.addEventListener('pointermove', move)
          window.addEventListener('pointerup', up)
        }, [notify])

        const saveAgent = async (data) => {
          try {
            await api('/agent', { method: 'POST', body: { ...data, workspaceId: data.workspaceId || workspaceId } })
            setForm(null)
            notify(data.id ? '已保存 Agent 卡片' : '已创建 Agent 卡片，点「实例化」建会话')
            log(`保存卡片 <b>${data.name}</b>`)
            await refresh()
          } catch (e) { notify(`失败: ${e.message}`) }
        }

        const instantiate = async (agent) => {
          const ws = agent.workspaceId || workspaceId
          if (!ws) { notify('未绑定工作区，无法实例化'); return }
          try {
            notify('正在创建会话并发送初始化设定…')
            const sessionId = await ctx.sessions.create({ workspaceId: ws })
            await ctx.sessions.using(sessionId, { source: 'teamHub' }, async (ref) => {
              await ref.ready
              return ref.binding.session.prompt([{ type: 'text', text: initText(agent) }], 'queue', undefined, uuid())
            })
            await renameTeamSession(ctx, sessionId, agent.name)
            if (agent.defaultPermission) {
              await applySessionPermission(ctx, sessionId, agent.defaultPermission)
              log(`<b>${agent.name}</b> 权限已设为 ${agent.defaultPermission}`)
            }
            await api('/agent', { method: 'POST', body: { ...agent, sessionId } })
            log(`<b>${agent.name}</b> 已实例化并绑定会话`)
            notify('已实例化，初始化设定已发送至新会话')
            await refresh()
          } catch (e) { notify(`实例化失败: ${e.message}`) }
        }

        // 手动刷新是后台待处理任务：按 Agent 串行执行，避免同一 Agent 并发刷新互相踩踏；
        // 不阻塞 UI，也不阻塞发消息（刷新期间的消息由宿主 sessionPrompt 暂存）。
        const manualRefreshQueueRef = useRef(new Map()) // agentId -> Promise（链式排队）
        const queueManualRefresh = (agent, params) => {
          if (!agent?.sessionId) { notify('该 Agent 还未实例化'); return }
          const key = agent.id
          const prev = manualRefreshQueueRef.current.get(key) || Promise.resolve()
          const next = prev.catch(() => {}).then(() => runRefresh(agent, params))
          manualRefreshQueueRef.current.set(key, next)
          next.finally(() => {
            if (manualRefreshQueueRef.current.get(key) === next) manualRefreshQueueRef.current.delete(key)
          })
        }

        /** 刷新实例：旧会话发保存进度→等其跑完→读未处理排队消息→归档→建新会话→重发设定→发恢复进度→重发排队消息→重绑。 */
        const runRefresh = async (agent, { saveText, restoreText }) => {
          if (!agent?.sessionId) { notify('该 Agent 还未实例化'); return }
          const oldSid = agent.sessionId
          const ws = agent.workspaceId || workspaceId
          let step = 'start'
          const trace = (s) => { step = s; log(`↳ ${s}`) }
          let holding = false
          try {
            // 0a) 先开启暂存：刷新期间其他 Agent 发给本 Agent 的消息先收集，不推给即将归档的旧会话。
            await api('/refresh-hold', { method: 'POST', body: { sessionId: oldSid } })
            holding = true
            // 0) 先在刷新开始前捕获旧会话里还在排队（未处理）的消息。
            //    必须在发保存提示词 / wait 之前读：saveText 会追加到队列尾部，而 wait 会等到
            //    会话 idle（期间把所有排队消息都消费掉），之后再读就永远是空的。
            trace('读取旧会话排队消息')
            const pending = await pendingQueueTexts(ctx, oldSid)
            if (pending.length) log(`发现 <b>${pending.length}</b> 条排队消息，将转移到新会话`)
            // 1) 旧会话发送保存进度提示词
            trace('发送保存进度提示词')
            notify('正在让旧会话保存进度…')
            if (saveText.trim()) {
              await ctx.sessions.using(oldSid, { source: 'teamHub' }, async (ref) => {
                await ref.ready
                const res = await ref.binding.session.prompt([{ type: 'text', text: saveText.trim() }], 'queue', undefined, uuid())
                if (res && res.ok === false) throw new Error(res.error?.message || '保存提示词发送失败')
              })
              // 2) 等旧会话这一轮跑完（wait 在 idle / input-required / timeout 时返回）
              trace('等待旧会话完成')
              const waitRes = await ctx.remote.session.wait({ sessionId: oldSid, timeoutMs: 60000, maxMessages: 6 })
              if (waitRes && waitRes.ok === false) throw new Error(`等待失败：${waitRes.error?.message || ''}`)
            }
            // 4) 归档旧会话
            trace('归档旧会话')
            await ctx.uiWorkspace?.archiveSession(oldSid, { stopActivity: true })
            log(`<b>${agent.name}</b> 旧会话已归档`)
            // 5) 建新会话
            trace('创建新会话')
            if (!ws) throw new Error('未绑定工作区')
            const newSid = await ctx.sessions.create({ workspaceId: ws })
            await renameTeamSession(ctx, newSid, agent.name)
            notify('新会话已创建，正在恢复进度…')
            // 6) 新会话只发一条初始化消息：Agent 设定 + 职责边界 + 恢复进度提示词（{restore} 占位符合并），
            //    不再单独发第二条恢复提示词。恢复提示词通过 initText 的 restoreText 参数注入模板。
            //    设定必须重发：宿主侧 agent/created 软注入按 sessionId 找卡片，此时卡片还绑着旧会话，
            //    不会命中，所以设定只能靠这里显式发送，否则新会话的 Agent 不知道自己是谁、该做什么。
            await ctx.sessions.using(newSid, { source: 'teamHub' }, async (ref) => {
              await ref.ready
              trace('发送初始化设定（含恢复进度）')
              const initRes = await ref.binding.session.prompt(
                [{ type: 'text', text: initText(agent, restoreText || t('defaultRestorePrompt')) }], 'queue', undefined, uuid())
              if (initRes && initRes.ok === false) throw new Error(initRes.error?.message || '发送初始化设定失败')
              // 6b) 重发旧会话未处理的排队消息（按原顺序，均按 queue 投递，保证顺序确定）。
              if (pending.length) {
                trace(`重发 ${pending.length} 条排队消息`)
                for (const item of pending) {
                  const r = await ref.binding.session.prompt(
                    [{ type: 'text', text: `【刷新前排队消息·已转移】\n${item.text}` }],
                    'queue', undefined, uuid())
                  if (r && r.ok === false) throw new Error(r.error?.message || '重发排队消息失败')
                }
                log(`已重发 <b>${pending.length}</b> 条排队消息到新会话`)
              }
            })
            if (agent.defaultPermission) {
              await applySessionPermission(ctx, newSid, agent.defaultPermission)
              log(`<b>${agent.name}</b> 新会话权限已设为 ${agent.defaultPermission}`)
            }
            // 7) 重绑卡片
            trace('重绑卡片')
            await api('/agent', { method: 'POST', body: { ...agent, sessionId: newSid } })
            // 8) 重放刷新期间暂存的消息：先插话、后排队，同类合并成一条。
            trace('重放刷新期间暂存的消息')
            const replay = await api('/refresh-replay', { method: 'POST', body: { oldSessionId: oldSid, newSessionId: newSid } })
            holding = false
            const replayNote = replay ? `，重放暂存消息 插话${replay.steer}条/排队${replay.queue}条` : ''
            log(`<b>${agent.name}</b> 已刷新实例并恢复进度${pending.length ? `，转移 ${pending.length} 条排队消息` : ''}${replayNote}`)
            notify('刷新实例完成')
            await refresh()
          } catch (e) {
            const msg = `刷新失败（${step}）: ${e?.message || e}`
            log(`<b style="color:var(--dsw-alias-state-error-primary)">${msg}</b>`)
            notify(msg)
          } finally {
            // 若中途失败且未重放：尽量把暂存消息退回旧会话；旧会话可能已归档，失败则取消暂存避免永久收集。
            if (holding) {
              try {
                await api('/refresh-replay', { method: 'POST', body: { oldSessionId: oldSid, newSessionId: oldSid } })
              } catch {
                try { await api('/refresh-hold/cancel', { method: 'POST', body: { sessionId: oldSid } }) } catch {}
              }
            }
          }
        }

        // 上下文上限自动刷新：对设置了 contextLimit（>0）的已实例化 Agent 定时读取
        // contextPressure 占用百分比，达到阈值且当前空闲时自动触发刷新实例（默认关闭）。
        const autoRefreshBusyRef = useRef(new Set())
        const autoRefreshStateRef = useRef({ board, runRefresh, t, notify, log })
        useEffect(() => {
          autoRefreshStateRef.current = { board, runRefresh, t, notify, log }
        }, [board, runRefresh, t, notify, log])
        useEffect(() => {
          const id = setInterval(async () => {
            const { board: b, runRefresh: refreshFn, t: tt, notify: note, log: addLog } = autoRefreshStateRef.current
            const targets = (b?.agents || []).filter((a) => a.sessionId && a.contextLimit > 0)
            for (const a of targets) {
              if (autoRefreshBusyRef.current.has(a.id)) continue
              try {
                const ctxInfo = await api(`/context?id=${encodeURIComponent(a.id)}`)
                if (!ctxInfo || !ctxInfo.percent || ctxInfo.percent < a.contextLimit) continue
                // 会话仍在运行时不打断：等空闲再刷新。
                const state = await api(`/status?id=${encodeURIComponent(a.id)}`)
                if (state && state.running) continue
                autoRefreshBusyRef.current.add(a.id)
                addLog(`<b>${a.name}</b> 上下文 ${ctxInfo.percent}% ≥ ${a.contextLimit}%，自动刷新实例`)
                note(`「${a.name}」上下文已达上限，正在自动刷新实例…`)
                await refreshFn(a, { saveText: a.savePrompt || tt('defaultSavePrompt'), restoreText: a.restorePrompt || tt('defaultRestorePrompt') })
              } catch (err) {
                console.warn('[team-hub] auto refresh failed:', err?.message)
              } finally {
                // 新会话 id 已变化，移除旧 busy 标记；下一轮用新 agent 状态重新评估。
                autoRefreshBusyRef.current.delete(a.id)
              }
            }
          }, 10000)
          return () => clearInterval(id)
        }, [])

        const removeAgent = async (agent) => {
          if (!window.confirm(`移除 Agent「${agent.name}」？\n其会话将被归档；之后在侧边栏恢复该会话，Agent 会自动回到画布。`)) return
          try {
            if (agent.sessionId) await ctx.uiWorkspace?.archiveSession(agent.sessionId, { stopActivity: true })
            await api(`/agent?id=${encodeURIComponent(agent.id)}`, { method: 'DELETE' })
            log(`移除 <b>${agent.name}</b> 并归档会话`)
            notify('已移除并归档会话')
            await refresh(); await refreshRemoved()
          } catch (e) { notify(`移除失败: ${e.message}`) }
        }

        const sendMessage = async (agent, text, mode = 'queue') => {
          setComposer(null)
          try {
            await api('/message', { method: 'POST', body: { from: 'panel', to: agent.id, text, mode } })
            // 动画与动态由 board 消息监控统一触发，避免重复。
            log(`以「${mode === 'steer' ? '插话' : '排队'}」方式发消息 → <b>${agent.name}</b>`)
            notify(`消息已${mode === 'steer' ? '插话' : '排队'}送达`)
            await refresh()
          } catch (e) { notify(`失败: ${e.message}`) }
        }

        const showStatus = async (agent) => {
          try {
            const state = await api(`/status?id=${encodeURIComponent(agent.id)}`)
            notify(state ? `状态：${state.active ? '活跃' : '空闲'} · ${state.running ? '运行中' : '未运行'}` : '状态暂不可用')
          } catch (e) { notify(`失败: ${e.message}`) }
        }

        /** 卡片点击：中央切回原生会话 + 画布缩到右侧栏（彻底复用原生 UI）。 */
        const openInSplit = useCallback((agent) => {
          if (!agent?.sessionId) { notify('请先实例化该 Agent'); return }
          ctx.uiWorkspace?.openSession(agent.sessionId)
          try { sidebarRightSvc?.openTab(TAB_KIND, { params: { sessionId: agent.sessionId } }) }
          catch (err) { console.warn('[team-hub] openTab failed:', err?.message) }
        }, [ctx, notify])

        const agents = board?.agents || []
        const byId = useMemo(() => Object.fromEntries(agents.map((a) => [a.id, a])), [agents])
        // 连线只来自真实沟通记录（每个 from→to 对只取最近一条），不再全连接。
        const links = useMemo(() => {
          const seen = new Map()
          for (const m of [...(board?.messages || [])].reverse()) {
            const key = `${m.from}->${m.to}`
            if (!seen.has(key) && byId[m.from] && byId[m.to]) seen.set(key, { from: byId[m.from], to: byId[m.to] })
          }
          return [...seen.values()]
        }, [board, byId])

        // 设置页是独立界面（非弹窗），占据整个面板；从首页/画布的设置按钮切换进入。
        if (view === 'settings') {
          return h(SettingsView, {
            t, onBack: () => setView('list'), notify,
            onSettingsChanged: (s) => { setSettings(s || {}); if (s && ['queue', 'steer'].includes(s.sendDefaultMode)) setSendDefault(s.sendDefaultMode) },
          })
        }
        // 团队看板作为独立界面（非弹窗），整屏展示；「团队看板」按钮进入/退出。
        if (view === 'board') {
          return h(TeamBoardPanel, {
            t, agents, refreshKey: boardKey, notify,
            autoAddPanel, onAutoAddConsumed: () => setAutoAddPanel(null),
            onClose: () => setView('list'),
            onSettings: () => setView('settings'),
          })
        }

        return h('div', { className: `th-root ${props.compact ? 'th-compact' : ''}` },
          h('div', { className: 'th-bar' },
            // 返回按钮：统一文案「返回」，位置固定在顶部按钮区最左侧。
            !overviewMode
              ? h('button', {
                  className: 'th-btn',
                  title: t('backToHome'),
                  onClick: () => { userNavigatedRef.current = true; setOverviewMode(true); setSelectedWsId(null) },
                }, `◀ ${t('backToHome')}`)
              : null,
            h('span', { className: 'th-title' }, h(HubIcon, { size: 18, active: true }), t('title')),
            h('span', { className: `th-ws-chip ${workspaceId ? 'bound' : ''}`, title: workspaceId || '' },
              h('svg', { width: 13, height: 13, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'aria-hidden': true },
                h('path', { d: 'M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z' }),
              ),
              overviewMode ? t('allWorkspaces') || '全部工作区'
                : (workspaceId ? (workspaceTitle || t('boundWorkspace')) : t('globalWorkspace')),
            ),
            h('span', { className: 'th-sub' }, props.compact ? '' : `${agents.length} 个 Agent`),
            h('span', { className: 'th-spacer' }),
            props.compact ? h('button', {
              className: 'th-btn primary',
              title: t('expandCanvas') || '切回整个画布',
              onClick: () => {
                const ws = wsItems.find((w) => w.workspaceId === (selectedWsId || workspaceId))
                  || (boundWorkspace ? wsItems.find((w) => w.workspaceId === boundWorkspace) : null)
                if (ws) { boundWorkspace = ws.workspaceId; boundWorkspaceTitle = ws.displayTitle || ws.title || '' }
                entryView = 'canvas'
                ctx.layout?.selectPanel?.(PANEL_ID)
              },
            }, `⤢ ${props.compact ? (t('expandCanvasShort') || '全画布') : (t('expandCanvas') || '切回整个画布')}`) : null,
            // 画布专属按钮：缩放 / 隐藏动态 / 团队看板 / 新建 Agent。
            !overviewMode ? h('div', { className: 'th-zoom' },
              h('button', { title: '缩小', onClick: () => setZoomClamped(zoom - 0.1) }, '−'),
              h('span', { title: 'Ctrl+滚轮缩放' }, `${Math.round(zoom * 100)}%`),
              h('button', { title: '放大', onClick: () => setZoomClamped(zoom + 0.1) }, '+'),
              h('button', { title: '重置', onClick: () => setZoomClamped(1) }, '⟳'),
            ) : null,
            !overviewMode && !props.compact ? h('button', { className: 'th-btn primary', onClick: () => setView('board') }, t('teamBoard')) : null,
            !overviewMode && !props.compact ? h('button', { className: 'th-btn', onClick: () => { refresh(); refreshRemoved() } }, t('refresh')) : null,
            !overviewMode && !props.compact ? h('button', { className: 'th-btn primary', onClick: () => setForm({}) }, t('newAgent')) : null,
            // 设置按钮：把界面切换为独立设置页（非弹窗）。
            h('button', { className: 'th-btn', title: t('settings'), onClick: () => setView('settings') }, `⚙ ${t('settings')}`),
          ),
          overviewMode
            ? h(ThumbnailGrid, {
                workspaces: wsItems, allBoards, currentId: workspaceId || sidebarWs?.workspaceId || boundWorkspace,
                onPick: (id) => { userNavigatedRef.current = true; boundWorkspace = id; setSelectedWsId(id); setOverviewMode(false) },
              })
            : h('div', { className: 'th-canvas', ref: canvasRef },
            h('div', { className: 'th-stage' },
              h('div', { className: 'th-world', ref: worldRef, style: { transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})` } },
                h('svg', { className: 'th-links' },
                  links.map(({ from, to }) => {
                    const p = edgePoints(from, to)
                    return h('path', { key: `${from.id}-${to.id}`, className: 'th-link',
                      d: `M ${p.x1} ${p.y1} L ${p.x2} ${p.y2}` })
                  }),
                  pulses.map((pl) => {
                    const to = byId[pl.to]
                    if (!to) return null
                    const from = pl.from ? byId[pl.from] : null
                    const x2 = to.x + CARD_W / 2, y2 = to.y - 22
                    // 起点：Agent→Agent 用来源卡片的上边中点；面板/外部发消息从画布左上角外飞入。
                    const x1 = from ? from.x + CARD_W / 2 : 20
                    const y1 = from ? from.y : 20
                    const cx = (x1 + x2) / 2
                    const cy = Math.min(y1, y2) - 90
                    return h('circle', { key: pl.id, className: 'th-packet', r: 6 },
                      h('animateMotion', { dur: '.9s', fill: 'freeze', path: `M ${x1} ${y1} Q ${cx} ${cy} ${x2} ${y2}` }),
                    )
                  }),
                ),
                agents.map((a) => h(AgentNode, {
                  key: a.id, agent: a, ctx, notices, statusMap,
                  active: !!(props.compact && sidebarSessionId && a.sessionId === sidebarSessionId),
                  spotViewState: spotViewByAgent[a.id] || 'open',
                  onSpotViewState: (v) => setSpotViewByAgent((s) => ({ ...s, [a.id]: v })),
                  unreadPanels: unreadByAgent[a.id] || [],
                  cardSpot: [
                    ...(cardSpotByAgent[a.id] || []),
                    ...askList.filter((x) => x.sid === a.sessionId).map((x) => ({ key: 'ask-' + x.sid, kind: 'ask', questions: x.questions, readOnly: x.readOnly })),
                  ],
                  approvalMode: settings.approvalMode || 'mirror',
                  spotScale: zoom,
                  onSpotAnswer: (panel, answers) => {
                    if (panel && panel.kind === 'ask') { answerAsk(a.sessionId, answers); return }
                    api('/panel/answer', { method: 'POST', body: { id: panel.id, answers } })
                      .then(() => refreshAll()).catch((e) => notify(`回答提交失败: ${e.message}`))
                  },
                  onSpotDismiss: (panel) => {
                    if (panel && panel.kind === 'ask') { answerAsk(a.sessionId, []); return }
                    api('/panel/dismiss', { method: 'POST', body: { id: panel.id } })
                      .then(() => refreshAll()).catch((e) => notify(`跳过失败: ${e.message}`))
                  },
                  onJudge: (outcome, reason, panel) => {
                    // 插件工具审批卡：调用 /panel/judge 发带结果的新消息并移除卡；系统审批不走这里。
                    if (panel && panel.id) {
                      api('/panel/judge', { method: 'POST', body: { id: panel.id, outcome, reason } })
                        .then(() => { notify(outcome === 'allowed-once' ? '已批准，结果已发送给 Agent' : '已拒绝，结果已发送给 Agent'); refreshAll() })
                        .catch((e) => notify(`审批提交失败: ${e.message}`))
                      return
                    }
                    // 兜底：无 panel（旧调用）走原生审批 resolver。
                    judgeApproval(a.sessionId, outcome)
                  },
                  onJumpApproval: () => { if (a.sessionId) { openInSplit(a); notify('已跳到会话，请在对话区完成审批') } },
                  onPanelClick: openPanelFromCard,
                  onPanelDismiss: dismissPanelFromCard,
                  onDragStart,
                  onMessage: (ag) => setComposer({ agent: ag, mode: sendDefault, touched: false }),
                  onOpen: openInSplit,
                  onEdit: (ag) => setForm(ag),
                  onRemove: removeAgent,
                  onStatus: showStatus,
                  onInstantiate: instantiate,
                  onRefresh: (ag) => setRefreshing(ag),
                  onLogs: (ag) => setLogAgent(ag),
                })),
              ),
            ),
          ),
          h('div', { className: `th-toast ${toast ? 'show' : ''}` }, toast),
          error ? h('div', { className: 'th-toast show', style: { color: 'var(--dsw-alias-state-error-primary)' } }, error) : null,
          form !== null ? h(AgentForm, { agent: form.id ? form : null, t, lang, catalog: permissionCatalog, presets, workspaceTitle, onClose: () => setForm(null), onSave: saveAgent }) : null,
          composer ? h(Composer, { agent: composer.agent, t, initialMode: composer.mode || sendDefault, onClose: () => setComposer(null), onSend: (text, mode) => sendMessage(composer.agent, text, mode) }) : null,
          refreshing ? h(RefreshModal, { agent: refreshing, t, onClose: () => setRefreshing(null), onRun: (p) => queueManualRefresh(refreshing, p) }) : null,
          logAgent !== undefined ? h(InstanceInfoPanel, { t, agent: logAgent, workspaces: wsItems, notify, onClose: () => setLogAgent(undefined) }) : null,
        )
      }

      /* --------------------------------------------------------- 注册 */
      const DICT = {
        zh: {
          title: '团队中枢', panel: '团队画布', workspaceAction: '在团队中枢打开', refresh: '刷新', newAgent: '新建 Agent',
          boundWorkspace: '已绑定工作区', globalWorkspace: '全局视图（未绑定工作区）',
          basicTab: '基本设定', refreshTab: '进度提示词', permTab: '权限边界', sessionTab: '会话设置',
          settings: '设置', presetTab: '预设', generalTab: '通用设置', otherTab: '其它', presetHint: '每个预设是一张卡片，可新建、编辑、删除；改动会自动保存。新建/编辑 Agent 时可在下拉框选择并二次编辑。',
          initTemplateLabel: '实例化首句提示词模板', initTemplateHint: 'Agent 实例化/刷新实例时发送的唯一一条初始化消息模板。可用占位符：{name}（Agent 名称）、{identity}（身份）、{duties}（职责）、{permissions}（权限设定）、{restore}（恢复进度提示词，仅刷新实例时注入）。刷新时不再单独发第二条恢复提示词。改动自动保存。',
          resetDefault: '恢复默认模板',
          autoSaved: '改动已自动保存', saving: '正在保存…', saveFailed: '保存失败', loading: '加载中…',
          presetIdentity: '身份设定', presetDuties: '职责边界', presetSave: '保存进度提示词', presetRestore: '恢复进度提示词', settingsOtherHint: '其它设置（预留）。',
          backToHome: '返回', newPreset: '新建预设', editPreset: '编辑', done: '完成', delete: '删除',
          presetName: '预设名称', presetContent: '预设内容', unnamedPreset: '未命名预设', empty: '（空）', noPresets: '暂无预设，点「新建预设」添加。',
          presetHintIdentity: 'Agent 的身份设定预设。', presetHintDuties: 'Agent 的职责边界预设。', presetHintSave: '刷新实例时保存进度用的提示词预设。', presetHintRestore: '刷新实例时恢复进度用的提示词预设。',
          noPanels: '暂无看板内容。Agent 可通过 team_hub_submit_panel 工具提交。',
          boardTab: '看板', submissions: '提交记录', addToStage: '点击添加到展示区', stageEmpty: '从左侧选择记录添加到展示区',
          zoomIn: '放大', zoomOut: '缩小', resetView: '重置视图',
          more: '更多操作', copyPanel: '复制内容', deletePanel: '删除记录', copied: '内容已复制到剪贴板', copyFailed: '复制失败',
          filterAllAgents: '全部 Agent', filterRecord: '按记录内容筛选…', filterTimeAll: '全部时间', filterToday: '今天', filter7d: '近 7 天', filter30d: '近 30 天',
          editAgent: '编辑 Agent', icon: '图标', name: '名称', identity: '身份设定',
          duties: '职责边界', newAgentHint: '将在此工作区创建卡片，再点「实例化」建会话', noWorkspace: '未检测到工作区',
          denyTools: '禁用工具（硬约束）', writeFiles: '可写文件（提示约束）', readFiles: '可读文件（提示约束）',
          cancel: '取消', save: '保存', sendMessage: '发消息 / 派任务',
          sendModeHint: '选择投递方式：「排队」等对方当前这轮跑完再处理；「插话」立即打断并插入当前轮下一步。',
          sendQueue: '排队发送', sendSteer: '插话发送',
          teamBoard: '团队看板', allAgents: '全部 Agent',
          refreshInstance: '刷新实例', refreshHint: '旧会话先按「保存进度提示词」收尾，等运行结束后自动归档；旧会话里还没处理的排队消息会自动转移到新会话；新会话会重新发送 Agent 的设定与职责边界，再发送「恢复进度提示词」。',
          refreshBackgroundHint: '点击「开始刷新」后弹窗会立即关闭，刷新在后台执行，不阻塞你继续发送消息。',
          savePrompt: '保存进度提示词', restorePrompt: '恢复进度提示词',
          defaultSavePrompt: '请总结当前进度与待办，写入你的记忆，方便在新会话中恢复。完成后回复“已保存”。',
          defaultRestorePrompt: '请从记忆中恢复之前的进度与待办，继续工作。',
          startRefresh: '开始刷新', refreshing: '正在刷新…',
          expandCanvas: '切回整个画布',
          allWorkspaces: '全部工作区', expandCanvasShort: '全画布',
          canCreateAgent: '允许该 Agent 创建其他 Agent（硬约束）', canCreateAgentHint: '勾选后该 Agent 才可使用 team_hub_create_agent 工具；未勾选将被系统拦截。',
          defaultPermission: '会话默认权限', inheritPermission: '继承宿主默认', defaultPermissionHint: '新建/刷新该 Agent 的会话时，用宿主原生 /permission 命令设为该权限；与输入框权限选项一致。',
          contextLimit: '上下文上限自动刷新 (%)', contextLimitHint: '0 = 不自动刷新。达到该占用百分比且会话空闲时，自动「保存进度→刷新实例→恢复进度」。',
          defaultTag: '默认', sendDefaultMode: '发消息默认策略', sendDefaultModeHint: '新打开发消息弹窗时默认选中的方式；弹窗里点另一个按钮可临时改用，不改变此默认值。',
          approvalMode: '审批标签页模式', approvalModeHint: 'Agent 卡片右侧即时信息区如何展示系统审批。',
          askMode: '系统提问标签页模式', askModeHint: '系统 ask_user_question 提问如何在即时信息区展示（与审批同样的三种策略）。',
          approvalMirror: '只读镜像 + 跳转', approvalTakeover: '由插件接管审批', approvalMirrorTakeover: '镜像 + 可选接管',
          generateAgentModelMode: '创建 Agent 时生成用模型', generateAgentModelHint: '从会话创建 Agent 时，用哪个模型根据会话内容生成设定。',
          genModelCurrent: '当前会话模型', genModelSpecified: '指定模型', genModelManual: '每次手动选择',
        },
        en: {
          title: 'Team Hub', panel: 'Team canvas', workspaceAction: 'Open in Team Hub', refresh: 'Refresh', newAgent: 'New agent',
          boundWorkspace: 'Bound workspace', globalWorkspace: 'Global view (no workspace)',
          basicTab: 'Basic', refreshTab: 'Progress prompts', permTab: 'Permissions', sessionTab: 'Session',
          settings: 'Settings', presetTab: 'Presets', generalTab: 'General', otherTab: 'Other', presetHint: 'Each preset is a card you can create, edit and delete; changes are saved automatically. Pick one in the agent form dropdown and edit it further.',
          initTemplateLabel: 'Instantiation prompt template', initTemplateHint: 'The only init message sent when an Agent is instantiated or refreshed. Placeholders: {name}, {identity}, {duties}, {permissions}, {restore} (restore-progress text, injected only on refresh). No separate restore message is sent. Changes save automatically.',
          resetDefault: 'Restore default',
          autoSaved: 'Changes saved automatically', saving: 'Saving…', saveFailed: 'Save failed', loading: 'Loading…',
          presetIdentity: 'Identity', presetDuties: 'Responsibilities', presetSave: 'Save-progress prompt', presetRestore: 'Restore-progress prompt', settingsOtherHint: 'Other settings (reserved).',
          backToHome: 'Back', newPreset: 'New preset', editPreset: 'Edit', done: 'Done', delete: 'Delete',
          presetName: 'Preset name', presetContent: 'Preset content', unnamedPreset: 'Untitled preset', empty: '(empty)', noPresets: 'No presets yet. Click "New preset" to add one.',
          presetHintIdentity: 'Identity presets for agents.', presetHintDuties: 'Responsibility presets for agents.', presetHintSave: 'Save-progress prompts used when refreshing an instance.', presetHintRestore: 'Restore-progress prompts used when refreshing an instance.',
          noPanels: 'No panel content yet. Agents can submit via team_hub_submit_panel.',
          boardTab: 'Board', submissions: 'Submissions', addToStage: 'Click to add to stage', stageEmpty: 'Select a record on the left to display it',
          zoomIn: 'Zoom in', zoomOut: 'Zoom out', resetView: 'Reset view',
          more: 'More', copyPanel: 'Copy content', deletePanel: 'Delete record', copied: 'Copied to clipboard', copyFailed: 'Copy failed',
          filterAllAgents: 'All agents', filterRecord: 'Filter by content…', filterTimeAll: 'All time', filterToday: 'Today', filter7d: 'Last 7 days', filter30d: 'Last 30 days',
          editAgent: 'Edit agent', icon: 'Icon', name: 'Name', identity: 'Identity',
          duties: 'Responsibilities', newAgentHint: 'Card will be created here; click Instantiate to bind a session',
          noWorkspace: 'No workspace detected', denyTools: 'Denied tools (hard)', writeFiles: 'Writable files (prompt)', readFiles: 'Readable files (prompt)',
          cancel: 'Cancel', save: 'Save', sendMessage: 'Send message / task',
          sendModeHint: 'Choose delivery: "Queue" waits until the current turn finishes; "Interject" cuts in at the next step of the current turn.',
          sendQueue: 'Queue', sendSteer: 'Interject',
          teamBoard: 'Team board', allAgents: 'All agents',
          refreshInstance: 'Refresh instance', refreshHint: 'The old session wraps up with the save-progress prompt, then is archived; any unprocessed queued messages are transferred to the new session, which re-sends the agent identity and responsibilities, then receives the restore-progress prompt.',
          refreshBackgroundHint: 'The dialog closes immediately after you click Start; refresh runs in the background and does not block you from sending messages.',
          savePrompt: 'Save-progress prompt', restorePrompt: 'Restore-progress prompt',
          defaultSavePrompt: 'Summarize your current progress and TODOs into memory so a new session can resume. Reply "saved" when done.',
          defaultRestorePrompt: 'Resume your previous progress and TODOs from memory, then continue working.',
          startRefresh: 'Start refresh', refreshing: 'Refreshing…',
          expandCanvas: 'Back to full canvas',
          allWorkspaces: 'All workspaces', expandCanvasShort: 'Full canvas',
          canCreateAgent: 'Allow this agent to create other agents (hard constraint)', canCreateAgentHint: 'Only when checked can this agent use the team_hub_create_agent tool; otherwise it is blocked by the system.',
          defaultPermission: 'Default session permission', inheritPermission: 'Inherit host default', defaultPermissionHint: 'When instantiating or refreshing this agent, set the session permission via the native /permission command; options match the composer.',
          contextLimit: 'Auto-refresh at context limit (%)', contextLimitHint: '0 = never. When usage reaches this percent and the session is idle, it saves progress, refreshes the instance, and restores progress.',
          defaultTag: 'Default', sendDefaultMode: 'Default send mode', sendDefaultModeHint: 'Preselected mode when the send dialog opens; clicking the other button overrides it just once.',
          approvalMode: 'Approval tab mode', approvalModeHint: 'How the agent card spot shows system approval requests.',
          askMode: 'System question tab mode', askModeHint: 'How system ask_user_question requests appear in the spot (same three strategies as approval).',
          approvalMirror: 'Read-only + jump', approvalTakeover: 'Plugin takes over', approvalMirrorTakeover: 'Mirror + optional takeover',
          generateAgentModelMode: 'Model for Agent generation', generateAgentModelHint: 'Which model generates the profile when creating an Agent from a session.',
          genModelCurrent: 'Current session model', genModelSpecified: 'Specified model', genModelManual: 'Choose each time',
        },
      }

      function apply(ctx) {
        ensureStyles() // 会话头按钮先于团队面板出现，样式必须尽早注入。
        ctx.effect(() => ctx.locale.register(NS, DICT), 'team-hub: dict')
        const t = ctx.locale.bind(NS)
        const openSession = (id) => { if (id) ctx.uiWorkspace?.openSession(id) }
        // 载入可配置的实例化首句模板；设置页保存后也会刷新这个缓存。
        api('/settings').then((d) => { if (d?.settings?.initPromptTemplate) initTemplate = d.settings.initPromptTemplate }).catch(() => {})

        // 每次离开主面板就把入口默认视图重置为「缩略图列表」；
        // 只有「工作区右键 → 在团队中枢打开」会把 entryView 设为 canvas 后立刻进入。
        try {
          ctx.effect(() => ctx.layout.panelInfo.subscribe(() => {
            if (ctx.layout.panelInfo.getSnapshot().activePanelId !== PANEL_ID) entryView = 'list'
          }), 'team-hub: reset entry view')
        } catch (err) { console.warn('[team-hub] panelInfo subscribe failed:', err?.message) }

        // 侧边栏右栏画布：点击卡片后中央切回原生会话、画布缩到右栏。
        ctx.inject(['sidebarRight'], (svc) => { sidebarRightSvc = svc.get('sidebarRight') })
        ctx.inject(['sidebarRightTabs'], (svc) => {
          try {
            const tabs = svc.get('sidebarRightTabs')
            if (!tabs?.register) return
            svc.effect(() => tabs.register({
              id: TAB_ID, kind: TAB_KIND, priority: 'extension',
              title: () => t('panel'),
              guide: [{ id: 'team-hub', order: 45, title: () => t('panel'), description: () => t('workspaceAction') }],
            }))
          } catch (err) { console.warn('[team-hub] sidebar tab register failed:', err?.message) }
        })
        const Side = (props) => h(SidebarCanvas, { ...props, ctx, t, onOpen: (a) => openSession(a.sessionId) })
        ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({ name: 'sidebar.right.pane.tab', key: TAB_ID }, Side))
        ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({ name: 'sidebar.right.pane.tab.title', key: TAB_ID }, () => h('span', null, t('panel'))))

        const Page = (props) => h(TeamHubPage, { ...props, ctx, t, openSession })
        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_ID, locale: NS }, Page))
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id: PANEL_ID, order: 6, label: () => t('panel'), locale: NS,
        }, HubIcon))
        ctx.slots.inject('contextMenu.icon', () => ctx.slots.register({ name: 'contextMenu.icon', key: 'team-hub.icon' }, () => h(HubIcon, { size: 16 })))

        // 会话标题旁「创建Agent」按钮（session 作用域标题 actions 槽）。
        ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
          name: 'conversation.session.header.actions', id: 'team-hub-create-agent', order: 5, locale: NS,
        }, (props) => h(CreateAgentHeaderButton, { sessionId: props.sessionId })))

        ctx.inject(['contextMenus'], (svc) => {
          try {
            const menus = svc.get('contextMenus')
            if (!menus?.register) return
            svc.effect(() => menus.register({
              id: 'team-hub.open', target: 'workspace', order: 50,
              resolve: ({ workspaceId, displayTitle }) => [{
                id: 'open-team-hub', label: t('workspaceAction'), icon: { key: 'team-hub.icon' },
                run: () => {
                  boundWorkspace = workspaceId
                  boundWorkspaceTitle = displayTitle
                  entryView = 'canvas'
                  ctx.layout?.selectPanel(PANEL_ID)
                },
              }],
            }))
          } catch (err) { console.warn('[team-hub] 工作区菜单注册失败:', err?.message) }
        })
      }

      return { apply, inject: ['slots', 'locale', 'layout', 'uiWorkspace', 'sessions', 'workspaces', 'contextMenus', 'remote', 'remote.session', 'remote.permissionPresets', 'sidebarRight', 'sidebarRightTabs'] }
    },
  })
})()
