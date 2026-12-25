// dsh-tlm-bridge 的离线自测：用假的 ctx / sessionController / session 事件验证桥接协议。
// 运行：node test/mock-test.mjs
import { createServer } from 'node:http'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = mkdtempSync(join(tmpdir(), 'dsh-tlm-bridge-test-'))
process.env.DSH_HOME = home

const PORT = 17899
const mod = await import('../index.js')

const listeners = new Map()
const emitted = []
let webHandler = null

const SESSIONS = [
  { sessionId: 'sess-aaaa', updatedAt: 3000, running: false, blank: false, agentAvailable: true, cwd: '/work', projections: { kind: 'cached', asOfSeq: 10, values: { title: '测试会话 A' } } },
  { sessionId: 'sess-bbbb', updatedAt: 2000, running: true, blank: false, agentAvailable: true, cwd: '/work', projections: { kind: 'cached', asOfSeq: 8, values: { title: '测试会话 B' } } },
  { sessionId: 'sess-empty', updatedAt: 1000, running: false, blank: true, agentAvailable: false, cwd: '/work', projections: {} },
]

let replyMode = 'ok'
let lastFollowed = null

const registeredTools = new Map()
const promptSections = new Map()

const TOOLS_FIXTURE = [
  { name: 'switch_sit', description: 'Use this when the user wants the maid to sit or stand.', parameters: { type: 'object', properties: { sit: { type: 'boolean' } }, required: ['sit'] } },
  { name: 'query_game_context', description: 'Query live game context.', parameters: { type: 'object', properties: { category_id: { type: 'string', enum: ['position', 'equipment'] } }, required: ['category_id'] } },
]

const agents = {
  'sess-aaaa': {
    followup(message) {
      lastFollowed = message
      const sid = 'sess-aaaa'
      // 模拟：先回声 user/message（带上我们的消息 id），再流式产出两段 assistant/message，最后 turn/end
      setTimeout(() => emit('session/event', { id: sid, header: { id: sid } }, { type: 'user/message', data: message }), 10)
      if (replyMode === 'tool') {
        // 模拟模型调用车万女仆工具：等 execute() 拿到模组回传的结果后再产出最终文字
        const tool = registeredTools.get('switch_sit')
        Promise.resolve(tool.execute({ sit: true }, { signal: new AbortController().signal })).then((value) => {
          setTimeout(() => emit('session/event', { id: sid }, {
            type: 'assistant/message',
            data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '搞定：' + value }] } },
          }), 5)
          setTimeout(() => emit('session/event', { id: sid }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }), 10)
        }, (err) => {
          setTimeout(() => emit('session/event', { id: sid }, {
            type: 'assistant/message',
            data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '工具失败：' + (err?.message ?? err) }] } },
          }), 5)
          setTimeout(() => emit('session/event', { id: sid }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }), 10)
        })
        return
      }
      setTimeout(() => emit('session/event', { id: sid }, {
        type: 'assistant/message',
        data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '先想一想…' }] } },
      }), 20)
      setTimeout(() => emit('session/event', { id: sid }, {
        type: 'assistant/message',
        data: { turn: 1, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: '你好，主人！' }, { type: 'tool_use', id: 't1', name: 'noop', input: {} }] } },
      }), 30)
      setTimeout(() => emit('session/event', { id: sid }, { type: 'turn/end', data: { turn: 1, reason: replyMode === 'error' ? { kind: 'error', error: { message: '模拟出错' } } : { kind: 'completed' } } }), 40)
    },
  },
  'sess-bbbb': {
    followup(message) {
      lastFollowed = message
      const sid = 'sess-bbbb'
      setTimeout(() => emit('session/event', { id: sid }, { type: 'user/message', data: message }), 10)
      if (replyMode === 'hang') return // 不回：测试超时
      setTimeout(() => emit('session/event', { id: sid }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }), 20)
    },
  },
}

function emit(type, ...args) {
  emitted.push(type)
  for (const fn of listeners.get(type) ?? []) fn(...args)
}

