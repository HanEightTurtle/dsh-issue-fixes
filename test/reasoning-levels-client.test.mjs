import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { MANUAL_REFRESH_METHOD, MANUAL_REFRESH_SERVICE } from '../lib/reasoning-levels.js'

test('browser half registers the Plugins page section and calls the host refresh method', async () => {
  let registration
  globalThis.window = {
    __ModuleLoader__: {
      load(value) {
        registration = value
      },
    },
  }
  try {
    await import('../ui/client.js')
  } finally {
    delete globalThis.window
  }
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
