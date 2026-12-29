import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import * as modules from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MANUAL_REFRESH_METHOD, MANUAL_REFRESH_SERVICE } from '../lib/reasoning-levels.js'

let registration, cacheRegistration
test.before(async () => {
  globalThis.window = { __ModuleLoader__: { load(value) { registration = value } } }
  try {
    await import('../ui/recent-view-cache/client.js')
    cacheRegistration = registration
    await import('../ui/settings/client.js')
  } finally {
    delete globalThis.window
  }
})

function createHookRenderer() {
  const slots = []
  let cursor = 0
  let pending = []
  const React = {
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children }
    },
    useState(initial) {
      const index = cursor++
      if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial
      const set = next => {
        slots[index] = typeof next === 'function' ? next(slots[index]) : next
      }
      return [slots[index], set]
    },
    useEffect(fn, deps) {
      const index = cursor++
      const previous = slots[index]
      const changed = previous === undefined || deps === undefined || deps.length !== previous.length
        || deps.some((value, i) => !Object.is(value, previous[i]))
      if (changed) pending.push(fn)
      slots[index] = deps ?? []
    },
  }
  return {
    React,
    render(Component, props) {
      cursor = 0
      pending = []
      const tree = Component(props)
      return { tree, effects: pending }
    },
  }
}

