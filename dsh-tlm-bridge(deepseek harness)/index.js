/**
 * dsh-tlm-bridge —— 《车万女仆》× DeepSeek Harness 会话桥接插件（宿主半侧）
 *
 * 做两件事：
 *   1. 在 DSH 的「设置 → 插件 → dsh-tlm-bridge」里选择要接通的会话
 *      （同源 API：/dsh-tlm-bridge/api/config）。
 *   2. 监听本机回环端口（默认 127.0.0.1:17870），给 Minecraft 的 tlm_dsh 附加模组收发消息：
 *        GET  /health      桥接状态
 *        GET  /sessions    可接通的会话列表
 *        POST /bind        绑定 / 解绑会话（{ "sessionId": "..." }，空串 = 解绑）
 *        POST /send        往绑定的会话投一条用户消息，等这一轮结束再把回复带回去
 *        GET  /            浏览器里打开的会话选择页（兜底，不依赖 DSH 界面）
 *
 * 投递方式照搬 DSH 内置 schedule / dsh-see-now 的做法：
 *   sessionController.resolveAgent(sessionId) → agent.followup(userMessage) → sessions.flush(agent.session)
 * 回复靠监听 session/event：
 *   user/message（data.id === 我们投出的消息 id）标记本轮开始
 *   assistant/message 收集文字块
 *   turn/end 结束本轮，把最后一段文字回复作为结果
 *
 * 只使用 DSH 的公开服务（ctx.get('sessionController' | 'sessions' | 'webServer')），不 import 任何 @deepseek-ai/* 包。
 */

import { createServer } from 'node:http'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

export const name = 'dsh-tlm-bridge'
export const inject = []

const APP = 'dsh-tlm-bridge'
const VERSION = '0.2.1'
const DEFAULT_PORT = 17870
const DEFAULT_TIMEOUT_MS = 180_000
const MIN_TIMEOUT_MS = 5_000
const MAX_TIMEOUT_MS = 3_600_000
const MAX_BODY_BYTES = 512 * 1024
const MAX_TEXT_CHARS = 16_000
const TOOL_CALL_TIMEOUT_MS = 30_000
const TOOL_POLL_DEFAULT_MS = 15_000
const TOOL_POLL_MIN_MS = 1_000
const TOOL_POLL_MAX_MS = 30_000

const HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
const SETTINGS_DIR = join(HOME, 'dsh-tlm-bridge')
const SETTINGS_FILE = join(SETTINGS_DIR, 'settings.json')
const TOOLS_CACHE_FILE = join(SETTINGS_DIR, 'tools-cache.json')

const LOG_FILE = join(SETTINGS_DIR, 'bridge.log')
let logReady = false

function dbg(msg) {
  try {
    if (!logReady) {
      if (!existsSync(SETTINGS_DIR)) mkdirSync(SETTINGS_DIR, { recursive: true })
      writeFileSync(LOG_FILE, `=== dsh-tlm-bridge ${new Date().toISOString()} ===\n`, 'utf8')
      logReady = true
    }
    writeFileSync(LOG_FILE, `${new Date().toISOString()}  ${msg}\n`, { encoding: 'utf8', flag: 'a' })
  } catch { /* 日志失败不影响功能 */ }
}

const errText = (e) => String(e?.message ?? e ?? 'unknown')

// ───────────────────────────── 设置（settings.json 优先于 cordis config）

function readFileSettings() {
  try {
    if (!existsSync(SETTINGS_FILE)) return {}
    const raw = JSON.parse(readFileSync(SETTINGS_FILE, 'utf8'))
    return raw && typeof raw === 'object' ? raw : {}
  } catch { return {} }
}

function writeFileSettings(patch) {
  try {
    if (!existsSync(SETTINGS_DIR)) mkdirSync(SETTINGS_DIR, { recursive: true })
    const next = { ...readFileSettings(), ...patch }
    for (const k of Object.keys(next)) {
      if (next[k] === undefined) delete next[k]
    }
    writeFileSync(SETTINGS_FILE, JSON.stringify(next, null, 2), 'utf8')
    return true
  } catch (e) {
    dbg(`写设置失败: ${errText(e)}`)
    return false
  }
}

const clampInt = (v, lo, hi, fallback) => {
  const n = Number(v)
  if (!Number.isFinite(n)) return fallback
  const i = Math.trunc(n)
  if (i < lo || i > hi) return fallback
  return i
}

// ───────────────────────────── 小工具

function serviceOf(ctx, name) {
  try {
    if (typeof ctx.get === 'function') {
      const v = ctx.get(name)
      if (v) return v
    }
  } catch { /* 没有 get / 服务未注册 */ }
  try { return ctx[name] ?? null } catch { return null }
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

function sendHtml(res, status, html) {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(html),
  })
  res.end(html)
}

function readBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (c) => {
      size += c.length
      if (size > limit) { reject(new Error('body too large')); req.destroy(); return }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', (e) => reject(e))
  })
}

const escapeHtml = (s) => String(s ?? '')
  .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;').replaceAll("'", '&#39;')

function fmtTime(ms) {
  if (!ms || ms <= 0) return '—'
  try { return new Date(ms).toLocaleString('zh-CN', { hour12: false }) } catch { return '—' }
}

// ───────────────────────────── 插件