const ctx = {
  on(type, fn) {
    if (!listeners.has(type)) listeners.set(type, [])
    listeners.get(type).push(fn)
    return () => {}
  },
  effect(fn) { fn() },
  get(name) {
    if (name === 'sessionController') {
      return {
        async list(_req, signal) {
          if (signal?.aborted) throw new Error('aborted')
          return { items: SESSIONS }
        },
        async resolveAgent(sessionId) {
          if (sessionId === 'sess-missing') return { error: { message: 'Session not found' } }
          return { agent: agents[sessionId] ?? { followup() { /* blank session */ } } }
        },
      }
    }
    if (name === 'sessions') return { async flush() { return true } }
    if (name === 'webServer') return { register(route) { webHandler = route.handler; return () => { webHandler = null } } }
    if (name === 'tools') {
      return {
        register(def) {
          if (registeredTools.has(def.name)) throw new Error('duplicate tool ' + def.name)
          registeredTools.set(def.name, def)
          return () => { registeredTools.delete(def.name) }
        },
      }
    }
    if (name === 'systemPrompt') {
      return {
        section(sec) {
          if (promptSections.has(sec.name)) throw new Error('duplicate section ' + sec.name)
          promptSections.set(sec.name, sec)
          return () => { promptSections.delete(sec.name) }
        },
      }
    }
    return null
  },
}

mod.apply(ctx, { port: PORT, sessionId: '', prefix: '', replyTimeoutMs: 10000 })

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
await sleep(400)

let failures = 0
function check(name, cond, extra = '') {
  if (cond) console.log(`  ✓ ${name}`)
  else { failures++; console.log(`  ✗ ${name} ${extra}`) }
}

const base = `http://127.0.0.1:${PORT}`
const jget = async (p) => { const r = await fetch(base + p); return [r.status, await r.json()] }
const jpost = async (p, body) => {
  const r = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  return [r.status, await r.json()]
}

console.log('— 健康检查 / 会话列表 / 绑定校验')
{
  const [s, h] = await jget('/health')
  check('GET /health 200 且未绑定', s === 200 && h.ok === true && h.bound === false && h.port === PORT, JSON.stringify(h))

  const [s2, list] = await jget('/sessions')
  check('GET /sessions 过滤空会话', s2 === 200 && list.items.length === 2 && list.items[0].sessionId === 'sess-aaaa' && list.items[0].title === '测试会话 A', JSON.stringify(list))

  const [s3, bad] = await jpost('/bind', { sessionId: 'sess-missing' })
  check('绑定不存在的会话 → 404', s3 === 404 && bad.ok === false, JSON.stringify(bad))

  const [s4, noType] = await (async () => { const r = await fetch(base + '/bind', { method: 'POST', body: '{"sessionId":"sess-aaaa"}' }); return [r.status, await r.json()] })()
  check('非 application/json → 415', s4 === 415 && noType.ok === false, JSON.stringify(noType))

  const [s5, sendNoBind] = await jpost('/send', { text: '在吗' })
  check('未绑定时 /send → 409 no_session', s5 === 409 && sendNoBind.code === 'no_session', JSON.stringify(sendNoBind))

  const [s6, bind] = await jpost('/bind', { sessionId: 'sess-aaaa' })
  check('POST /bind 200', s6 === 200 && bind.ok === true && bind.title === '测试会话 A', JSON.stringify(bind))

  const [s7, h7] = await jget('/health')
  check('绑定后 /health bound=true', s7 === 200 && h7.bound === true && h7.sessionId === 'sess-aaaa', JSON.stringify(h7))
}

console.log('— /send 正常往返')
{
  replyMode = 'ok'
  const t0 = Date.now()
  const [s, r] = await jpost('/send', { text: '你好呀', maid: '小女仆', player: 'admin' })
  check('/send 200 且返回最后一段文字', s === 200 && r.ok === true && r.text === '你好，主人！', JSON.stringify(r))
  check('/send turnReason=completed', r.turnReason === 'completed')
  check('投递的 user message 结构正确（无前缀时原样）', lastFollowed && lastFollowed.role === 'user' && lastFollowed.content[0].type === 'text' && lastFollowed.content[0].text === '你好呀' && lastFollowed.source.kind === 'tlm-dsh-bridge', JSON.stringify(lastFollowed))
  console.log(`    （往返耗时 ${Date.now() - t0}ms）`)
}

