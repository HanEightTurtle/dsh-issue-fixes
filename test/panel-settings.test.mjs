import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  LIST_MODELS_METHOD,
  MANUAL_REFRESH_METHOD,
  MANUAL_REFRESH_SERVICE,
  READ_CONFIG_METHOD,
  UPDATE_CONFIG_METHOD,
  installPanelSettings,
  mergeGlobConfig,
  mergeReasoningConfig,
  readGlobConfig,
  readReasoningConfig,
  readReasoningOverrides,
} from '../lib/panel-settings.js'
import { apply as applySettings } from '../lib/settings.js'

test('panel config readers normalize legacy and map overrides and report defaults', () => {
  assert.deepEqual(readReasoningConfig(undefined), { autoRefresh: true, reasoningModels: {} })
  for (const autoRefresh of ['false', 'true', null, 1]) {
    const displayed = readReasoningConfig({ autoRefresh })
    assert.equal(displayed.autoRefresh, false)
    assert.deepEqual(mergeReasoningConfig({ autoRefresh }, displayed), { autoRefresh: false })
  }
  assert.deepEqual(readReasoningConfig({
    autoRefresh: false,
    reasoningModels: {
      gateway: { 'lab/gpt-6.3-astra': 'on', 'deepseek-flash': 'off' },
      legacy: ['old-model', ' '],
      bad: [false],
      ' ': ['x'],
    },
  }), {
    autoRefresh: false,
    reasoningModels: {
      gateway: { 'lab/gpt-6.3-astra': 'on', 'deepseek-flash': 'off' },
      legacy: { 'old-model': 'on' },
    },
  })
  assert.deepEqual(readReasoningOverrides({ local: { a: true, b: false, c: 'on', d: 'off', e: 'invalid' } }), {
    local: { a: 'on', b: 'off', c: 'on', d: 'off' },
  })
  assert.deepEqual(readGlobConfig(undefined), { excludes: [] })
  assert.deepEqual(readGlobConfig({
    timeoutMs: 45000,
    excludes: ['temp/**', '!temp/**', 'temp/**', '!', '', 'has\0null'],
  }), { timeoutMs: 45000, excludes: ['temp/**', '!temp/**'] })
  assert.deepEqual(readGlobConfig({ timeoutMs: 0, excludes: 'bad' }), { excludes: [] })
  assert.deepEqual(readGlobConfig({ timeoutMs: 2_147_483_648 }), { excludes: [] })
})

test('panel config merges validate patches, preserve unrelated fields, and drop defaults', () => {
  const current = {
    sourceUrl: 'https://example.test/codex.json',
    autoRefresh: false,
    reasoningModels: { old: ['old-model'] },
  }
  assert.deepEqual(mergeReasoningConfig(current, {
    autoRefresh: true,
    reasoningModels: { gateway: { ' lab/gpt-6.3-astra ': 'on', 'deepseek-flash': 'off' } },
  }), {
    sourceUrl: 'https://example.test/codex.json',
    reasoningModels: { gateway: { 'lab/gpt-6.3-astra': 'on', 'deepseek-flash': 'off' } },
  })
  assert.deepEqual(mergeReasoningConfig({ autoRefresh: false }, { autoRefresh: true, reasoningModels: {} }), {})
  assert.deepEqual(mergeReasoningConfig({ reasoningModels: { old: ['old-model'] } }, { reasoningModels: { gateway: {} } }), {})
  for (const patch of [
    null,
    { extra: true },
    { autoRefresh: 'false' },
    { reasoningModels: [] },
    { reasoningModels: { gateway: ['model'] } },
    { reasoningModels: { gateway: { model: 'yes' } } },
    { reasoningModels: { gateway: { model: true } } },
    { reasoningModels: { ' ': { model: 'on' } } },
    { reasoningModels: { gateway: { ' ': 'on' } } },
  ]) {
    assert.throws(() => mergeReasoningConfig(current, patch), TypeError)
  }

  const globCurrent = { timeoutMs: 5000, excludes: ['old/**'], other: 1 }
  assert.deepEqual(mergeGlobConfig(globCurrent, {
    timeoutMs: 45000,
    excludes: [' temp/** ', 'temp/**', '.vendor'],
  }), {
    timeoutMs: 45000,
    excludes: ['temp/**', '.vendor'],
    other: 1,
  })
  assert.deepEqual(mergeGlobConfig(globCurrent, { timeoutMs: null, excludes: [] }), { other: 1 })
  assert.deepEqual(mergeGlobConfig({}, { excludes: [] }), {})
  for (const patch of [
    null,
    { other: true },
    { timeoutMs: 0 },
    { timeoutMs: 1.5 },
    { timeoutMs: 2_147_483_648 },
    { excludes: 'temp/**' },
    { excludes: [''] },
    { excludes: ['!'] },
    { excludes: ['has\0null'] },
    { excludes: [1] },
  ]) {
    assert.throws(() => mergeGlobConfig(globCurrent, patch), TypeError)
  }
})

