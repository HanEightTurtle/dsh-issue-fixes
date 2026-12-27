import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import * as modules from 'node:module'
import { dirname, join } from 'node:path'
import { MANUAL_REFRESH_METHOD, MANUAL_REFRESH_SERVICE } from '../lib/reasoning-levels.js'

let registration
test.before(async () => {
  globalThis.window = { __ModuleLoader__: { load(value) { registration = value } } }
  try {
    await import('../ui/client.js')
  } finally {
    delete globalThis.window
  }
})

test('browser half registers the Plugins page section even without the optional sessions service', async () => {
  assert.ok(registration)
  const meta = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(registration.id, meta.name)
  assert.equal(meta.exports['./client'], './ui/client.js')
  assert.equal(meta.dsh.client.platform, 'web')
  const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  assert.match(patch, new RegExp('^\\s+name:\\s*' + meta.name + '\\s*$', 'm'))

  let viewState
  const React = {
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children }
    },
    useState(initial) {
      return [viewState ?? initial, next => { viewState = next }]
    },
    useCallback(callback) {
      return callback
    },
  }
  const plugin = registration.factory((name) => {
    if (name === 'react') return React
    throw new Error('unexpected require ' + name)
  })
  assert.equal(typeof plugin.apply, 'function')
  assert.deepEqual(plugin.inject, ['remote', 'typert'])

  const mounted = []
  const dictionaries = []
  const slots = []
  let remoteDisposed = false
  let uiDisposed = false
  const namespace = {
    refresh: async () => ({
      ok: true,
      value: {
        ok: true,
        updated: true,
        sources: { openai: { ok: true, count: 3 }, deepseek: { ok: true, count: 2 } },
      },
    }),
  }
  const scope = {
    effect(run) {
      return run()
    },
    locale: {
      register(namespaceName, value) {
        dictionaries.push([namespaceName, value])
        return () => {}
      },
    },
    slots: {
      inject(name, register) {
        assert.equal(name, 'plugins.bundle.config')
        return register()
      },
      register(options, component) {
        slots.push({ options, component })
        return () => {}
      },
    },
    remote: { [MANUAL_REFRESH_SERVICE]: namespace },
  }
  const ctx = {
    remote: {
      async $mount(contribution) {
        mounted.push(contribution)
        return async () => {
          remoteDisposed = true
        }
      },
    },
    inject(names, callback) {
      if (names[0] === 'sessions') return { dispose() {} }
      assert.deepEqual(names, ['remote.' + MANUAL_REFRESH_SERVICE, 'slots', 'locale'])
      callback(scope)
      return Object.assign(Promise.resolve(), {
        dispose: async () => {
          uiDisposed = true
        },
      })
    },
  }
  const dispose = await plugin.apply(ctx)
  assert.equal(mounted.length, 1)
  assert.equal(mounted[0].package, 'dsh-issue-fixes')
  assert.equal(mounted[0].descriptors.length, 1)
  const descriptor = mounted[0].descriptors[0]
  assert.equal(descriptor.service, MANUAL_REFRESH_SERVICE)
  assert.equal(descriptor.namespace, MANUAL_REFRESH_SERVICE)
  assert.equal(descriptor.method, MANUAL_REFRESH_METHOD)
  assert.equal(descriptor.invocation.kind, 'direct')
  assert.deepEqual(descriptor.parameters, [])
  assert.equal(descriptor.result.mode, 'src-json')

  assert.equal(dictionaries.length, 1)
  const [namespaceName, dict] = dictionaries[0]
  assert.equal(namespaceName, 'issue-fixes-reasoning-levels')
  assert.deepEqual(Object.keys(dict.zh).sort(), Object.keys(dict.en).sort())
  assert.equal(dict.zh.refresh, '手动刷新订阅')

  assert.equal(slots.length, 1)
  assert.equal(slots[0].options.name, 'plugins.bundle.config')
  assert.equal(slots[0].options.key, 'dsh-issue-fixes')
  assert.equal(slots[0].options.locale, namespaceName)
  const face = slots[0].options.inject()
  const result = await face.refresh()
  assert.deepEqual(result, {
    ok: true,
    updated: true,
    sources: { openai: { ok: true, count: 3 }, deepseek: { ok: true, count: 2 } },
  })
  const render = () => slots[0].component({ t: key => key, refresh: face.refresh })
  const tree = render()
  const row = tree.children.find(child => child?.props?.className === 'dsh-ifr-row')
  const button = row.children.find(child => child?.type === 'button')
  assert.equal(button.props.disabled, false)
  assert.equal(button.children.at(-1), 'refresh')
  assert.equal(tree.children.at(-1).props.role, 'status')
  button.props.onClick()
  const busy = render()
  assert.equal(busy.props['aria-busy'], true)
  assert.equal(busy.children.find(child => child?.type === 'progress').props['aria-label'], 'refreshing')
  assert.equal(busy.children.find(child => child?.props?.className === 'dsh-ifr-row').children.at(-1).props.disabled, true)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(viewState.busy, false)
  assert.deepEqual(viewState.result, result)

  const feedback = result => {
    viewState = { busy: false, result }
    const status = render().children.at(-1)
    const view = status.children[0]
    return view.type(view.props).map(row => row.children[0])
  }
  const fail = { ok: false, error: 'offline' }
  const sources = { openai: fail, deepseek: { ok: true, count: 1 } }
  assert.deepEqual(feedback({ sources, updated: false }), ['sourceFail', 'sourceOk', 'unchanged'])
  assert.deepEqual(feedback({ sources, updated: true }), ['sourceFail', 'sourceOk', 'updated'])
  assert.deepEqual(feedback({ sources: { openai: fail, deepseek: fail } }), ['sourceFail', 'sourceFail'])
  assert.deepEqual(feedback({ sources: {}, error: 'offline' }), ['requestFailed'])

  namespace.refresh = async () => ({ ok: false, error: new Error('access denied') })
  assert.deepEqual(await face.refresh(), {
    ok: false,
    updated: false,
    sources: {},
    error: 'access denied',
  })
  namespace.refresh = async () => {
    throw new Error('boom')
  }
  assert.deepEqual(await face.refresh(), {
    ok: false,
    updated: false,
    sources: {},
    error: 'boom',
  })

  await dispose()
  assert.equal(remoteDisposed, true)
  assert.equal(uiDisposed, true)
})