export function apply(ctx, config = {}) {
  dbg(`apply() 进入 | config=${JSON.stringify(config)}`)

  let disposed = false
  const timers = new Set()

  /** 生效设置 = 默认 ← cordis config ← settings.json（后者优先，设置页写它）。 */
  function settings() {
    const file = readFileSettings()
    const pick = (key, fallback) => (file[key] !== undefined ? file[key] : (config[key] !== undefined ? config[key] : fallback))
    let port = Number(pick('port', DEFAULT_PORT))
    if (!Number.isInteger(port) || port < 0 || port > 65535) port = DEFAULT_PORT
    const replyTimeoutMs = clampInt(pick('replyTimeoutMs', DEFAULT_TIMEOUT_MS), MIN_TIMEOUT_MS, MAX_TIMEOUT_MS, DEFAULT_TIMEOUT_MS)
    return {
      sessionId: String(pick('sessionId', '') ?? '').trim(),
      sessionTitle: String(file.sessionTitle ?? ''),
      port,
      prefix: String(pick('prefix', '') ?? ''),
      replyTimeoutMs,
      toolsEnabled: pick('toolsEnabled', false) === true,
    }
  }

  // ───────────────────────────── 会话列表

  async function listSessions() {
    const sc = serviceOf(ctx, 'sessionController')
    if (!sc?.list) return { error: 'sessionController 服务未就绪' }
    const ac = new AbortController()
    const t = setTimeout(() => ac.abort(), 15_000)
    t.unref?.()
    try {
      const resValue = await sc.list({}, ac.signal)
      const items = Array.isArray(resValue?.items) ? resValue.items : []
      return {
        items: items.map((s) => ({
          sessionId: String(s.sessionId ?? ''),
          title: typeof s.projections?.values?.title === 'string' ? s.projections.values.title : '',
          updatedAt: Number(s.updatedAt ?? 0),
          running: s.running === true,
          blank: s.blank === true,
          agentAvailable: s.agentAvailable === true,
          origin: s.origin ?? '',
          parentSessionId: s.parentSessionId ?? '',
          cwd: s.cwd ?? '',
        })),
      }
    } catch (e) {
      return { error: `读取会话列表失败：${errText(e)}` }
    } finally {
      clearTimeout(t)
    }
  }

  /** 供选择器展示：过滤掉空会话与子代理会话，按最近活动排序。 */
  function pickableSessions(items) {
    return items
      .filter((s) => s.sessionId && !s.blank && s.origin !== 'subagent' && !s.parentSessionId)
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
  }

  // ───────────────────────────── 等待回复的请求

  /** messageId -> waiter */
  const waiters = new Map()
  /** sessionId -> 当前正在回复我们的 waiter */
  const activeBySession = new Map()

  let lastSendAt = 0
  let lastResult = '—'
  let lastIncoming = null
  let sendCount = 0

  function finishWaiter(waiter, result) {
    if (!waiter || waiter.done) return
    waiter.done = true
    if (waiter.timer) {
      clearTimeout(waiter.timer)
      timers.delete(waiter.timer)
    }
    waiters.delete(waiter.id)
    if (activeBySession.get(waiter.sessionId) === waiter) activeBySession.delete(waiter.sessionId)
    try { waiter.resolve(result) } catch { /* ignore */ }
  }

  function onSessionEvent(session, event) {
    try {
      if (disposed || !event) return
      const sid = session?.header?.id ?? session?.id
      if (!sid) return
      const type = event.type
      const data = event.data ?? {}

      if (type === 'user/message') {
        const id = data?.id
        if (!id) return
        const w = waiters.get(id)
        if (w && !w.done && w.sessionId === sid) {
          w.active = true
          w.startedAt = Date.now()
          activeBySession.set(sid, w)
        }
        return
      }

      if (type === 'assistant/message') {
        const w = activeBySession.get(sid)
        if (!w || w.done) return
        const blocks = data?.message?.content
        if (!Array.isArray(blocks)) return
        const text = blocks
          .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
          .map((b) => b.text)
          .join('')
          .trim()
        if (text) {
          w.texts.push(text)
          w.lastText = text
        }
        return
      }

      if (type === 'turn/end') {
        const w = activeBySession.get(sid)
        if (!w || w.done) return
        activeBySession.delete(sid)
        const reason = data?.reason ?? {}
        const kind = String(reason?.kind ?? 'unknown')
        if (kind === 'error') {
          const emsg = reason?.error?.message ?? reason?.error ?? '模型回合出错'
          finishWaiter(w, {
            status: 502,
            body: { ok: false, code: 'turn_error', error: String(emsg), turnReason: kind, sessionId: sid },
          })
          return
        }
        const answer = (w.lastText || w.texts.join('\n')).trim()
        if (!answer) {
          finishWaiter(w, {
            status: 502,
            body: {
              ok: false, code: 'empty_reply', turnReason: kind, sessionId: sid,
              error: `会话结束了本轮（${kind}），但没有产生文字回复`,
            },
          })
          return
        }
        finishWaiter(w, {
          status: 200,
          body: {
            ok: true, text: answer, sessionId: sid, turnReason: kind,
            title: settings().sessionTitle || '',
            elapsedMs: Date.now() - (w.startedAt || w.createdAt),
          },
        })
        return
      }
    } catch (e) {
      dbg(`onSessionEvent 处理失败: ${errText(e)}`)
    }
  }

  if (typeof ctx.on === 'function') {
    try {
      ctx.on('session/event', onSessionEvent)
    } catch (e) {
      dbg(`订阅 session/event 失败: ${errText(e)}`)
    }
  }

  // ───────────────────────────── 车万女仆函数（工具）

  /** 模组最近一次 /send 带来的工具目录：{ hash, tools: [{name, description, parameters}], prompt, updatedAt } */
  let toolCatalog = null
  const toolDisposers = []
  let promptDisposer = null
  let registeredHash = ''
  let toolsError = ''
  let toolsRegisteredAt = 0

  function loadToolCatalogCache() {
    try {
      if (!existsSync(TOOLS_CACHE_FILE)) return
      const raw = JSON.parse(readFileSync(TOOLS_CACHE_FILE, 'utf8'))
      if (raw && Array.isArray(raw.tools) && typeof raw.hash === 'string') {
        toolCatalog = { hash: raw.hash, tools: raw.tools, prompt: String(raw.prompt ?? ''), updatedAt: Number(raw.updatedAt ?? 0) }
      }
    } catch { /* 缓存损坏忽略 */ }
  }

  function saveToolCatalogCache() {
    try {
      if (!existsSync(SETTINGS_DIR)) mkdirSync(SETTINGS_DIR, { recursive: true })
      writeFileSync(TOOLS_CACHE_FILE, JSON.stringify(toolCatalog), 'utf8')
    } catch (e) {
      dbg(`写工具缓存失败: ${errText(e)}`)
    }
  }

  function acceptToolCatalog(body) {
    if (!Array.isArray(body?.tools)) return
    const tools = []
    for (const t of body.tools) {
      if (!t || typeof t.name !== 'string' || typeof t.description !== 'string') continue
      if (!t.parameters || typeof t.parameters !== 'object') continue
      tools.push({ name: t.name, description: t.description, parameters: t.parameters })
    }
    if (!tools.length) return
    const prompt = typeof body.prompt === 'string' ? body.prompt : ''
    const hash = createHash('sha1').update(JSON.stringify({ tools, prompt })).digest('hex')
    if (toolCatalog && toolCatalog.hash === hash) return
    toolCatalog = { hash, tools, prompt, updatedAt: Date.now() }
    saveToolCatalogCache()
    dbg(`收到车万女仆工具目录：${tools.length} 个工具，提示词 ${prompt.length} 字`)
    if (settings().toolsEnabled) registerMaidTools()
  }

  function unregisterMaidTools() {
    while (toolDisposers.length) {
      const dispose = toolDisposers.pop()
      try { dispose() } catch (e) { dbg(`注销工具失败: ${errText(e)}`) }
    }
    if (promptDisposer) {
      try { promptDisposer() } catch (e) { dbg(`移除提示词段失败: ${errText(e)}`) }
      promptDisposer = null
    }
    registeredHash = ''
  }

  function registerMaidTools() {
    toolsError = ''
    const s = settings()
    if (!s.toolsEnabled) {
      unregisterMaidTools()
      return
    }
    if (!toolCatalog || !toolCatalog.tools.length) {
      toolsError = '还没有收到车万女仆的工具目录（先在游戏里发一条消息）'
      return
    }
    const toolsSvc = serviceOf(ctx, 'tools')
    const promptSvc = serviceOf(ctx, 'systemPrompt')
    if (!toolsSvc || typeof toolsSvc.register !== 'function') {
      toolsError = 'dsh 的 tools 服务未就绪'
      return
    }
    if (registeredHash === toolCatalog.hash && toolDisposers.length) return
    unregisterMaidTools()
    for (const t of toolCatalog.tools) {
      try {
        const dispose = toolsSvc.register({
          name: t.name,
          description: t.description,
          parameters: t.parameters,
          output: {
            schema: { type: 'string' },
            render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
          },
          execute: (args, exec) => callMinecraftTool(t.name, args, exec),
        })
        if (typeof dispose === 'function') toolDisposers.push(dispose)
      } catch (e) {
        toolsError = `注册工具 ${t.name} 失败：${errText(e)}`
        dbg(toolsError)
      }
    }
    if (promptSvc && typeof promptSvc.section === 'function' && toolCatalog.prompt) {
      try {
        const dispose = promptSvc.section({
          name: 'tlm:maid-tools',
          order: 500,
          text: toolCatalog.prompt,
          interpolate: false,
        })
        if (typeof dispose === 'function') promptDisposer = dispose
      } catch (e) {
        toolsError = `注入函数提示词失败：${errText(e)}`
        dbg(toolsError)
      }
    }
    registeredHash = toolCatalog.hash
    toolsRegisteredAt = Date.now()
    dbg(`已注册车万女仆工具 ${toolDisposers.length} 个，提示词段${promptDisposer ? '已' : '未'}注入`)
  }

  /** 等待模组来取的工具调用（长轮询） */
  const toolPollers = new Set()
  /** 模组已取走、等待回传结果的调用：id -> { id, name, resolve, reject, timer } */
  const pendingToolCalls = new Map()
  let toolCallSeq = 0

  function notifyToolPollers() {
    while (toolPollers.size && pendingToolCalls.size) {
      let picked = null
      for (const item of pendingToolCalls.values()) {
        if (!item.picked) { picked = item; break }
      }
      if (!picked) return
      const poller = toolPollers.values().next().value
      toolPollers.delete(poller)
      picked.picked = true
      poller.resolve({ id: picked.id, name: picked.name, arguments: picked.arguments })
    }
  }

  function callMinecraftTool(name, args, exec) {
    if (!settings().toolsEnabled) return Promise.reject(new Error('车万女仆函数未启用'))
    if (!settings().sessionId) return Promise.reject(new Error('尚未绑定 DeepSeek Harness 会话'))
    if (waiters.size === 0) {
      return Promise.reject(new Error('当前没有来自 Minecraft 的车万女仆对话，游戏内工具暂时不可用'))
    }
    if (exec?.signal?.aborted) return Promise.reject(new Error('aborted'))
    const id = `tc-${++toolCallSeq}-${randomUUID().slice(0, 8)}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingToolCalls.delete(id)
        reject(new Error(`调用车万女仆工具 ${name} 超时（Minecraft 端未响应）`))
      }, TOOL_CALL_TIMEOUT_MS)
      timer.unref?.()
      pendingToolCalls.set(id, {
        id, name,
        arguments: args && typeof args === 'object' ? args : {},
        picked: false, resolve, reject, timer,
      })
      try {
        exec?.signal?.addEventListener('abort', () => {
          const item = pendingToolCalls.get(id)
          if (!item) return
          pendingToolCalls.delete(id)
          clearTimeout(item.timer)
          reject(new Error('aborted'))
        }, { once: true })
      } catch { /* ignore */ }
      notifyToolPollers()
    })
  }

  function handleToolPoll(timeoutMs) {
    if (pendingToolCalls.size) {
      for (const item of pendingToolCalls.values()) {
        if (!item.picked) {
          item.picked = true
          return Promise.resolve({ id: item.id, name: item.name, arguments: item.arguments })
        }
      }
    }
    const rawWait = Number(timeoutMs)
    const wait = Number.isFinite(rawWait)
      ? Math.min(TOOL_POLL_MAX_MS, Math.max(TOOL_POLL_MIN_MS, Math.trunc(rawWait)))
      : TOOL_POLL_DEFAULT_MS
    return new Promise((resolve) => {
      let done = false
      const poller = {
        resolve: (call) => {
          if (done) return
          done = true
          clearTimeout(timer)
          resolve(call)
        },
      }
      const timer = setTimeout(() => {
        toolPollers.delete(poller)
        if (!done) { done = true; resolve(null) }
      }, wait)
      timer.unref?.()
      toolPollers.add(poller)
    })
  }

  function handleToolResult(body) {
    const id = String(body?.id ?? '')
    const item = pendingToolCalls.get(id)
    if (!item) return false
    pendingToolCalls.delete(id)
    clearTimeout(item.timer)
    if (body.ok === true) {
      item.resolve(String(body.result ?? ''))
    } else {
      item.reject(new Error(String(body.error ?? '车万女仆工具执行失败')))
    }
    return true
  }

  function toolStatusPayload() {
    return {
      toolsEnabled: settings().toolsEnabled,
      toolsRegistered: toolDisposers.length,
      toolsCatalog: toolCatalog ? toolCatalog.tools.length : 0,
      toolsPromptChars: toolCatalog ? (toolCatalog.prompt || '').length : 0,
      toolsError,
      toolsRegisteredAt,
      pendingToolCalls: pendingToolCalls.size,
    }
  }

  function renderPromptText(s, meta, text) {
    const tpl = s.prefix && s.prefix.trim() ? s.prefix : ''
    if (!tpl) return text
    const filled = tpl
      .replaceAll('{maid}', meta.maid || '女仆')
      .replaceAll('{player}', meta.player || '玩家')
      .replaceAll('{text}', text)
    if (tpl.includes('{text}')) return filled
    return `${filled} ${text}`
  }

  /**
   * 往绑定会话投一条消息，并等本轮结束。
   * @returns {Promise<{status:number, body:object}>}
   */
  async function sendToBoundSession({ text, maid, player, timeoutMs, context, tools, prompt }) {
    const s = settings()
    if (!s.sessionId) {
      return {
        status: 409,
        body: {
          ok: false, code: 'no_session',
          error: '尚未选择要接通的会话：请在 DeepSeek Harness 的「设置 → 插件 → dsh-tlm-bridge」里选择会话',
        },
      }
    }
    const sc = serviceOf(ctx, 'sessionController')
    if (!sc?.resolveAgent) {
      return { status: 503, body: { ok: false, code: 'no_service', error: 'DeepSeek Harness 的 sessionController 服务尚未就绪' } }
    }
    const clean = String(text ?? '').trim()
    if (!clean) return { status: 400, body: { ok: false, code: 'empty_text', error: '消息内容为空' } }
    if (clean.length > MAX_TEXT_CHARS) {
      return { status: 413, body: { ok: false, code: 'text_too_long', error: `消息过长（上限 ${MAX_TEXT_CHARS} 字）` } }
    }
    // 模组每次 /send 都会带上工具目录与函数提示词；是否启用由 dsh 端开关决定
    if (Array.isArray(tools)) acceptToolCatalog({ tools, prompt })
    const toolsOn = settings().toolsEnabled
    if (toolsOn && toolCatalog && toolDisposers.length === 0) registerMaidTools()
    // 开启函数时把 <context> 快照一起发给会话（函数提示词里约定了用户消息带 <context>）
    const contextText = typeof context === 'string' ? context.trim() : ''
    const bodyText = toolsOn && contextText ? contextText : clean
    const finalText = renderPromptText(s, { maid, player }, bodyText)
    for (const w of waiters.values()) {
      if (w.sessionId === s.sessionId && !w.done) {
        return {
          status: 409,
          body: {
            ok: false, code: 'busy', sessionId: s.sessionId,
            error: '这个会话正在处理上一条消息，请等它回复完再发',
          },
        }
      }
    }
    const message = {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: finalText }],
      source: { kind: 'tlm-dsh-bridge' },
    }

    let resolved
    try {
      resolved = await sc.resolveAgent(s.sessionId)
    } catch (e) {
      return { status: 502, body: { ok: false, code: 'resolve_failed', error: `无法打开会话：${errText(e)}` } }
    }
    const agent = resolved?.agent
    if (!agent) {
      const why = resolved?.error?.message ?? resolved?.error ?? '会话不存在或已被删除'
      return { status: 404, body: { ok: false, code: 'session_unavailable', error: String(why) } }
    }
    if (typeof agent.followup !== 'function') {
      return { status: 502, body: { ok: false, code: 'agent_unavailable', error: '会话的 Agent 不支持 followup' } }
    }

    const timeout = clampInt(timeoutMs ?? s.replyTimeoutMs, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS, s.replyTimeoutMs)
    const waiter = {
      id: message.id,
      sessionId: s.sessionId,
      texts: [],
      lastText: '',
      active: false,
      done: false,
      createdAt: Date.now(),
      startedAt: 0,
      timer: null,
      resolve: null,
    }
    const resultPromise = new Promise((resolve) => { waiter.resolve = resolve })
    waiters.set(message.id, waiter)
    waiter.timer = setTimeout(() => {
      finishWaiter(waiter, {
        status: 504,
        body: {
          ok: false, code: 'timeout', sessionId: s.sessionId,
          error: `等待 DeepSeek Harness 会话回复超时（${Math.round(timeout / 1000)} 秒）`,
        },
      })
    }, timeout)
    waiter.timer.unref?.()
    timers.add(waiter.timer)

    try {
      agent.followup(message)
    } catch (e) {
      finishWaiter(waiter, { status: 502, body: { ok: false, code: 'followup_failed', error: `投递消息失败：${errText(e)}` } })
      return resultPromise
    }
    try {
      const sessions = serviceOf(ctx, 'sessions')
      if (sessions?.flush) await sessions.flush(agent.session)
    } catch (e) {
      dbg(`flush 失败（不影响投递）: ${errText(e)}`)
    }

    lastSendAt = Date.now()
    sendCount += 1
    lastIncoming = { at: lastSendAt, from: maid || player || '', chars: clean.length, sessionId: s.sessionId }
    dbg(`已投递 #${sendCount} → ${s.sessionId}（${clean.length} 字）`)
    return resultPromise
  }

  // ───────────────────────────── 给 Minecraft 模组的独立回环端口

  let server = null
  let serverPort = 0
  let serverError = ''

  function htmlPage(s, items, err) {
    const rows = items.map((it) => {
      const checked = it.sessionId === s.sessionId ? ' checked' : ''
      const title = it.title || '（未命名会话）'
      return `<label class="s"><input type="radio" name="sid" value="${escapeHtml(it.sessionId)}"${checked}>` +
        `<span class="t">${escapeHtml(title)}</span>` +
        `<span class="m">${it.running ? '运行中 · ' : ''}${escapeHtml(it.cwd || '')} · ${escapeHtml(fmtTime(it.updatedAt))} · ${escapeHtml(it.sessionId.slice(0, 8))}</span></label>`
    }).join('\n')
    return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>dsh-tlm-bridge</title>
<style>
:root{--bg:#0f1216;--card:#171c23;--line:#2a323d;--fg:#e6edf3;--muted:#8b98a8;--accent:#4d6bfe;--ok:#3fb970;--bad:#e5534b}
*{box-sizing:border-box}body{margin:0;padding:24px;background:var(--bg);color:var(--fg);font:14px/1.6 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
.wrap{max-width:760px;margin:0 auto}h1{font-size:19px;margin:0 0 4px}.sub{color:var(--muted);font-size:12px;margin-bottom:20px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px 18px;margin-bottom:16px}
h2{font-size:14px;margin:0 0 12px;color:var(--accent)}
.s{display:block;padding:9px 10px;border:1px solid var(--line);border-radius:8px;margin-bottom:8px;cursor:pointer}
.s:hover{border-color:var(--accent)}.s input{margin-right:8px}.t{font-weight:600}.m{display:block;color:var(--muted);font-size:11.5px;margin-left:22px;word-break:break-all}
button{background:var(--accent);color:#fff;border:0;border-radius:8px;padding:8px 18px;font:inherit;font-weight:600;cursor:pointer}
button.ghost{background:transparent;color:var(--muted);border:1px solid var(--line)}button:disabled{opacity:.5;cursor:default}
.hint{font-size:11.5px;color:var(--muted);margin-top:8px}.ok{color:var(--ok)}.bad{color:var(--bad)}code{background:#0b0e12;padding:1px 5px;border-radius:4px}
</style></head><body><div class="wrap">
<h1>dsh-tlm-bridge</h1>
<div class="sub">dsh-tlm-bridge v${VERSION} · 在 dsh 中选择会话，让 Minecraft《车万女仆》通过本机连接与其对话</div>
<div class="card"><h2>当前绑定</h2><div id="bound">${s.sessionId ? `已绑定：<b>${escapeHtml(s.sessionTitle || s.sessionId)}</b> <code>${escapeHtml(s.sessionId)}</code>` : '<span class="bad">尚未绑定任何会话</span>'}</div>
<div class="hint">模组端站点地址填 <code>http://127.0.0.1:${serverPort || s.port}</code>（默认端口 ${DEFAULT_PORT}）。</div></div>
<div class="card"><h2>女仆函数（工具）</h2>
<label class="s"><input type="checkbox" id="tools"${s.toolsEnabled ? ' checked' : ''}> 启用函数（把车万女仆的工具注册进 dsh，并把函数提示词注入系统提示词）</label>
<div class="hint">开启后先在游戏里发一条消息，模组会把工具目录送过来；关闭立即撤销注册与提示词。当前已注册 <b>${toolDisposers.length}</b> 个工具。</div></div>
<div class="card"><h2>选择会话</h2>
${err ? `<div class="bad">${escapeHtml(err)}</div>` : (rows || '<div class="hint">没有可选会话（先在 DeepSeek Harness 里聊一句）</div>')}
<div style="margin-top:12px;display:flex;gap:10px;align-items:center"><button id="bind" ${items.length ? '' : 'disabled'}>绑定所选会话</button><button class="ghost" id="unbind">解除绑定</button><button class="ghost" onclick="location.reload()">刷新</button><span id="msg" class="hint"></span></div>
</div></div>
<script>
const msg = document.getElementById('msg');
async function post(path, body) {
  msg.textContent = '保存中…';
  try {
    const r = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const d = await r.json();
    if (d.ok) { msg.textContent = '已保存'; setTimeout(() => location.reload(), 400); }
    else msg.textContent = d.error || '保存失败';
  } catch (e) { msg.textContent = '保存失败：' + e; }
}
document.getElementById('bind').onclick = () => {
  const el = document.querySelector('input[name=sid]:checked');
  if (!el) { msg.textContent = '先选一个会话'; return; }
  post('/bind', { sessionId: el.value });
};
document.getElementById('unbind').onclick = () => post('/bind', { sessionId: '' });
document.getElementById('tools').onchange = async (e) => {
  try {
    const r = await fetch('/tools', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: e.target.checked }) });
    const d = await r.json();
    if (!d.ok) { msg.textContent = d.error || '保存失败'; e.target.checked = !e.target.checked; return; }
    setTimeout(() => location.reload(), 300);
  } catch (err) { msg.textContent = '保存失败：' + err; e.target.checked = !e.target.checked; }
};
</script></body></html>`
  }

  async function handleBridgeRequest(req, res) {
    try {
      const url = String(req.url ?? '/').split('?')[0]
      const origin = String(req.headers.origin ?? '')
      if (origin) {
        try {
          if (new URL(origin).host !== String(req.headers.host ?? '')) return sendJson(res, 403, { ok: false, error: 'forbidden origin' })
        } catch { return sendJson(res, 403, { ok: false, error: 'bad origin' }) }
      }

      if (url === '/health' && req.method === 'GET') {
        const s = settings()
        return sendJson(res, 200, {
          ok: true, app: APP, version: VERSION, bound: !!s.sessionId,
          sessionId: s.sessionId, title: s.sessionTitle, port: serverPort, time: Date.now(),
          toolsEnabled: s.toolsEnabled, toolsRegistered: toolDisposers.length,
        })
      }

      if (url === '/sessions' && req.method === 'GET') {
        const r = await listSessions()
        if (r.error) return sendJson(res, 503, { ok: false, code: 'list_failed', error: r.error })
        return sendJson(res, 200, { ok: true, items: pickableSessions(r.items) })
      }

      if (url === '/bind' && req.method === 'POST') {
        if (!String(req.headers['content-type'] ?? '').includes('application/json')) {
          return sendJson(res, 415, { ok: false, error: 'content-type must be application/json' })
        }
        let body
        try { body = JSON.parse((await readBody(req)) || '{}') } catch { return sendJson(res, 400, { ok: false, error: 'bad json' }) }
        const sessionId = String(body.sessionId ?? '').trim()
        if (!sessionId) {
          if (!writeFileSettings({ sessionId: '', sessionTitle: '' })) return sendJson(res, 500, { ok: false, error: '写入设置文件失败' })
          return sendJson(res, 200, { ok: true, sessionId: '', title: '' })
        }
        const r = await listSessions()
        if (r.error) return sendJson(res, 503, { ok: false, error: r.error })
        const found = r.items.find((it) => it.sessionId === sessionId)
        if (!found) return sendJson(res, 404, { ok: false, error: '找不到该会话' })
        const title = found.title || ''
        if (!writeFileSettings({ sessionId, sessionTitle: title, boundAt: Date.now() })) {
          return sendJson(res, 500, { ok: false, error: '写入设置文件失败' })
        }
        dbg(`绑定会话 → ${sessionId}（${title}）`)
        return sendJson(res, 200, { ok: true, sessionId, title })
      }

      if (url === '/tools' && req.method === 'POST') {
        if (!String(req.headers['content-type'] ?? '').includes('application/json')) {
          return sendJson(res, 415, { ok: false, error: 'content-type must be application/json' })
        }
        let body
        try { body = JSON.parse((await readBody(req)) || '{}') } catch { return sendJson(res, 400, { ok: false, error: 'bad json' }) }
        const enabled = body.enabled === true
        if (!writeFileSettings({ toolsEnabled: enabled })) return sendJson(res, 500, { ok: false, error: '写入设置文件失败' })
        if (enabled) registerMaidTools()
        else unregisterMaidTools()
        return sendJson(res, 200, { ok: true, ...toolStatusPayload() })
      }

      if (url === '/send' && req.method === 'POST') {
        if (!String(req.headers['content-type'] ?? '').includes('application/json')) {
          return sendJson(res, 415, { ok: false, code: 'content_type', error: 'content-type must be application/json' })
        }
        let body
        try { body = JSON.parse((await readBody(req)) || '{}') } catch { return sendJson(res, 400, { ok: false, code: 'bad_json', error: 'bad json' }) }
        const result = await sendToBoundSession({
          text: body.text, maid: body.maid, player: body.player, timeoutMs: body.timeoutMs,
          context: body.context, tools: body.tools, prompt: body.prompt,
        })
        lastResult = result.body?.ok ? `✓ ${String(result.body.text ?? '').slice(0, 40)}` : `✗ ${result.body?.error ?? result.status}`
        return sendJson(res, result.status, result.body)
      }

      if (url === '/tool-poll' && req.method === 'POST') {
        let body = {}
        try { body = JSON.parse((await readBody(req)) || '{}') } catch { /* 允许空 body */ }
        const call = await handleToolPoll(body.timeoutMs)
        if (call) dbg(`工具调用已交给模组: ${call.name}`)
        return sendJson(res, 200, { ok: true, call })
      }

      if (url === '/tool-result' && req.method === 'POST') {
        if (!String(req.headers['content-type'] ?? '').includes('application/json')) {
          return sendJson(res, 415, { ok: false, error: 'content-type must be application/json' })
        }
        let body
        try { body = JSON.parse((await readBody(req)) || '{}') } catch { return sendJson(res, 400, { ok: false, error: 'bad json' }) }
        if (!handleToolResult(body)) return sendJson(res, 404, { ok: false, error: 'unknown tool call id' })
        dbg(`收到工具结果: ${String(body.id ?? '')} ok=${body.ok === true}`)
        return sendJson(res, 200, { ok: true })
      }

      if (url === '/' && req.method === 'GET') {
        const s = settings()
        const r = await listSessions()
        const items = r.error ? [] : pickableSessions(r.items)
        return sendHtml(res, 200, htmlPage(s, items, r.error || ''))
      }

      return sendJson(res, 404, { ok: false, error: 'not found' })
    } catch (e) {
      dbg(`HTTP 处理异常: ${errText(e)}`)
      try { return sendJson(res, 500, { ok: false, error: errText(e) }) } catch { /* ignore */ }
    }
  }

  function stopServer() {
    return new Promise((resolve) => {
      if (!server) { serverPort = 0; resolve(); return }
      const s = server
      server = null
      serverPort = 0
      try { s.close(() => resolve()) } catch { resolve() }
      try { s.closeAllConnections?.() } catch { /* ignore */ }
    })
  }

  function startServer(port) {
    if (disposed) return
    if (port === 0) { serverError = ''; dbg('port=0，独立端口已关闭'); return }
    if (server && serverPort === port) return
    stopServer().then(() => {
      if (disposed) return
      const srv = createServer((req, res) => { void handleBridgeRequest(req, res) })
      srv.on('error', (e) => {
        serverError = errText(e)
        if (server === srv) { server = null; serverPort = 0 }
        dbg(`独立端口 ${port} 启动失败: ${serverError}`)
      })
      srv.listen(port, '127.0.0.1', () => {
        server = srv
        serverPort = port
        serverError = ''
        try { const a = srv.address(); if (a && typeof a === 'object') serverPort = a.port } catch { /* ignore */ }
        dbg(`独立端口已监听 http://127.0.0.1:${serverPort}`)
      })
      // 先暂存，listen 成功后由回调接管；若失败则清掉引用
      server = srv
      serverPort = port
    })
  }

  // ───────────────────────────── DSH 设置页 API（同源 /dsh-tlm-bridge/api/config）

  const WEB_PREFIX = '/dsh-tlm-bridge'
  const WEB_API = WEB_PREFIX + '/api/config'

  function statusPayload() {
    const s = settings()
    return {
      version: VERSION,
      listening: !!server && server.listening === true,
      port: serverPort || s.port,
      serverError,
      boundSessionId: s.sessionId,
      boundTitle: s.sessionTitle,
      lastSendAt, lastResult, sendCount,
      pending: waiters.size,
      lastIncoming,
      ...toolStatusPayload(),
    }
  }

  async function handleWebPanel(req, res) {
    try {
      const url = String(req.url ?? '').split('?')[0]
      const origin = String(req.headers.origin ?? '')
      if (origin) {
        try {
          if (new URL(origin).host !== String(req.headers.host ?? '')) return sendJson(res, 403, { ok: false, error: 'forbidden origin' })
        } catch { return sendJson(res, 403, { ok: false, error: 'bad origin' }) }
      }
      if (url !== WEB_API) return sendJson(res, 404, { ok: false, error: 'not found' })

      if (req.method === 'GET') {
        const s = settings()
        const r = await listSessions()
        const items = r.error ? [] : pickableSessions(r.items)
        return sendJson(res, 200, {
          ok: true,
          settings: { sessionId: s.sessionId, sessionTitle: s.sessionTitle, prefix: s.prefix, replyTimeoutMs: s.replyTimeoutMs, port: s.port, toolsEnabled: s.toolsEnabled },
          status: statusPayload(),
          sessions: items,
          sessionsError: r.error || '',
        })
      }

      if (req.method === 'POST') {
        let body
        try { body = JSON.parse((await readBody(req)) || '{}') } catch { return sendJson(res, 400, { ok: false, error: 'bad json' }) }
        const patch = {}

        if (body.sessionId !== undefined) {
          const sessionId = String(body.sessionId ?? '').trim()
          if (!sessionId) {
            patch.sessionId = ''
            patch.sessionTitle = ''
          } else {
            const r = await listSessions()
            if (r.error) return sendJson(res, 503, { ok: false, error: r.error })
            const found = r.items.find((it) => it.sessionId === sessionId)
            if (!found) return sendJson(res, 404, { ok: false, error: '找不到该会话（可能已被删除）' })
            patch.sessionId = sessionId
            patch.sessionTitle = found.title || ''
            patch.boundAt = Date.now()
          }
        }

        let restartPort = false
        let toolsToggled = false
        if (body.prefix !== undefined) patch.prefix = String(body.prefix ?? '').slice(0, 500)
        if (body.replyTimeoutMs !== undefined) {
          const n = Number(body.replyTimeoutMs)
          if (!Number.isFinite(n) || n < MIN_TIMEOUT_MS || n > MAX_TIMEOUT_MS) {
            return sendJson(res, 400, { ok: false, error: `回复超时必须在 ${MIN_TIMEOUT_MS} ~ ${MAX_TIMEOUT_MS} 毫秒之间` })
          }
          patch.replyTimeoutMs = Math.trunc(n)
        }
        if (body.port !== undefined) {
          const p = Number(body.port)
          if (!Number.isInteger(p) || p < 0 || p > 65535) return sendJson(res, 400, { ok: false, error: '端口必须在 0 ~ 65535 之间（0 = 关闭）' })
          patch.port = p
          restartPort = true
        }
        if (body.toolsEnabled !== undefined) {
          patch.toolsEnabled = body.toolsEnabled === true
          toolsToggled = patch.toolsEnabled !== settings().toolsEnabled
        }

        if (!writeFileSettings(patch)) return sendJson(res, 500, { ok: false, error: '写入设置文件失败' })
        dbg(`设置页保存: ${JSON.stringify(Object.keys(patch))}`)
        if (toolsToggled || patch.toolsEnabled === true) {
          if (patch.toolsEnabled === true) registerMaidTools()
          else unregisterMaidTools()
        }
        if (restartPort) {
          await stopServer()
          startServer(settings().port)
        } else if (!server) {
          startServer(settings().port)
        }
        const s = settings()
        return sendJson(res, 200, {
          ok: true,
          settings: { sessionId: s.sessionId, sessionTitle: s.sessionTitle, prefix: s.prefix, replyTimeoutMs: s.replyTimeoutMs, port: s.port, toolsEnabled: s.toolsEnabled },
          status: statusPayload(),
        })
      }

      return sendJson(res, 405, { ok: false, error: 'method not allowed' })
    } catch (e) {
      dbg(`设置页 API 异常: ${errText(e)}`)
      try { return sendJson(res, 500, { ok: false, error: errText(e) }) } catch { /* ignore */ }
    }
  }

  let webTries = 0
  let webTimer = null
  let webOff = null
  const tryRegisterWeb = () => {
    if (disposed) return
    try {
      const web = serviceOf(ctx, 'webServer')
      if (web?.register) {
        webOff = web.register({ kind: 'prefix', path: WEB_PREFIX, handler: handleWebPanel })
        dbg(`设置页 API 已注册: ${WEB_API}`)
        return
      }
    } catch (e) {
      dbg(`webServer 注册抛错: ${errText(e)}`)
    }
    if (++webTries < 15) {
      webTimer = setTimeout(tryRegisterWeb, 2000)
      webTimer.unref?.()
    } else {
      dbg('webServer 不可用，设置页 API 未注册（独立端口与浏览器选择页仍可用）')
    }
  }

  // ───────────────────────────── 启动 / 清理

  const bootPort = settings().port
  startServer(bootPort)
  tryRegisterWeb()
  loadToolCatalogCache()
  if (settings().toolsEnabled) {
    registerMaidTools()
    // tools / systemPrompt 服务可能比插件晚就绪：稍后补一次注册
    const toolsTimer = setTimeout(() => {
      if (!disposed && settings().toolsEnabled && toolDisposers.length === 0) registerMaidTools()
    }, 3000)
    toolsTimer.unref?.()
    timers.add(toolsTimer)
  }
  // webServer 或 sessionController 可能比插件晚就绪：插件管理器热加载时给一次短延迟重试
  const retryTimer = setTimeout(() => { if (!server && settings().port !== 0) startServer(settings().port) }, 3000)
  retryTimer.unref?.()
  timers.add(retryTimer)

  const dispose = () => {
    if (disposed) return
    disposed = true
    for (const t of timers) clearTimeout(t)
    timers.clear()
    if (webTimer) clearTimeout(webTimer)
    unregisterMaidTools()
    for (const item of [...pendingToolCalls.values()]) {
      clearTimeout(item.timer)
      try { item.reject(new Error('桥接插件已停用')) } catch { /* ignore */ }
    }
    pendingToolCalls.clear()
    for (const p of [...toolPollers]) {
      try { p.resolve(null) } catch { /* ignore */ }
    }
    toolPollers.clear()
    for (const w of [...waiters.values()]) {
      finishWaiter(w, { status: 503, body: { ok: false, code: 'disposed', error: '桥接插件已停用' } })
    }
    try { if (typeof webOff === 'function') webOff() } catch { /* ignore */ }
    void stopServer()
    dbg('dispose')
  }

  if (typeof ctx.on === 'function') {
    try { ctx.on('dispose', dispose) } catch { /* ignore */ }
  }
  if (typeof ctx.effect === 'function') {
    try { ctx.effect(() => dispose) } catch { /* ignore */ }
  }

  dbg(`已启动 v${VERSION}｜端口 ${bootPort}｜绑定 ${settings().sessionId || '（未绑定）'}`)
}