function makeServiceContext() {
  const rows = new Map([
    ['issue-fixes-reasoning-levels', {
      options: {
        id: 'issue-fixes-reasoning-levels',
        name: 'dsh-issue-fixes',
        config: {
          sourceUrl: 'https://example.test/codex.json',
          autoRefresh: false,
          reasoningModels: { gateway: ['lab/gpt-6.3-astra'] },
        },
      },
    }],
    ['issue-fixes-glob-resilient', {
      options: {
        id: 'issue-fixes-glob-resilient',
        name: 'dsh-issue-fixes/glob-resilient',
        config: { timeoutMs: 45000, excludes: ['temp/**'], keep: true },
      },
    }],
  ])
  const writes = []
  const provided = new Map()
  const editor = {
    entries: () => [...rows.values()],
    async editRow(entry, change) {
      const current = structuredClone(entry.options.config ?? {})
      const next = change(current, {})
      writes.push([entry.options.id, structuredClone(next)])
      entry.options.config = next
    },
  }
  const ctx = {
    get(name) { return name === 'configEditor' ? editor : undefined },
    provide(name, value) {
      provided.set(name, value)
      return () => {
        if (provided.get(name) === value) provided.delete(name)
      }
    },
    logger: { warn() {} },
  }
  return { ctx, rows, writes, provided }
}