console.log('— 车万女仆函数（工具）：目录接收 / 开关 / 工具调用回传')
{
  replyMode = 'ok'
  const [, h0] = await jget('/health')
  check('默认函数关闭', h0.toolsEnabled === false && h0.toolsRegistered === 0, JSON.stringify(h0))

  // 开关关闭时：/send 仍会带工具目录与 <context>，但既不注册工具也不注入提示词、消息也不带 context
  const [s0, r0] = await jpost('/send', { text: '坐下', tools: TOOLS_FIXTURE, prompt: 'TLM-PROMPT', context: '<context>sit:false</context>\n坐下' })
  check('关闭函数时 /send 正常', s0 === 200 && r0.ok === true, JSON.stringify(r0))
  check('关闭函数时不注册工具、不注入提示词', registeredTools.size === 0 && promptSections.size === 0)
  check('关闭函数时消息保持原话', lastFollowed.content[0].text === '坐下', JSON.stringify(lastFollowed?.content))

  // 通过设置页开关打开：用缓存的目录立即注册
  const webTools = createServer((req, res) => webHandler(req, res))
  await new Promise((r) => webTools.listen(0, '127.0.0.1', r))
  const wtBase = `http://127.0.0.1:${webTools.address().port}/dsh-tlm-bridge/api/config`
  const g0 = await (await fetch(wtBase)).json()
  check('面板显示工具目录已缓存', g0.status.toolsCatalog === 2 && g0.status.toolsEnabled === false && g0.status.toolsPromptChars === 10, JSON.stringify(g0.status))

  const pOn = await (await fetch(wtBase, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ toolsEnabled: true }) })).json()
  check('面板打开函数 → 注册 2 个工具并注入提示词段', pOn.ok === true && pOn.settings.toolsEnabled === true && registeredTools.size === 2 && promptSections.has('tlm:maid-tools') && promptSections.get('tlm:maid-tools').text === 'TLM-PROMPT' && promptSections.get('tlm:maid-tools').interpolate === false, JSON.stringify(pOn.status))
  check('注册的工具定义保留 name/description/parameters', (() => {
    const t = registeredTools.get('switch_sit')
    return t && t.description.includes('sit or stand') && t.parameters && t.parameters.properties && t.parameters.properties.sit && t.parameters.properties.sit.type === 'boolean' && typeof t.output?.render === 'function'
  })(), JSON.stringify(registeredTools.get('switch_sit')))

  // 带工具调用的 /send 往返
  replyMode = 'tool'
  const pSend = jpost('/send', { text: '坐下', tools: TOOLS_FIXTURE, prompt: 'TLM-PROMPT', context: '<context>sit:false</context>\n坐下', maid: '小女仆', player: 'admin' })
  await sleep(40)
  const [sp, poll] = await jpost('/tool-poll', { timeoutMs: 2000 })
  check('tool-poll 取到 switch_sit 调用', sp === 200 && poll.ok === true && poll.call && poll.call.name === 'switch_sit' && poll.call.arguments && poll.call.arguments.sit === true && typeof poll.call.id === 'string', JSON.stringify(poll))

  const [sp2, poll2] = await jpost('/tool-poll', { timeoutMs: 300 })
  check('同一调用不会被重复取走', sp2 === 200 && poll2.call === null, JSON.stringify(poll2))

  const [sr, tr] = await jpost('/tool-result', { id: poll.call.id, ok: true, result: 'Success sitting' })
  check('tool-result 200', sr === 200 && tr.ok === true, JSON.stringify(tr))

  const [ss, sendRes] = await pSend
  check('带工具回合 /send 返回最终文字', ss === 200 && sendRes.ok === true && sendRes.text === '搞定：Success sitting', JSON.stringify(sendRes))
  check('开启函数后消息带上 <context> 前缀', lastFollowed.content[0].text === '<context>sit:false</context>\n坐下', JSON.stringify(lastFollowed?.content))

  // 模组回传失败时，工具 execute 抛错 → 模型看到失败文字
  replyMode = 'tool'
  const pSend2 = jpost('/send', { text: '再坐下', tools: TOOLS_FIXTURE, prompt: 'TLM-PROMPT' })
  await sleep(40)
  const [, poll3] = await jpost('/tool-poll', { timeoutMs: 2000 })
  const [sr3, tr3] = await jpost('/tool-result', { id: poll3.call.id, ok: false, error: '女仆正在忙' })
  check('tool-result ok=false 也返回 200', sr3 === 200 && tr3.ok === true, JSON.stringify(tr3))
  const [ss2, sendRes2] = await pSend2
  check('工具失败 → 错误信息进入模型可见结果', ss2 === 200 && sendRes2.text === '工具失败：女仆正在忙', JSON.stringify(sendRes2))

  const badResult = await jpost('/tool-result', { id: 'no-such-id', ok: true, result: 'x' })
  check('未知 tool call id → 404', badResult[0] === 404, JSON.stringify(badResult))

  // 通过独立端口 /tools 关闭：立即撤销注册与提示词
  const [offS, off] = await jpost('/tools', { enabled: false })
  check('POST /tools 关闭 → 工具与提示词全部撤销', offS === 200 && off.ok === true && off.toolsEnabled === false && registeredTools.size === 0 && promptSections.size === 0 && off.toolsRegistered === 0, JSON.stringify(off))
  const [, h1] = await jget('/health')
  check('关闭后 /health toolsEnabled=false', h1.toolsEnabled === false && h1.toolsRegistered === 0, JSON.stringify(h1))

  // 关闭状态下再次 /send：消息回到原话
  replyMode = 'ok'
  const [, rOff] = await jpost('/send', { text: '站起来', tools: TOOLS_FIXTURE, prompt: 'TLM-PROMPT', context: '<context>sit:true</context>\n站起来' })
  check('关闭后消息不带 context', rOff.ok === true && lastFollowed.content[0].text === '站起来', JSON.stringify(lastFollowed?.content))

  webTools.close()
}