function walkTree(node, visit) {
  if (node === null || node === undefined || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') return
  if (Array.isArray(node)) {
    for (const child of node) walkTree(child, visit)
    return
  }
  if (typeof node.type === 'function') {
    walkTree(node.type(node.props), visit)
    return
  }
  visit(node)
  for (const child of node.children ?? []) walkTree(child, visit)
}

function findNodes(tree, predicate) {
  const found = []
  walkTree(tree, node => { if (predicate(node)) found.push(node) })
  return found
}

function treeText(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(treeText).join(' ').trim()
  if (typeof node.type === 'function') return treeText(node.type(node.props))
  return (node.children ?? []).map(treeText).join(' ').trim()
}

const flush = async () => {
  for (let i = 0; i < 4; i++) await new Promise(resolve => setImmediate(resolve))
}

function makeHarness(overrides = {}) {
  const hooks = createHookRenderer()
  const mounted = []
  const dictionaries = []
  const slots = []
  const calls = []
  const config = overrides.config ?? {
    reasoning: { autoRefresh: true, reasoningModels: { local: { 'lab/gpt-6.3-astra': 'off' } } },
    glob: { timeoutMs: 45000, excludes: ['!temp/**'] },
    defaults: { autoRefresh: true, timeoutMs: 30000, excludes: [] },
  }
  const models = overrides.models ?? {
    providers: [
      {
        id: 'local',
        name: 'Local',
        models: [
          { id: 'lab/gpt-6.3-astra', name: 'lab/gpt-6.3-astra', matched: 'gpt-6.3-astra', levels: ['low', 'medium', 'high', 'ultra'] },
          { id: 'weird-local-model', name: 'weird-local-model', matched: null, levels: [] },
        ],
      },
      { id: 'empty', name: 'Empty provider', models: [] },
    ],
    catalogSize: 2,
  }
  const namespace = {
    async refresh() {
      calls.push(['refresh'])
      return { ok: true, value: {
        ok: true, updated: true,
        sources: { openai: { ok: true, count: 3 }, deepseek: { ok: true, count: 2 } },
      } }
    },
    async readConfig() {
      calls.push(['read'])
      return { ok: true, value: { ok: true, value: structuredClone(config) } }
    },
    async listModels() {
      calls.push(['models'])
      return { ok: true, value: { ok: true, value: structuredClone(models) } }
    },
    async updateConfig(section, patch) {
      calls.push(['update', section, structuredClone(patch)])
      if (section === 'reasoning') {
        config.reasoning = {
          ...config.reasoning,
          ...(Object.hasOwn(patch, 'autoRefresh') ? { autoRefresh: patch.autoRefresh } : {}),
          ...(Object.hasOwn(patch, 'reasoningModels') ? { reasoningModels: patch.reasoningModels } : {}),
        }
      } else {
        config.glob = {
          ...(patch.timeoutMs === null ? {} : { timeoutMs: patch.timeoutMs }),
          excludes: patch.excludes,
        }
      }
      return { ok: true, value: { ok: true, value: structuredClone(config[section]) } }
    },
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
  let remoteDisposed = false
  let uiDisposed = false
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
  const plugin = registration.factory((name) => {
    if (name === 'react') return hooks.React
    throw new Error('unexpected require ' + name)
  })
  return { hooks, mounted, dictionaries, slots, calls, config, models, namespace, ctx, plugin,
    disposed: () => ({ remoteDisposed, uiDisposed }) }
}

async function mountSection(harness) {
  const dispose = await harness.plugin.apply(harness.ctx)
  assert.equal(harness.slots.length, 1)
  const face = harness.slots[0].options.inject()
  const props = { t: key => key, ...face }
  const Section = harness.slots[0].component
  const first = harness.hooks.render(Section, props)
  for (const effect of first.effects) effect()
  await flush()
  return {
    dispose,
    props,
    Section,
    view: () => harness.hooks.render(Section, props).tree,
  }
}

test('browser half registers the Plugins page section and its remote contract', async () => {
  assert.ok(registration)
  for (const [dir, entry] of [['settings', registration], ['recent-view-cache', cacheRegistration]]) {
    const meta = JSON.parse(readFileSync(new URL(`../ui/${dir}/package.json`, import.meta.url), 'utf8'))
    assert.equal(entry.id, meta.name)
    assert.equal(meta.exports['./client'], './client.js')
    assert.equal(meta.dsh.client.platform, 'web')
  }

  const harness = makeHarness()
  const { dispose, Section } = await mountSection(harness)
  assert.equal(harness.mounted.length, 1)
  assert.equal(harness.mounted[0].package, registration.id)
  assert.deepEqual(harness.mounted[0].descriptors.map(d => d.method), [
    MANUAL_REFRESH_METHOD, 'readConfig', 'updateConfig', 'listModels',
  ])
  const read = harness.mounted[0].descriptors[1]
  assert.deepEqual(read.parameters, [])
  assert.equal(read.result.mode, 'src-json')
  const update = harness.mounted[0].descriptors[2]
  assert.deepEqual(update.parameters.map(parameter => [parameter.name, parameter.wire, parameter.source, parameter.codec.mode]), [
    ['section', 'section', 'json', 'strict'],
    ['patch', 'patch', 'json', 'strict'],
  ])
  for (const parameter of update.parameters) {
    assert.equal(typeof parameter.codec.create, 'function')
    assert.equal(typeof parameter.codec.create().parse, 'function')
  }

  assert.equal(harness.dictionaries.length, 1)
  const [namespaceName, dict] = harness.dictionaries[0]
  assert.equal(namespaceName, 'issue-fixes-reasoning-levels')
  assert.deepEqual(Object.keys(dict).sort(), ['en', 'zh'])
  assert.deepEqual(Object.keys(dict.zh).sort(), Object.keys(dict.en).sort())
  for (const [key, text] of Object.entries(dict.en)) {
    assert.ok(dict.zh[key].trim())
    assert.deepEqual(dict.zh[key].match(/\{\w+\}/g)?.sort(), text.match(/\{\w+\}/g)?.sort(), key)
  }
  assert.match(dict.en.desc, /shared patch/)
  assert.match(dict.zh.desc, /共享配置/)
  assert.equal(dict.en.refresh, 'Refresh subscription')
  assert.equal(dict.zh.refresh, '手动刷新订阅')

  assert.equal(harness.slots.length, 1)
  assert.equal(harness.slots[0].options.name, 'plugins.bundle.config')
  assert.equal(harness.slots[0].options.key, 'dsh-issue-fixes')
  assert.equal(harness.slots[0].options.locale, namespaceName)
  assert.equal(Section, harness.slots[0].component)
  const face = harness.slots[0].options.inject()
  assert.deepEqual(Object.keys(face).sort(), ['listModels', 'readConfig', 'refresh', 'updateConfig'])

  await dispose()
  assert.deepEqual(harness.disposed(), { remoteDisposed: true, uiDisposed: true })
})

test('tabs keep only manual-parameter features and hide empty providers', async () => {
  const harness = makeHarness()
  const { view, dispose } = await mountSection(harness)
  let tree = view()
  assert.equal(findNodes(tree, node => node.props?.className === 'dsh-ifr-root')[0].props['aria-busy'], false)
  const tabs = findNodes(tree, node => node.type === 'button' && node.props?.role === 'tab')
  assert.deepEqual(tabs.map(node => node.props['data-value']), ['reasoning', 'glob'])
  assert.equal(tabs[0].props['aria-selected'], true)
  assert.deepEqual(harness.calls.slice(0, 2).map(call => call[0]), ['read', 'models'])

  const textareas = () => findNodes(view(), node => node.type === 'textarea')
  const inputs = () => findNodes(view(), node => node.type === 'input')
  const switches = () => findNodes(view(), node => node.type === 'button' && node.props?.role === 'switch')
  const selects = () => findNodes(view(), node => node.type === 'select')
  const action = name => findNodes(view(), node => node.type === 'button' && node.props?.['data-action'] === name)[0]
  const switchTab = key => {
    findNodes(tree, node => node.type === 'button' && node.props?.['data-value'] === key)[0]
      .props.onClick({ currentTarget: { dataset: { value: key } } })
    tree = view()
  }

  // Models are listed, the empty provider is hidden, the configured override is selected, and an unmatched model stays off.
  assert.deepEqual(selects().map(node => node.props['aria-label']), ['local: lab/gpt-6.3-astra', 'local: weird-local-model'])
  assert.equal(findNodes(tree, node => treeText(node) === 'Empty provider').length, 0)
  assert.equal(selects()[0].props.value, 'off')
  assert.equal(selects()[1].props.value, '')
  assert.equal(selects()[1].children[1].props.disabled, true)
  const badgeTexts = findNodes(tree, node => node.props?.className?.includes('dsh-ifr-badge')).map(treeText)
  assert.ok(badgeTexts.includes('modelMatched'))
  assert.ok(badgeTexts.includes('modelUnmatched'))

  const autoRefresh = switches().find(node => node.props['aria-label'] === 'autoRefresh')
  assert.equal(autoRefresh.props['aria-checked'], true)
  autoRefresh.props.onClick()
  tree = view()
  assert.equal(switches().find(node => node.props['aria-label'] === 'autoRefresh').props['aria-checked'], false)
  selects()[0].props.onChange({ target: { value: 'on' } })
  action('save-reasoning').props.onClick()
  await flush()
  tree = view()
  assert.deepEqual(harness.calls.find(call => call[0] === 'update'), [
    'update',
    'reasoning',
    { autoRefresh: false, reasoningModels: { local: { 'lab/gpt-6.3-astra': 'on' } } },
  ])
  assert.ok(findNodes(tree, node => node.props?.role === 'status' && treeText(node) === 'saved').length > 0)

  action('reset-models').props.onClick()
  action('reset-auto').props.onClick()
  tree = view()
  assert.equal(selects()[0].props.value, '')
  assert.equal(switches().find(node => node.props['aria-label'] === 'autoRefresh').props['aria-checked'], true)
  assert.equal(action('reset-auto').props.disabled, true)
  assert.equal(action('reset-models').props.disabled, true)

  switchTab('glob')
  assert.equal(action('reset-timeout').props.disabled, false)
  assert.equal(action('reset-excludes').props.disabled, false)
  assert.equal(switches().length, 0)
  inputs()[0].props.onChange({ target: { value: '60000' } })
  textareas()[0].props.onChange({ target: { value: 'temp/**\n.vendor' } })
  action('save-glob').props.onClick()
  await flush()
  tree = view()
  assert.deepEqual(harness.calls.filter(call => call[0] === 'update').at(-1), [
    'update',
    'glob',
    { timeoutMs: 60000, excludes: ['temp/**', '.vendor'] },
  ])
  assert.equal(harness.config.glob.timeoutMs, 60000)
  assert.deepEqual(harness.config.glob.excludes, ['temp/**', '.vendor'])

  inputs()[0].props.onChange({ target: { value: '0' } })
  const updatesBefore = harness.calls.filter(call => call[0] === 'update').length
  action('save-glob').props.onClick()
  await flush()
  tree = view()
  assert.equal(harness.calls.filter(call => call[0] === 'update').length, updatesBefore)
  assert.ok(findNodes(tree, node => node.props?.role === 'alert' && treeText(node) === 'invalidTimeout').length > 0)

  action('reset-timeout').props.onClick()
  action('reset-excludes').props.onClick()
  tree = view()
  assert.equal(inputs()[0].props.value, '')
  assert.equal(textareas()[0].props.value, '')
  assert.equal(action('reset-timeout').props.disabled, true)
  assert.equal(action('reset-excludes').props.disabled, true)

  switchTab('reasoning')
  assert.equal(selects()[1].children[1].props.disabled, true)
  assert.ok(findNodes(tree, node => treeText(node) === 'otherNote').length > 0)

  dispose()
})

test('pending saves lock both tabs and do not overwrite a queued edit on completion', async t => {
  const harness = makeHarness()
  const { view, dispose } = await mountSection(harness)
  t.after(dispose)
  const action = name => findNodes(view(), node => node.props['data-action'] === name)[0].props
  const tabs = () => findNodes(view(), node => node.props.role === 'tab')
  const original = harness.namespace.updateConfig
  for (const section of ['reasoning', 'glob']) {
    const pending = Promise.withResolvers()
    harness.namespace.updateConfig = async (...args) => { await pending.promise; return original(...args) }
    if (section === 'glob') tabs()[1].props.onClick()
    const input = () => findNodes(view(), node => node.type === (section === 'glob' ? 'input' : 'select'))[0].props
    const queuedEdit = input().onChange
    const saving = action('save-' + section).onClick()
    const controls = findNodes(view(), node => ['input', 'select', 'textarea', 'button'].includes(node.type))
    assert.ok(controls.length > 4 && controls.every(node => node.props.disabled))
    tabs()[1].props.onClick()
    assert.equal(tabs().find(node => node.props['aria-selected']).props['data-value'], section)
    const value = section === 'glob' ? '60000' : 'on'
    queuedEdit({ target: { value } })
    pending.resolve()
    await saving
    assert.equal(input().value, value)
    assert.equal(action('save-' + section).disabled, false)
    assert.equal(findNodes(view(), node => node.props.role === 'status' && treeText(node) === 'saved').length, 0)
  }
})

test('a slow model list does not block glob settings or replace unsaved edits', async t => {
  const harness = makeHarness()
  const pending = Promise.withResolvers()
  harness.namespace.listModels = () => pending.promise
  const { view, dispose } = await mountSection(harness)
  t.after(dispose)
  assert.equal(findNodes(view(), node => node.type === 'progress').length, 1)
  findNodes(view(), node => node.props['data-value'] === 'glob')[0].props.onClick()
  const timeout = () => findNodes(view(), node => node.type === 'input')[0].props
  timeout().onChange({ target: { value: '1234' } })
  pending.resolve({ ok: true, value: { ok: true, value: harness.models } })
  await flush()
  assert.equal(timeout().value, '1234')
})

test('failed providers are visible alongside healthy models, not presented as empty', async t => {
  const harness = makeHarness()
  harness.models.providers.push({ id: 'broken', name: 'Broken', error: 'provider failure', models: [] })
  const { view, dispose } = await mountSection(harness)
  t.after(dispose)
  assert.match(treeText(view()), /Broken/)
  assert.match(treeText(view()), /providerFailed/)
  assert.doesNotMatch(treeText(view()), /Empty provider|noProviders/)
  assert.equal(findNodes(view(), node => node.type === 'select').length, 2)
  const listModels = harness.namespace.listModels
  harness.namespace.listModels = async () => ({ ok: true, value: { ok: false, code: 'unavailable' } })
  findNodes(view(), node => node.props['data-action'] === 'models-refresh')[0].props.onClick()
  await flush()
  assert.match(treeText(view()), /catalogUnavailable/)
  assert.doesNotMatch(treeText(view()), /noProviders|Broken/)
  harness.namespace.refresh = async () => ({ ok: true, value: { ok: false, code: 'unavailable', error: 'disabled' } })
  await findNodes(view(), node => node.props['data-action'] === 'refresh')[0].props.onClick()
  const status = findNodes(view(), node => node.props.role === 'status')[0]
  assert.equal(treeText(status), 'catalogUnavailable')
  harness.namespace.listModels = listModels
  findNodes(view(), node => node.props['data-action'] === 'models-refresh')[0].props.onClick()
  await flush()
  assert.doesNotMatch(treeText(view()), /catalogUnavailable/)
  assert.equal(findNodes(view(), node => node.type === 'select').length, 2)
})

test('manual refresh reloads model matches on full or partial success without resetting drafts', async () => {
  const harness = makeHarness()
  const { view, dispose, props } = await mountSection(harness)
  const refreshButton = () => findNodes(view(), node => node.type === 'button' && node.props?.['data-action'] === 'refresh')[0]

  const models = () => findNodes(view(), node => node.type === 'select')
  models()[0].props.onChange({ target: { value: 'on' } })
  const second = harness.models.providers[0].models[1]
  assert.equal(models()[1].children[1].props.disabled, true)
  second.matched = 'gpt-new'
  refreshButton().props.onClick()
  let tree = view()
  assert.equal(findNodes(tree, node => node.props?.className === 'dsh-ifr-root')[0].props['aria-busy'], true)
  assert.equal(findNodes(tree, node => node.type === 'progress')[0].props['aria-label'], 'refreshing')
  assert.equal(refreshButton().props.disabled, true)
  await flush()
  tree = view()
  assert.equal(findNodes(tree, node => node.type === 'progress').length, 0)
  const status = findNodes(tree, node => node.props?.role === 'status' && node.props?.['aria-atomic'] === true)[0]
  assert.match(treeText(status), /sourceOk/)
  assert.match(treeText(status), /updated/)
  assert.equal(models()[1].children[1].props.disabled, false)
  assert.equal(models()[0].props.value, 'on')

  second.matched = null
  harness.namespace.refresh = async () => ({
    ok: true,
    value: {
      ok: false,
      updated: false,
      sources: { openai: { ok: false, error: 'offline' }, deepseek: { ok: true, count: 1 } },
    },
  })
  refreshButton().props.onClick()
  await flush()
  tree = view()
  const failedStatus = findNodes(tree, node => node.props?.role === 'status' && node.props?.['aria-atomic'] === true)[0]
  assert.match(treeText(failedStatus), /sourceFail/)
  assert.match(treeText(failedStatus), /sourceOk/)
  assert.match(treeText(failedStatus), /unchanged/)
  assert.equal(models()[1].children[1].props.disabled, true)
  assert.equal(models()[0].props.value, 'on')
  assert.equal(harness.calls.filter(([type]) => type === 'models').length, 3)
  harness.namespace.refresh = async () => { throw new Error('offline') }
  await refreshButton().props.onClick()
  assert.equal(harness.calls.filter(([type]) => type === 'models').length, 3)
  assert.match(treeText(view()), /requestFailed/)
  assert.equal(refreshButton().props.disabled, false)
  assert.ok(props.t('refresh'))
  dispose()
})

test('installed DSH displays reasoning separately while keeping named overrides on its single Loader row', {
  skip: !process.env.DSH_INSTALL_DIR && 'DSH_INSTALL_DIR is not set',
}, async () => {
  const resolve = modules.createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json')).resolve
  const { composeEntries, loadOverlayPatches, readPluginMeta } = await import(resolve('@deepseek-ai/dsh-app-boot'))
  const patch = loadOverlayPatches('dsh', fileURLToPath(new URL('../cordis.patch.yml', import.meta.url)))
  const components = patches => composeEntries([patches], message => assert.fail(message))
    .flatMap(row => row.group ? row.config : [row])
  const declared = components(patch.filter(item => item.insert))
  assert.equal(declared.length, 6)
  assert.ok(declared.every(row => row.name.startsWith('dsh-issue-fixes/')))
  const id = 'issue-fixes-reasoning-levels'
  const row = declared.find(row => row.id === id)
  assert.equal(row.name, 'dsh-issue-fixes/reasoning-levels')
  const bundle = readPluginMeta('dsh-issue-fixes', import.meta.url)
  const reasoning = readPluginMeta(row.name, import.meta.url)
  assert.equal(bundle.error, undefined)
  assert.equal(reasoning.error, undefined)
  assert.equal(bundle.title.zh, 'DSH 问题修复合集')
  assert.deepEqual(reasoning.title, { en: 'Reasoning levels', zh: '推理等级' })
  for (const locale of ['en', 'zh']) {
    assert.match(reasoning.description[locale], /GPT.*DeepSeek/)
    assert.notEqual(reasoning.description[locale], bundle.description[locale])
  }
  const legacy = { id, name: 'dsh-issue-fixes', disabled: true,
    config: { autoRefresh: false, sourceUrl: 'https://example.test/custom', refreshIntervalMs: 60000 } }
  const effective = components([...patch, legacy])
  assert.deepEqual(effective.map(row => row.id), declared.map(row => row.id))
  assert.deepEqual(effective.filter(row => row.id === id), [legacy])
})

test('installed DSH loads Web entries only for enabled subpaths', {
  skip: !process.env.DSH_INSTALL_DIR && 'DSH_INSTALL_DIR is not set',
}, async () => {
  const resolve = modules.createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json')).resolve
  const { Context } = await import(resolve('@deepseek-ai/cordis'))
  const { Loader } = await import(resolve('@deepseek-ai/cordis-plugin-loader'))
  const { composeEntries, loadOverlayPatches } = await import(resolve('@deepseek-ai/dsh-app-boot'))
  const { ClientModuleRegistry } = await import(resolve('@deepseek-ai/dsh-client-modules'))
  const patch = loadOverlayPatches('dsh', fileURLToPath(new URL('../cordis.patch.yml', import.meta.url)))
  const data = composeEntries([patch], message => assert.fail(message))
  const web = data.filter(row => ['issue-fixes-recent-view-cache', 'issue-fixes-settings'].includes(row.id))
  assert.deepEqual(web.map(row => row.name).sort(), ['dsh-issue-fixes/recent-view-cache', 'dsh-issue-fixes/settings'])
  // Resolve self-references and file URLs without writing Loader's resolver helper.
  class MemoryLoader extends Loader { import(specifier) { return import(specifier) } }
  const ctx = new Context()
  try {
    await ctx.plugin(MemoryLoader, { baseUrl: import.meta.url })
    for (const row of web) await ctx.loader.create(row)
    await ctx.loader.await()
    await ctx.plugin(ClientModuleRegistry)
    const check = (settings, cache) => {
      const ids = ctx.clientModules.graph().entries.map(row => row.id)
      assert.equal(ids.includes(registration.id), settings)
      assert.equal(ids.includes(cacheRegistration.id), cache)
      assert.equal(Boolean(ctx.get(MANUAL_REFRESH_SERVICE)), settings)
      assert.equal([...ctx.loader.entries()].length, web.length + Number(settings) + Number(cache))
    }
    for (const [settings, cache] of [[true, true], [false, true], [false, false], [true, false], [true, true]]) {
      await ctx.loader.update('issue-fixes-settings', { disabled: !settings })
      await ctx.loader.update('issue-fixes-recent-view-cache', { disabled: !cache })
      await ctx.loader.await()
      check(settings, cache)
    }
    for (const row of web) {
      await ctx.loader.resolve(row.id).fiber.restart()
      check(true, true)
    }
    const fibers = web.map(row => ctx.loader.resolve(row.id).fiber)
    for (const row of web) ctx.loader.remove(row.id)
    await Promise.all(fibers.map(fiber => fiber.await()))
    assert.deepEqual([...ctx.loader.entries()], [])
    assert.deepEqual(ctx.clientModules.graph().entries, [])
    assert.equal(ctx.get(MANUAL_REFRESH_SERVICE), undefined)
  } finally { await ctx.fiber.dispose() }
})

function mountCache(sessions) {
  const cache = cacheRegistration.factory()
  assert.deepEqual(cache.inject, ['sessions'])
  return cache.apply({ sessions })
}

test('cache does not need plugin-manager queries or the settings row, and unload restores retain', async () => {
  const native = (_, options) => options
  const sessions = { retain: native, binding: () => ({}), retainInfo: () => ({}) }
  const { dispose } = await mountSection(makeHarness())
  assert.equal(sessions.retain, native)
  const stop = mountCache(sessions)
  const wrapped = sessions.retain
  assert.notEqual(wrapped, native)
  await dispose()
  assert.equal(sessions.retain, wrapped)
  stop()
  assert.equal(sessions.retain, native)
  const stopAgain = mountCache(sessions)
  assert.notEqual(sessions.retain, wrapped)
  stopAgain()
  assert.equal(sessions.retain, native)
})

test('missing session interfaces preserve native connection options and warn only once', async t => {
  const warn = t.mock.method(console, 'warn', () => {})
  const native = (_, options) => options
  const sessions = { retain: native, binding: () => ({}), retainInfo: () => ({}) }
  const dispose = await mountCache(sessions)
  const wrapped = sessions.retain
  const options = { source: 'recentViews' }
  assert.equal(sessions.retain('private-id', options), options)
  assert.equal(sessions.retain('private-id', options), options)
  assert.equal(warn.mock.callCount(), 1)
  assert.doesNotMatch(warn.mock.calls[0].arguments.join(' '), /private-id/)
  await dispose()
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