test('panel service reads and saves row config through configEditor without touching manual config files', async () => {
  const { ctx, rows, writes, provided } = makeServiceContext()
  const dispose = installPanelSettings(ctx, {
    refresh: async () => ({ ok: true }),
    listModels: async () => ({
      ok: true,
      value: {
        providers: [{
          id: 'gateway',
          name: 'Gateway',
          models: [{ id: 'lab/gpt-6.3-astra', name: 'lab/gpt-6.3-astra', matched: 'gpt-6.3-astra', levels: ['low', 'ultra'] }],
        }],
        catalogSize: 1,
      },
    }),
  })
  const service = provided.get(MANUAL_REFRESH_SERVICE)
  assert.ok(service)
  assert.equal(service.typertRemote.service, service)
  assert.equal(service.typertRemote.serviceKey, MANUAL_REFRESH_SERVICE)
  assert.equal(service.typertRemote.namespace, MANUAL_REFRESH_SERVICE)
  const marker = Object.getOwnPropertyDescriptor(
    Object.getPrototypeOf(service),
    '@deepseek-ai/dsh-typert-protocol/remote-methods',
  )
  assert.deepEqual(marker.value.methods.map(method => method.method), [
    MANUAL_REFRESH_METHOD, READ_CONFIG_METHOD, UPDATE_CONFIG_METHOD, LIST_MODELS_METHOD,
  ])

  assert.deepEqual(await service.readConfig(), {
    ok: true,
    value: {
      reasoning: {
        autoRefresh: false,
        reasoningModels: { gateway: { 'lab/gpt-6.3-astra': 'on' } },
      },
      glob: { timeoutMs: 45000, excludes: ['temp/**'] },
      defaults: { autoRefresh: true, timeoutMs: 30000, excludes: [] },
    },
  })
  assert.deepEqual(await service.listModels(), {
    ok: true,
    value: {
      providers: [{
        id: 'gateway',
        name: 'Gateway',
        models: [{ id: 'lab/gpt-6.3-astra', name: 'lab/gpt-6.3-astra', matched: 'gpt-6.3-astra', levels: ['low', 'ultra'] }],
      }],
      catalogSize: 1,
    },
  })
  assert.deepEqual(await service.updateConfig('reasoning', {
    autoRefresh: true,
    reasoningModels: { local: { 'lab/gpt-6.3-astra': 'on', 'deepseek-flash': 'off' } },
  }), {
    ok: true,
    value: {
      autoRefresh: true,
      reasoningModels: { local: { 'lab/gpt-6.3-astra': 'on', 'deepseek-flash': 'off' } },
    },
  })
  assert.deepEqual(writes.at(-1), [
    'issue-fixes-reasoning-levels',
    {
      sourceUrl: 'https://example.test/codex.json',
      reasoningModels: { local: { 'lab/gpt-6.3-astra': 'on', 'deepseek-flash': 'off' } },
    },
  ])
  assert.deepEqual(await service.updateConfig('glob', { timeoutMs: null, excludes: ['.vendor'] }), {
    ok: true,
    value: { excludes: ['.vendor'] },
  })
  assert.equal(rows.get('issue-fixes-glob-resilient').options.config.keep, true)

  const beforeWrites = writes.length
  assert.deepEqual(await service.updateConfig('glob', { timeoutMs: 0 }), {
    ok: false,
    code: 'invalid-config',
    error: 'timeoutMs must be a positive integer within the timer range',
  })
  assert.deepEqual(await service.updateConfig('missing', {}), {
    ok: false,
    code: 'invalid-section',
    error: 'unknown settings section: missing',
  })
  assert.equal(writes.length, beforeWrites)
  dispose()
  assert.equal(provided.has(MANUAL_REFRESH_SERVICE), false)
})

test('a save validates exclusions once and applies resets to the latest row', async t => {
  const { ctx, rows, provided } = makeServiceContext()
  t.after(installPanelSettings(ctx, {}))
  const service = provided.get(MANUAL_REFRESH_SERVICE)
  const excludes = [' vendor/** ', 'temp/**', 'vendor/**']
  let passes = 0
  excludes[Symbol.iterator] = function () {
    passes++
    return this.values()
  }
  const editor = ctx.get('configEditor')
  const editRow = editor.editRow
  editor.editRow = (entry, change) => {
    entry.options.config.keep = 'updated while waiting'
    return editRow(entry, change)
  }
  assert.equal((await service.updateConfig('glob', { timeoutMs: null, excludes })).ok, true)
  assert.equal(passes, 1)
  assert.deepEqual(rows.get('issue-fixes-glob-resilient').options.config, {
    excludes: ['vendor/**', 'temp/**'], keep: 'updated while waiting',
  })
})

