// Browser half of the root row: catalog refresh and recent Session pages.
window.__ModuleLoader__.load({
  id: 'dsh-issue-fixes',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useState } = React
    const NS = 'issue-fixes-reasoning-levels'
    const BUNDLE = 'dsh-issue-fixes'
    const SERVICE = 'issueFixesReasoningLevels'
    const zh = {
      'title': '模型推理目录订阅',
      'desc': '从 OpenAI Codex 与 models.dev 刷新 deepseek-* 与 gpt-* 的推理等级。默认每 3 天自动刷新一次。',
      'refresh': '手动刷新订阅',
      'refreshing': '正在刷新…',
      'sourceOk': '{label} 目录：已刷新 {count} 个模型',
      'sourceFail': '{label} 目录刷新失败：{error}',
      'updated': '推理等级已更新。',
      'unchanged': '推理等级没有变化。',
      'requestFailed': '刷新请求失败：{error}',
    }
    const en = {
      'title': 'Model reasoning catalog subscription',
      'desc': 'Refresh reasoning levels for deepseek-* and gpt-* from OpenAI Codex and models.dev. Automatic refresh runs every 3 days by default.',
      'refresh': 'Refresh subscription',
      'refreshing': 'Refreshing…',
      'sourceOk': '{label} catalog — models refreshed: {count}',
      'sourceFail': '{label} catalog refresh failed: {error}',
      'updated': 'Reasoning levels were updated.',
      'unchanged': 'Reasoning levels are unchanged.',
      'requestFailed': 'Refresh request failed: {error}',
    }
    const CSS = `
.dsh-ifr-root { display: grid; gap: 8px; font-size: 13px; line-height: 18px; }
.dsh-ifr-title { margin: 0; font-size: 13px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.dsh-ifr-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 12px; }
.dsh-ifr-desc { margin: 0; color: var(--dsw-alias-label-secondary); }
.dsh-ifr-button { box-sizing: border-box; display: inline-flex; align-items: center; justify-content: center; height: 28px; padding: 0 10px; border: 0; border-radius: var(--dsw-radius-sm); background: transparent; color: var(--dsw-alias-label-primary); font-size: 12px; line-height: 18px; cursor: pointer; box-shadow: inset 0 0 0 var(--dsh-hairline-width, 0.5px) var(--dsh-button-outline-color, var(--dsw-alias-border-l3)); }
@media (hover: hover) { .dsh-ifr-button:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); } }
.dsh-ifr-button:disabled { cursor: not-allowed; opacity: 0.4; }
.dsh-ifr-line { margin: 0; color: var(--dsw-alias-label-secondary); }
.dsh-ifr-error { margin: 0; color: var(--dsw-alias-state-error-primary); overflow-wrap: anywhere; }
`
    const contribution = {
      package: 'dsh-issue-fixes',
      descriptors: [{
        id: 'dsh-issue-fixes#issueFixesReasoningLevels/refresh',
        service: SERVICE,
        namespace: SERVICE,
        method: 'refresh',
        invocation: { kind: 'direct' },
        parameters: [],
        result: { mode: 'src-json' },
      }],
    }
    function errorText(error) {
      if (error !== null && typeof error === 'object' && typeof error.message === 'string') return error.message
      return String(error)
    }
    function sourceLabel(key) {
      if (key === 'openai') return 'gpt-*'
      if (key === 'deepseek') return 'deepseek-*'
      return key
    }
    function ResultView(props) {
      const { result, t } = props
      const rows = []
      if (result.error !== undefined) {
        rows.push(h('p', { key: 'request', className: 'dsh-ifr-error' },
          t('requestFailed', { error: result.error })))
      }
      const sources = result.sources
      if (sources !== undefined && sources !== null) {
        for (const key of ['openai', 'deepseek']) {
          const source = sources[key]
          if (source === undefined || source === null) continue
          rows.push(source.ok
            ? h('p', { key, className: 'dsh-ifr-line' },
              t('sourceOk', { label: sourceLabel(key), count: source.count }))
            : h('p', { key, className: 'dsh-ifr-error' },
              t('sourceFail', { label: sourceLabel(key), error: String(source.error ?? '') })))
        }
        if (result.error === undefined && (sources.openai?.ok || sources.deepseek?.ok)) {
          rows.push(h('p', { key: 'changed', className: 'dsh-ifr-line' },
            t(result.updated ? 'updated' : 'unchanged')))
        }
      }
      return rows
    }
    function RefreshSection(props) {
      const { t, refresh } = props
      const [state, setState] = useState({ busy: false, result: undefined })
      const run = useCallback(() => {
        setState({ busy: true, result: undefined })
        refresh().then((result) => {
          setState({ busy: false, result })
        })
      }, [refresh])
      return h('div', { className: 'dsh-ifr-root', 'aria-busy': state.busy },
        h('style', null, CSS),
        h('h4', { className: 'dsh-ifr-title' }, t('title')),
        h('div', { className: 'dsh-ifr-row' },
          h('p', { className: 'dsh-ifr-desc' }, t('desc')),
          h('button', {
            type: 'button',
            className: 'dsh-ifr-button',
            disabled: state.busy,
            onClick: run,
          }, state.busy ? t('refreshing') : t('refresh'))),
        state.busy ? h('progress', { 'aria-label': t('refreshing') }) : null,
        h('div', { role: 'status', 'aria-atomic': true },
          state.result === undefined ? null : h(ResultView, { result: state.result, t })))
    }
    const SESSION_CACHE_KEY = Symbol.for('dsh-issue-fixes.session-cache')

    function installSessionCache(sessions) {
      const originalRetain = sessions.retain
      if (originalRetain?.[SESSION_CACHE_KEY]) return
      const watches = new Map()
      const previews = new WeakSet()
      const warned = new Set()
      const warn = stage => {
        if (warned.has(stage)) return
        warned.add(stage)
        try { console.warn(`[dsh-issue-fixes] recent view cache: ${stage}; using native history`) } catch { /* Never interrupt navigation. */ }
      }
      if (typeof originalRetain !== 'function' || typeof sessions.binding !== 'function'
        || typeof sessions.retainInfo !== 'function') return warn('unsupported sessions service')

      function watch(binding, info) {
        const { session, eventSource } = binding
        let page
        const stop = () => {
          watches.delete(binding)
          page = undefined
          try { unsubscribe() } catch { warn('unsubscribe failed') }
        }
        // DSH publishes counts synchronously before disconnect() clears the window or open() starts.
        const unsubscribe = info.subscribe(() => {
          if (watches.get(binding) !== stop) return
          try {
            const { retainedBy, connectionCount } = info.getSnapshot()
            if (!retainedBy.recentViews || sessions.binding(binding.sessionId) !== binding) return stop()
            const state = session.getSnapshot()
            if (connectionCount) {
              if (page?.entries.length && state.openState === 'cold' && !eventSource.getSnapshot().entries.length) {
                previews.add(page.entries)
                eventSource.replace(page.entries, page.hasMore)
              }
              page = undefined
            } else if (!state.loadingOlder && state.historyLoadStatus === 'idle') {
              if (state.openState === 'open') session.bufferOlder()
              const window = eventSource.getSnapshot()
              // A rapid second departure may still be showing our previous preview.
              if (state.openState === 'open' || (state.openState === 'loading' && previews.has(window.entries))) page = window
            }
          } catch {
            stop()
            warn('history update failed')
          }
        })
        if (typeof unsubscribe !== 'function') throw new TypeError()
        watches.set(binding, stop)
        return stop
      }

      function retain(target, options) {
        if (!retain[SESSION_CACHE_KEY] || options?.source !== 'recentViews') return originalRetain.call(this, target, options)
        let stop
        try {
          const id = typeof target === 'string' ? target : target.childSessionId
          const binding = sessions.binding(id)
          const info = sessions.retainInfo(id)
          const state = binding?.session.getSnapshot()
          const source = binding?.eventSource
          const counts = info.getSnapshot()
          if (binding?.sessionId !== id || !state?.openState || typeof state.loadingOlder !== 'boolean' || !state.historyLoadStatus
            || typeof binding.session.bufferOlder !== 'function' || typeof source?.replace !== 'function'
            || !Array.isArray(source.getSnapshot().entries) || !counts.retainedBy || !(counts.connectionCount > 0)
            || typeof info.subscribe !== 'function') throw new TypeError()
          if (!watches.has(binding)) stop = watch(binding, info)
        } catch {
          warn('unsupported session binding')
          return originalRetain.call(this, target, options)
        }
        try {
          return originalRetain.call(this, target, { ...options, connection: false })
        } catch (error) {
          stop?.()
          throw error
        }
      }
      const descriptor = Object.getOwnPropertyDescriptor(sessions, 'retain')
      retain[SESSION_CACHE_KEY] = true
      try {
        Object.defineProperty(sessions, 'retain', { value: retain, configurable: true, writable: true })
      } catch {
        return warn('read-only sessions service')
      }
      return () => {
        retain[SESSION_CACHE_KEY] = false
        for (const stop of watches.values()) stop()
        if (sessions.retain !== retain) return
        if (descriptor) Object.defineProperty(sessions, 'retain', descriptor)
        else delete sessions.retain
      }
    }

    function registerUi(ctx, remote) {
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'issue-fixes-reasoning-levels: dictionaries')
      const refresh = async () => {
        try {
          const result = await remote.refresh()
          if (!result.ok) return { ok: false, updated: false, sources: {}, error: errorText(result.error) }
          return result.value
        } catch (error) {
          return { ok: false, updated: false, sources: {}, error: errorText(error) }
        }
      }
      ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
        name: 'plugins.bundle.config',
        key: BUNDLE,
        locale: NS,
        inject: () => ({ refresh }),
      }, RefreshSection))
    }
    async function apply(ctx) {
      const disposeRemote = await ctx.remote.$mount(contribution)
      const ui = ctx.inject(['remote.' + SERVICE, 'slots', 'locale'], (scope) => {
        registerUi(scope, scope.remote[SERVICE])
      })
      try {
        await ui
      } catch (error) {
        await ui.dispose()
        await disposeRemote()
        throw error
      }
      const cache = ctx.inject(['sessions'], scope => installSessionCache(scope.sessions))
      return async () => {
        await cache.dispose()
        try { await ui.dispose() } finally { await disposeRemote() }
      }
    }
    return { inject: ['remote', 'typert'], apply }
  },
})