console.log('— 同会话并发保护')
{
  replyMode = 'ok'
  const p1 = jpost('/send', { text: '第一条' })
  await sleep(5)
  const [sBusy, rBusy] = await jpost('/send', { text: '第二条' })
  check('同会话上一条未完成时再发 → 409 busy', sBusy === 409 && rBusy.ok === false && rBusy.code === 'busy', JSON.stringify(rBusy))
  const [, r1] = await p1
  check('第一条仍正常返回', r1.ok === true && r1.text === '你好，主人！', JSON.stringify(r1))
}

console.log('— 前缀模板 / 错误回合 / 空回复 / 超时')
{
  // 通过设置页 API（webServer）改前缀，验证 web 面板逻辑
  const web = createServer((req, res) => webHandler(req, res))
  await new Promise((r) => web.listen(0, '127.0.0.1', r))
  const wp = web.address().port
  const wbase = `http://127.0.0.1:${wp}/dsh-tlm-bridge/api/config`

  const g = await (await fetch(wbase)).json()
  check('面板 GET 返回设置/状态/会话', g.ok === true && g.settings.sessionId === 'sess-aaaa' && g.sessions.length === 2 && g.status.listening === true, JSON.stringify(g).slice(0, 200))

  const p = await (await fetch(wbase, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prefix: '[MC 女仆 {maid}] {text}', replyTimeoutMs: 6000 }) })).json()
  check('面板 POST 保存前缀与超时', p.ok === true && p.settings.prefix === '[MC 女仆 {maid}] {text}' && p.settings.replyTimeoutMs === 6000, JSON.stringify(p))

  const badTimeout = await (await fetch(wbase, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ replyTimeoutMs: 1 }) })).json()
  check('面板 POST 拒绝过小的超时', badTimeout.ok === false)

  replyMode = 'ok'
  const [, r1] = await jpost('/send', { text: '吃饭了吗', maid: '小女仆' })
  check('前缀模板生效', r1.ok === true && lastFollowed.content[0].text === '[MC 女仆 小女仆] 吃饭了吗', JSON.stringify(lastFollowed?.content))

  // 解绑后绑定会话 B（空回复场景）
  await jpost('/bind', { sessionId: 'sess-bbbb' })
  replyMode = 'ok'
  const [s2, r2] = await jpost('/send', { text: '说点什么' })
  check('无文字回复 → 502 empty_reply', s2 === 502 && r2.code === 'empty_reply', JSON.stringify(r2))

  // 错误回合场景：再绑回 A
  await jpost('/bind', { sessionId: 'sess-aaaa' })
  replyMode = 'error'
  const [s3, r3] = await jpost('/send', { text: '出个错' })
  check('turn/end error → 502 turn_error', s3 === 502 && r3.code === 'turn_error' && r3.error === '模拟出错', JSON.stringify(r3))

  // 超时场景
  await jpost('/bind', { sessionId: 'sess-bbbb' })
  replyMode = 'hang'
  const t0 = Date.now()
  const [s4, r4] = await jpost('/send', { text: '挂起', timeoutMs: 5000 })
  check('超时 → 504 timeout', s4 === 504 && r4.code === 'timeout' && Date.now() - t0 >= 4800, JSON.stringify(r4))

  // 浏览器选择页（独立端口）
  const html = await (await fetch(base + '/')).text()
  check('GET / 返回选择页且含会话标题', html.includes('<h1>dsh-tlm-bridge</h1>') && html.includes('测试会话 A'))

  web.close()
}

console.log('— 解绑')
{
  const [s, r] = await jpost('/bind', { sessionId: '' })
  check('POST /bind 空串解除绑定', s === 200 && r.ok === true && r.sessionId === '')
  const [s2] = await jpost('/send', { text: 'x' })
  check('解绑后 /send 409', s2 === 409)
}

for (const fn of listeners.get('dispose') ?? []) fn()
await sleep(200)

console.log(failures === 0 ? '\n全部通过 ✓' : `\n有 ${failures} 项失败 ✗`)
process.exit(failures === 0 ? 0 : 1)