test('settings host delegates catalog operations to the reasoning row service', async () => {
  const calls = []
  const catalog = {
    refresh: async () => { calls.push('refresh'); return { ok: true, updated: false, sources: {} } },
    listModels: async () => { calls.push('listModels'); return { ok: true, value: { providers: [], catalogSize: 0 } } },
  }
  const provided = new Map()
  const ctx = {
    get(name) { return name === 'issueFixesReasoningCatalog' ? catalog : undefined },
    provide(name, value) {
      provided.set(name, value)
      return () => { provided.delete(name) }
    },
  }
  const dispose = applySettings(ctx)
  const service = provided.get(MANUAL_REFRESH_SERVICE)
  assert.deepEqual(await service.refresh(), { ok: true, updated: false, sources: {} })
  assert.deepEqual(await service.listModels(), { ok: true, value: { providers: [], catalogSize: 0 } })
  assert.deepEqual(calls, ['refresh', 'listModels'])
  dispose()

  const missing = new Map()
  const noCatalogCtx = {
    get: () => undefined,
    provide(name, value) {
      missing.set(name, value)
      return () => { missing.delete(name) }
    },
  }
  const disposeMissing = applySettings(noCatalogCtx)
  const missingService = missing.get(MANUAL_REFRESH_SERVICE)
  assert.deepEqual(await missingService.refresh(), {
    ok: false,
    code: 'unavailable',
    updated: false,
    sources: {},
    error: 'reasoning levels plugin is disabled',
  })
  assert.deepEqual(await missingService.listModels(), {
    ok: false,
    code: 'unavailable',
    error: 'reasoning levels plugin is disabled',
  })
  disposeMissing()
})

test('panel service reports unavailable, missing rows, rejected catalogue reads, and editor errors', async () => {
  const unavailableProvided = new Map()
  const disposeUnavailable = installPanelSettings({
    get: () => undefined,
    provide(name, value) {
      unavailableProvided.set(name, value)
      return () => { unavailableProvided.delete(name) }
    },
  }, async () => ({}))
  const unavailableService = unavailableProvided.get(MANUAL_REFRESH_SERVICE)
  assert.deepEqual(await unavailableService.readConfig(), {
    ok: false,
    code: 'unavailable',
    error: 'configuration editor is unavailable',
  })
  assert.deepEqual(await unavailableService.updateConfig('glob', {}), {
    ok: false,
    code: 'unavailable',
    error: 'configuration editor is unavailable',
  })
  assert.deepEqual(await unavailableService.listModels(), {
    ok: false,
    code: 'unavailable',
    error: 'model catalog is unavailable',
  })
  disposeUnavailable()

  const provided = new Map()
  const ctx = {
    get(name) {
      if (name !== 'configEditor') return undefined
      return {
        entries: () => [],
        editRow: async () => assert.fail('must not write a missing row'),
      }
    },
    provide(name, value) {
      provided.set(name, value)
      return () => { provided.delete(name) }
    },
  }
  const dispose = installPanelSettings(ctx, {
    refresh: async () => ({}),
    listModels: async () => assert.fail('must not list when the catalog is unavailable'),
  })
  const service = provided.get(MANUAL_REFRESH_SERVICE)
  assert.deepEqual(await service.readConfig(), {
    ok: true,
    value: {
      reasoning: { autoRefresh: true, reasoningModels: {} },
      glob: { excludes: [] },
      defaults: { autoRefresh: true, timeoutMs: 30000, excludes: [] },
    },
  })
  assert.deepEqual(await service.listModels(), {
    ok: false,
    code: 'list-failed',
    error: 'must not list when the catalog is unavailable',
  })
  assert.deepEqual(await service.updateConfig('glob', {}), {
    ok: false,
    code: 'missing-entry',
    error: 'plugin row issue-fixes-glob-resilient is not available',
  })
  dispose()

  const row = { options: { id: 'issue-fixes-glob-resilient', config: {} } }
  const failing = new Map()
  const failingCtx = {
    get(name) {
      if (name !== 'configEditor') return undefined
      return {
        entries: () => [row],
        async editRow() { throw new Error('Configuration for "issue-fixes-glob-resilient" is overridden') },
      }
    },
    provide(name, value) {
      failing.set(name, value)
      return () => { failing.delete(name) }
    },
  }
  const disposeFailing = installPanelSettings(failingCtx, async () => ({}))
  assert.deepEqual(await failing.get(MANUAL_REFRESH_SERVICE).updateConfig('glob', { excludes: [] }), {
    ok: false,
    code: 'save-failed',
    error: 'Configuration for "issue-fixes-glob-resilient" is overridden',
  })
  disposeFailing()
})
