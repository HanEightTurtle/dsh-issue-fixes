window.__ModuleLoader__.load({
  id: 'dsh-issue-fixes-recent-view-cache',
  factory() {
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

    return { inject: ['sessions'], apply: ctx => installSessionCache(ctx.sessions) }
  },
})