function mountCache(sessions, disposeRemote = () => {}) {
  return registration.factory(() => ({})).apply({
    remote: { $mount: async () => disposeRemote },
    inject(names, callback) {
      const stop = names[0] === 'sessions' ? callback({ sessions }) : undefined
      return { dispose() { stop?.() } }
    },
  })
}

test('missing session interfaces preserve native connection options and warn only once', async t => {
  const warn = t.mock.method(console, 'warn', () => {})
  const native = (_, options) => options
  const sessions = { retain: native, binding: () => ({}), retainInfo: () => ({}) }
  const dispose = await mountCache(sessions, () => { throw new Error('remote cleanup failed') })
  const wrapped = sessions.retain
  const options = { source: 'recentViews' }
  assert.equal(sessions.retain('private-id', options), options)
  assert.equal(sessions.retain('private-id', options), options)
  assert.equal(warn.mock.callCount(), 1)
  assert.doesNotMatch(warn.mock.calls[0].arguments.join(' '), /private-id/)
  await assert.rejects(dispose, /remote cleanup failed/)
  assert.equal(sessions.retain, native)
  sessions.binding = () => assert.fail('an unloaded wrapper must stay inert')
  assert.equal(wrapped('child', options), options)
})

test('recent pages follow retention, not the lifetime of a draft or an in-flight page request', async () => {
  const listeners = new Set()
  let entries
  let counts
  const state = { openState: 'open', loadingOlder: false, historyLoadStatus: 'idle' }
  const binding = {
    sessionId: 'child',
    session: { getSnapshot: () => state, bufferOlder() { entries = entries.slice(-2) } },
    eventSource: { getSnapshot: () => ({ entries }), replace(page) { entries = page } },
  }
  const sessions = {
    retain: (_, options) => options,
    binding: id => id === binding.sessionId ? binding : undefined,
    retainInfo: () => ({ getSnapshot: () => counts, subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) } }),
  }
  function publish(retainedBy, connectionCount) {
    counts = { retainedBy, connectionCount }
    for (const listener of listeners) listener()
  }
  const dispose = await mountCache(sessions)
  for (const scenario of ['return', 'evict', 'paging', 'pendingConsumption', 'unload']) {
    entries = [1, 2, 3]
    state.openState = 'open'
    state.loadingOlder = scenario === 'paging'
    state.historyLoadStatus = scenario === 'pendingConsumption' ? 'pendingConsumption' : 'idle'
    publish({ mainView: 1 }, 1)
    const options = sessions.retain({ childSessionId: 'child' }, { source: 'recentViews' })
    assert.equal(options.connection, false)
    publish({ recentViews: 1, draft: 1 })
    state.openState = 'cold'
    entries = []
    if (scenario === 'evict') publish({ draft: 1 })
    if (scenario === 'unload') await dispose()
    publish({ mainView: 1, recentViews: 1 }, 1)
    assert.deepEqual(entries, scenario === 'return' ? [2, 3] : [])
    publish({ mainView: 1 }, 1)
    assert.equal(listeners.size, 0)
  }
})

