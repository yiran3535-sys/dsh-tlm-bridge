/**
 * dsh-tlm-bridge 的浏览器半侧。
 *
 * 注册到插件管理器的 `plugins.bundle.config` slot —— 也就是
 * 「设置 → 插件 → dsh-tlm-bridge → 详情页」里的那块面板。
 * 在这里选择要接通的会话，并调整桥接端口 / 前缀 / 超时；保存走同源 fetch 调宿主半侧 API。
 */
window.__ModuleLoader__.load({
  id: 'dsh-tlm-bridge',
  factory: (require) => {
    var React = require('react')
    var module = { exports: {} }
    var h = React.createElement

    var API = '/dsh-tlm-bridge/api/config'

    var MUTED = 'var(--dsw-alias-label-tertiary, #8a8f98)'
    var STRONG = 'var(--dsw-alias-label-primary, #1f2329)'
    var BORDER = 'var(--dsw-alias-border-l1, rgba(128,128,128,0.28))'
    var BG = 'var(--dsw-alias-bg-layer-1, rgba(128,128,128,0.06))'
    var ACCENT = '#4d6bfe'
    var OK = '#3fb970'
    var BAD = '#d93025'

    var CARD = {
      border: '1px solid ' + BORDER,
      borderRadius: 8,
      padding: '12px 14px',
      marginBottom: 10,
    }
    var LABEL = { display: 'block', fontSize: 12, color: MUTED, marginBottom: 4 }
    var INPUT = {
      width: '100%',
      boxSizing: 'border-box',
      padding: '6px 8px',
      borderRadius: 6,
      border: '1px solid ' + BORDER,
      background: BG,
      color: STRONG,
      font: 'inherit',
      fontSize: 13,
    }
    var BTN = {
      padding: '6px 16px',
      borderRadius: 6,
      border: 'none',
      background: ACCENT,
      color: '#fff',
      font: 'inherit',
      fontSize: 13,
      fontWeight: 600,
      cursor: 'pointer',
    }
    var BTN_GHOST = Object.assign({}, BTN, {
      background: 'transparent',
      color: MUTED,
      border: '1px solid ' + BORDER,
      fontWeight: 400,
    })
    var SESSION_ROW = {
      display: 'flex',
      alignItems: 'flex-start',
      gap: 8,
      padding: '7px 9px',
      border: '1px solid ' + BORDER,
      borderRadius: 6,
      marginBottom: 6,
      cursor: 'pointer',
      fontSize: 13,
    }

    function fmtTime(ms) {
      if (!ms || ms <= 0) return '—'
      try { return new Date(ms).toLocaleString('zh-CN', { hour12: false }) } catch (e) { return '—' }
    }

    function row(k, v) {
      return h(
        'div',
        { style: { display: 'flex', gap: 8, fontSize: 12, lineHeight: '20px' } },
        h('span', { style: { color: MUTED, minWidth: 84, flex: 'none' } }, k),
        h('span', { style: { color: STRONG, wordBreak: 'break-all' } }, String(v == null ? '—' : v)),
      )
    }

    function Panel(props) {
      var t = typeof props.t === 'function' ? props.t : function (x) { return x }

      var state = React.useState(null)
      var data = state[0]
      var setData = state[1]

      var draft = React.useState({ sessionId: '', prefix: '', replyTimeoutMs: '180000', port: '17870', toolsEnabled: false })
      var form = draft[0]
      var setForm = draft[1]

      var msg = React.useState('')
      var setMsg = msg[0]
      var setMsgText = msg[1]

      var busy = React.useState(false)
      var isBusy = busy[0]
      var setBusy = busy[1]

      var load = React.useCallback(function () {
        fetch(API, { headers: { accept: 'application/json' } })
          .then(function (r) { return r.json() })
          .then(function (d) {
            setData(d)
            if (d && d.settings) {
              setForm({
                sessionId: d.settings.sessionId || '',
                prefix: d.settings.prefix || '',
                replyTimeoutMs: String(d.settings.replyTimeoutMs || 180000),
                port: String(d.settings.port == null ? 17870 : d.settings.port),
                toolsEnabled: d.settings.toolsEnabled === true,
              })
            }
          })
          .catch(function () { setMsgText('读取失败') })
      }, [setData, setForm, setMsgText])

      React.useEffect(function () { load() }, [load])

      var save = React.useCallback(function () {
        setBusy(true)
        setMsgText('')
        var body = {
          sessionId: form.sessionId || '',
          prefix: form.prefix || '',
          replyTimeoutMs: Number(form.replyTimeoutMs),
          port: Number(form.port),
          toolsEnabled: form.toolsEnabled === true,
        }
        fetch(API, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })
          .then(function (r) { return r.json() })
          .then(function (d) {
            setBusy(false)
            if (d && d.ok) {
              setMsgText('已保存')
              load()
            } else {
              setMsgText('保存失败：' + ((d && d.error) || '未知错误'))
            }
          })
          .catch(function (e) { setBusy(false); setMsgText('保存失败：' + e) })
      }, [form, load, setBusy, setMsgText])

      if (!data) {
        return h('div', { style: { fontSize: 12, color: MUTED } }, msg || t('加载中…'))
      }

      var sessions = Array.isArray(data.sessions) ? data.sessions : []
      var st = data.status || {}
      var sessionRows = sessions.map(function (s) {
        var selected = form.sessionId === s.sessionId
        var title = s.title || '（未命名会话）'
        return h(
          'label',
          { key: s.sessionId, style: Object.assign({}, SESSION_ROW, selected ? { borderColor: ACCENT } : {}) },
          h('input', {
            type: 'radio',
            name: 'tlm-bridge-session',
            checked: selected,
            onChange: function () {
              setForm(Object.assign({}, form, { sessionId: s.sessionId }))
            },
          }),
          h(
            'span',
            { style: { flex: 1, minWidth: 0 } },
            h('span', { style: { fontWeight: 600 } }, title),
            h(
              'span',
              { style: { display: 'block', fontSize: 11.5, color: MUTED, wordBreak: 'break-all' } },
              (s.running ? '运行中 · ' : '') + (s.cwd || '') + ' · ' + fmtTime(s.updatedAt) + ' · ' + String(s.sessionId).slice(0, 8),
            ),
          ),
        )
      })

      return h(
        'div',
        { style: { fontSize: 13 } },

        h(
          'div',
          { style: CARD },
          h('div', { style: { fontWeight: 600, marginBottom: 8 } }, t('桥接状态')),
          row(t('模组端口'), st.listening ? 'http://127.0.0.1:' + st.port + ' ✓' : (st.serverError ? '启动失败：' + st.serverError : '未监听（端口 ' + st.port + '）')),
          row(t('当前绑定'), st.boundSessionId ? (st.boundTitle || st.boundSessionId) : '尚未绑定'),
          row(t('投递次数'), st.sendCount || 0),
          row(t('最近投递'), fmtTime(st.lastSendAt)),
          row(t('最近结果'), st.lastResult || '—'),
          row(t('等待回复'), st.pending || 0),
          row(t('函数（工具）'), st.toolsEnabled ? ('已开启 · 已注册 ' + (st.toolsRegistered || 0) + ' 个') : '已关闭'),
          row(t('工具目录'), st.toolsCatalog ? (st.toolsCatalog + ' 个工具 / 提示词 ' + (st.toolsPromptChars || 0) + ' 字') : '尚未收到（在游戏里发一条消息）'),
          st.toolsError ? row(t('函数错误'), st.toolsError) : null,
        ),

        h(
          'div',
          { style: CARD },
          h('div', { style: { fontWeight: 600, marginBottom: 8 } }, t('选择要接通的会话')),
          data.sessionsError
            ? h('div', { style: { fontSize: 12, color: BAD } }, data.sessionsError)
            : (sessionRows.length ? sessionRows : h('div', { style: { fontSize: 12, color: MUTED } }, t('没有可选会话（先在 DeepSeek Harness 里聊一句，再点刷新）'))),
          h(
            'div',
            { style: { display: 'flex', gap: 8, marginTop: 8 } },
            h('button', { type: 'button', style: BTN_GHOST, onClick: function () { setForm(Object.assign({}, form, { sessionId: '' })) } }, t('解除绑定')),
            h('button', { type: 'button', style: BTN_GHOST, onClick: load }, t('刷新')),
          ),
        ),

        h(
          'div',
          { style: CARD },
          h(
            'label',
            { style: { display: 'block', marginBottom: 8 } },
            h('span', { style: LABEL }, t('消息前缀模板（可选，支持 {maid} {player} {text}；留空则原样发送）')),
            h('input', {
              type: 'text',
              style: INPUT,
              value: form.prefix,
              placeholder: '[Minecraft 女仆 {maid}] {text}',
              onChange: function (e) { setForm(Object.assign({}, form, { prefix: e.target.value })) },
            }),
          ),
          h(
            'div',
            { style: { display: 'flex', gap: 8 } },
            h(
              'label',
              { style: { flex: 1 } },
              h('span', { style: LABEL }, t('回复超时（毫秒）')),
              h('input', {
                type: 'number',
                style: INPUT,
                min: 5000,
                max: 3600000,
                step: 1000,
                value: form.replyTimeoutMs,
                onChange: function (e) { setForm(Object.assign({}, form, { replyTimeoutMs: e.target.value })) },
              }),
            ),
            h(
              'label',
              { style: { flex: 1 } },
              h('span', { style: LABEL }, t('模组连接端口（0 = 关闭）')),
              h('input', {
                type: 'number',
                style: INPUT,
                min: 0,
                max: 65535,
                step: 1,
                value: form.port,
                onChange: function (e) { setForm(Object.assign({}, form, { port: e.target.value })) },
              }),
            ),
          ),
          h('div', { style: { fontSize: 11.5, color: MUTED, marginTop: 6 } }, t('端口只监听 127.0.0.1；修改端口后需要把模组端站点的 URL 改成相同端口。')),
        ),

        h(
          'div',
          { style: CARD },
          h(
            'label',
            { style: { display: 'flex', alignItems: 'flex-start', gap: 8, cursor: 'pointer' } },
            h('input', {
              type: 'checkbox',
              checked: form.toolsEnabled === true,
              onChange: function (e) { setForm(Object.assign({}, form, { toolsEnabled: e.target.checked })) },
            }),
            h(
              'span',
              null,
              h('span', { style: { display: 'block', fontWeight: 600 } }, t('启用女仆函数（工具）')),
              h('span', { style: { display: 'block', fontSize: 11.5, color: MUTED, marginTop: 2 } }, t('开启后把车万女仆的 6 个工具（跟随/坐下/日程/工作模式/游戏上下文/技能）注册进 dsh 会话，并把车万女仆的函数提示词注入系统提示词；模型调用工具时会回到游戏里执行。关闭立即撤销。')),
            ),
          ),
          h('div', { style: { fontSize: 11.5, color: MUTED, marginTop: 6 } }, t('开启后先在游戏里给女仆发一条消息，模组才会把工具目录送过来。')),
        ),

        h(
          'div',
          { style: { display: 'flex', gap: 10, alignItems: 'center', marginBottom: 6 } },
          h('button', { type: 'button', style: isBusy ? Object.assign({}, BTN, { opacity: 0.5 }) : BTN, disabled: isBusy, onClick: save }, isBusy ? t('保存中…') : t('保存')),
          h('span', { style: { fontSize: 12, color: msg.indexOf('失败') >= 0 ? BAD : OK } }, msg),
        ),
      )
    }

    module.exports = {
      name: 'dsh-tlm-bridge',
      inject: ['slots'],
      apply(ctx) {
        var slots = ctx.slots || ctx.get('slots')
        if (slots === undefined) return
        ctx.effect(function () {
          return slots.inject('plugins.bundle.config', function () {
            return slots.register(
              { name: 'plugins.bundle.config', key: 'dsh-tlm-bridge' },
              function ConfigView(props) {
                if (props.view === 'summary') {
                  return h(
                    'div',
                    { style: { fontSize: 12, color: MUTED } },
                    props.t ? props.t('在 dsh 中选择会话，让 Minecraft《车万女仆》通过本机连接与其对话；可选启用女仆工具。') : '在 dsh 中选择会话，让 Minecraft《车万女仆》通过本机连接与其对话；可选启用女仆工具。',
                  )
                }
                return h(Panel, { t: props.t })
              },
            )
          })
        })
      },
    }

    return module.exports
  },
})