test('installed DSH shares the real opening and late disconnect cannot roll the cached window back', {
  skip: !process.env.DSH_INSTALL_DIR || !modules.registerHooks,
}, async t => {
  const resolve = modules.createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json')).resolve
  const dir = join(dirname(resolve('@deepseek-ai/dsh-api-session-controller/package.json')), 'lib/types/client/sessions')
  // Keep DSH's Session, reference counting and event source; replace only browser plumbing and transport.
  const stubs = new Map([
    ['@deepseek-ai/dsh-client-store', `export function notifySubscribers(set){ for (const fn of set) fn() }
      export function createSnapshotStore(state){ return { getSnapshot: () => state, set(value){ state = value } } }`],
    ['@deepseek-ai/dsh-api-gateway/client', 'export function isRemoteFailure(){ return true }'],
    ['../transport.js', `export class SessionEventStream {
      constructor(remote){ this.remote = remote } open(){ return this.remote.opening }
      dispose(){ return this.remote.teardown } bufferOlder(){}
    }`],
    ['../scope.js', 'export function createScope(){ return {ctx:{effect(){}},fiber:{}} } export function scopeIdentityOf(){} export function scopeOf(){}'],
    ['./manager.js', `export class SessionManager {
      constructor(remote){ this.remote = remote } get(){ return this.remote.session }
      resolveTarget(id){ return id } subscribe(){} subagentAddress(){}
    }`],
  ])
  const hooks = modules.registerHooks({ resolve(specifier, context, next) {
    if (!stubs.has(specifier) || !context.parentURL?.includes('dsh-api-session-controller/lib/types/client/')) return next(specifier, context)
    return { url: 'data:text/javascript,' + encodeURIComponent(stubs.get(specifier)), shortCircuit: true }
  } })
  t.after(() => hooks.deregister())
  const { Session } = await import(join(dir, 'session.js'))
  const { ClientSessions } = await import(join(dir, 'service.js'))
  const remote = {}
  const sessions = new ClientSessions({ effect() {}, reflect: { provide() {} } }, remote)
  const session = remote.session = new Session('synthetic', remote)
  const dispose = await mountCache(sessions)
  t.after(dispose)
  const show = () => sessions.retain(session.sessionId, { source: 'mainView', facets: { conversation: true } })
  const leave = () => sessions.retain(session.sessionId, { source: 'recentViews' })
  const put = seq => session.eventSource.replace([{ type: 'event', event: { seq, type: 'turn/start' } }], false)
  const peek = () => session.eventSource.getSnapshot().entries[0]?.event.seq
  let main = show()
  await main.ready
  put(21)
  let recent = leave()
  const old = Promise.withResolvers()
  remote.teardown = old.promise
  main.release()
  assert.equal(session.getSnapshot().openState, 'cold')
  assert.equal(peek(), undefined)
  remote.teardown = undefined
  main = show()
  recent.release()
  await main.ready
  put(31)
  recent = leave()
  main.release()
  old.resolve()
  await new Promise(resolve => setImmediate(resolve))
  const opening = Promise.withResolvers()
  remote.opening = opening.promise
  main = show()
  recent.release()
  assert.equal(peek(), 31)
  assert.equal(session.getSnapshot().openState, 'loading')
  recent = leave()
  main.release()
  main = show()
  recent.release()
  assert.equal(peek(), 31)
  assert.equal(session.getSnapshot().openState, 'loading')
  const other = sessions.retain(session.sessionId, { source: 'workspaceOperation' })
  let ready = false
  other.ready.then(() => { ready = true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(ready, false)
  put(32)
  opening.resolve()
  await Promise.all([main.ready, other.ready])
  assert.equal(peek(), 32)
  assert.equal(session.getSnapshot().openState, 'open')
})
