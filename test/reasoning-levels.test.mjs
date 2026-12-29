import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import {
  DEFAULT_DEEPSEEK_SOURCE_URL,
  DEFAULT_REFRESH_INTERVAL_MS,
  DEFAULT_SOURCE_URL,
  MANUAL_REFRESH_METHOD,
  MANUAL_REFRESH_SERVICE,
  apply,
  catalogEntry,
  decorateModelInfo,
  fetchCatalog,
  fetchDeepSeekCatalog,
  guidanceFor,
  parseCodexCatalog,
  parseDeepSeekToml,
  resolveUltraEffort,
  translateReasoningEffort,
} from '../lib/reasoning-levels.js'

const LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const OPENAI_URL = 'https://example.test/codex/models.json'
const DEEPSEEK_DIR_URL = 'https://example.test/deepseek/models'
const DEEPSEEK_FLASH_URL = 'https://example.test/deepseek/deepseek-flash.toml'
const DEEPSEEK_PRO_URL = 'https://example.test/deepseek/deepseek-v4-pro.toml'

const CODEX_DOCUMENT = {
  models: [
    {
      slug: 'gpt-6.3-astra',
      default_reasoning_level: 'low',
      multi_agent_reasoning_effort: 'xhigh',
      supported_reasoning_levels: [
        { effort: 'low' },
        { effort: 'medium' },
        { effort: 'high' },
        { effort: 'xhigh' },
        { effort: 'max' },
        { effort: 'ultra', description: 'Maximum reasoning with automatic task delegation' },
        { effort: 'persistent', description: 'Keep working on long-running tasks' },
      ],
    },
    {
      slug: 'gpt-6.2-sol',
      default_reasoning_level: 'low',
      multi_agent_reasoning_effort: 'xhigh',
      supported_reasoning_levels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    },
    {
      slug: 'gpt-6-luna',
      default_reasoning_level: 'medium',
      supported_reasoning_levels: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
    { slug: 'codex-auto-review', supported_reasoning_levels: ['low', 'high'] },
  ],
}

const DEEPSEEK_FLASH_TOML = `
schema = 2
base_model = "deepseek/deepseek-v4.1-flash-1214"

[capabilities]
tools = { supported = true }
reasoning = { supported = true, default = { type = "effort", value = "high" }, toggle = true, effort = ["low", "high", "max"] }
`

const DEEPSEEK_PRO_TOML = `
schema = 2
base_model = "deepseek/deepseek-v4-pro-0813"

[capabilities]
reasoning = { supported = true, default = { type = "effort", value = "high" }, toggle = true, effort = ["low", "high", "max"] }
`

function sourceFetch({ openai = () => Response.json(CODEX_DOCUMENT), openaiUrl = OPENAI_URL } = {}) {
  const calls = []
  const fetchImpl = async url => {
    calls.push(url)
    if (url === openaiUrl) return openai()
    if (url === DEEPSEEK_DIR_URL) return Response.json([
      { name: 'deepseek-flash.toml', download_url: DEEPSEEK_FLASH_URL },
      { name: 'deepseek-v4-pro.toml', download_url: DEEPSEEK_PRO_URL },
      { name: 'gpt-6.3-astra.toml', download_url: 'unrelated' },
    ])
    if (url === DEEPSEEK_FLASH_URL) return new Response(DEEPSEEK_FLASH_TOML)
    if (url === DEEPSEEK_PRO_URL) return new Response(DEEPSEEK_PRO_TOML)
    throw new Error('unexpected URL ' + url)
  }
  return { fetchImpl, calls }
}

function withFetch(implementation, run) {
  const original = globalThis.fetch
  globalThis.fetch = implementation
  return Promise.resolve().then(run).finally(() => { globalThis.fetch = original })
}

const collect = iterable => Array.fromAsync(iterable)

function cap(level) {
  return level.charAt(0).toUpperCase() + level.slice(1)
}

function supportedEfforts(descriptor) {
  if (!descriptor.reasoning) return []
  const map = descriptor.thinkingLevelMap ?? {}
  return LEVELS.filter(level => {
    const mapped = map[level]
    if (mapped === null) return false
    if ((level === 'xhigh' || level === 'max') && mapped === undefined) return false
    return true
  })
}

function makeAdapter(modelSpecs, profiles = {}) {
  const descriptors = new Map()
  for (const spec of modelSpecs) {
    const descriptor = {
      id: spec.id, name: spec.id, api: spec.api ?? 'openai-responses',
      input: ['text'], contextWindow: 1000, maxTokens: 100, reasoning: spec.manualLevels !== undefined,
    }
    if (spec.manualLevels) descriptor.thinkingLevelMap = Object.fromEntries(
      LEVELS.map(level => [level, spec.manualLevels.includes(level) ? level : null]))
    descriptors.set(spec.id, descriptor)
  }
  const profileMap = new Map(Object.entries(profiles))
  const snapshot = { profiles: profileMap, models: {
    getModel: (_provider, model) => descriptors.get(model),
    getModels: () => [...descriptors.values()],
  } }
  const seen = []
  const infoFor = (provider, model, descriptor) => {
    if (descriptor === undefined) throw new Error('UNKNOWN_MODEL')
    const ids = supportedEfforts(descriptor)
    const profile = profileMap.get(provider)
    let defaultEffort
    if (descriptor.reasoning) {
      if (typeof profile?.reasoning === 'string' && ids.includes(profile.reasoning)) defaultEffort = profile.reasoning
      else if (ids.includes('off')) defaultEffort = 'off'
    }
    return {
      provider,
      id: model,
      name: descriptor.name,
      inputModalities: ['text'],
      context: { contextWindow: descriptor.contextWindow },
      ...(ids.length === 0 ? {} : {
        reasoning: {
          efforts: ids.map(level => ({ id: level, name: cap(level) })),
          ...(defaultEffort === undefined ? {} : { defaultEffort }),
        },
      }),
    }
  }
  const adapter = {
    current() { return snapshot },
    modelOf(source, provider, model) {
      const descriptor = source.models.getModel(provider, model)
      if (descriptor === undefined) throw new Error('UNKNOWN_MODEL')
      return descriptor
    },
    async resolveModel(provider, model) { return infoFor(provider, model, this.modelOf(this.current(), provider, model)) },
    async prepareCall(provider, model) {
      const source = this.current()
      return {
        model: infoFor(provider, model, this.modelOf(source, provider, model)),
        stream: options => this.streamWithSnapshot(options, source, 'prepared'),
      }
    },
    stream(options) { return this.streamWithSnapshot(options, this.current(), 'stream') },
    async *streamWithSnapshot(options, source, stage) {
      const descriptor = this.modelOf(source, options.provider, options.model)
      if (options.reasoningEffort !== undefined) assert.ok(supportedEfforts(descriptor).includes(options.reasoningEffort))
      seen.push({ stage, ...options, descriptor })
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  return { adapter, descriptors, seen }
}

function makeCtx(adapter, { prompt = true } = {}) {
  const emitted = []
  const warnings = []
  const promptContexts = []
  const provided = new Map()
  const listeners = new Map()
  const registration = {
    adapter,
    provider: { id: 'openai-beta', name: 'openai-beta' },
    retryPolicy: { mode: 'normal' },
  }
  const adapters = new Map([['openai-beta', registration]])
  const promptService = {
    context(definition) {
      promptContexts.push(definition)
      return () => {
        const index = promptContexts.indexOf(definition)
        if (index >= 0) promptContexts.splice(index, 1)
      }
    },
  }
  const ctx = {
    llm: { adapters },
    get(name) { return name === 'systemPrompt' && prompt ? promptService : undefined },
    on(event, fn) { listeners.set(event, fn); return () => listeners.delete(event) },
    emit(event, ...args) { emitted.push([event, ...args]) },
    provide(name, value) {
      provided.set(name, value)
      return () => {
        if (provided.get(name) === value) provided.delete(name)
      }
    },
    logger: { warn(message) { warnings.push(message) } },
  }
  return { ctx, registration, emitted, warnings, promptContexts, provided, listeners,
    refresh: () => provided.get('issueFixesReasoningCatalog').refresh() }
}

function applyOptions(overrides = {}) {
  return {
    sourceUrl: OPENAI_URL,
    deepseekSourceUrl: DEEPSEEK_DIR_URL,
    refreshIntervalMs: 60_000,
    reasoningModels: { 'openai-beta': [
      'gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6-luna', 'gpt-completion',
      'deepseek-flash', 'jws-ds/deepseek-v4.1-flash-1214',
    ] },
    ...overrides,
  }
}

test('package root preserves the legacy reasoning row and its subpath is an alias', async () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const root = await import(new URL('../' + pkg.exports['.'], import.meta.url).href)
  assert.equal(root.name, 'issue-fixes-reasoning-levels')
  assert.equal(root.apply, apply)
  const entry = await import(new URL('../' + pkg.exports['./reasoning-levels'], import.meta.url).href)
  assert.equal(entry.name, 'issue-fixes-reasoning-levels')
  assert.deepEqual(entry.inject, ['llm'])
  assert.equal(typeof entry.apply, 'function')
  assert.equal(entry.apply, apply)
})

test('parseCodexCatalog derives native levels, default, Ultra and Persistent per gpt-* model', () => {
  const catalog = parseCodexCatalog(CODEX_DOCUMENT)
  const astra = catalog.get('gpt-6.3-astra')
  assert.deepEqual(astra.levels.map(level => level.id), ['low', 'medium', 'high', 'xhigh', 'max'])
  assert.equal(astra.defaultEffort, 'low')
  assert.deepEqual(astra.ultra, { preferred: 'xhigh' })
  assert.equal(astra.persistent, true)

  const sol = catalog.get('gpt-6.2-sol')
  assert.equal(sol.persistent, undefined)
  assert.deepEqual(sol.ultra, { preferred: 'xhigh' })

  const luna = catalog.get('gpt-6-luna')
  assert.equal(luna.ultra, undefined)
  assert.equal(luna.defaultEffort, 'medium')

  assert.equal(catalog.has('codex-auto-review'), false)
  assert.deepEqual(parseCodexCatalog(CODEX_DOCUMENT).get('gpt-6-luna'), luna)

  const withNone = parseCodexCatalog({
    models: [{
      slug: 'gpt-test',
      default_reasoning_level: 'none',
      supported_reasoning_levels: ['none', 'low', 'high'],
    }],
  }).get('gpt-test')
  assert.deepEqual(withNone.levels, [
    { id: 'off', wire: 'none' },
    { id: 'low', wire: 'low' },
    { id: 'high', wire: 'high' },
  ])
  assert.equal(withNone.defaultEffort, 'off')
  const mixed = parseCodexCatalog({ models: [{
    slug: 'gpt-mixed', default_reasoning_level: 'persistent',
    supported_reasoning_levels: ['high', 'HIGH', null, { effort: 'low' }, 'off', 'none', 'invalid', 'persistent'],
  }] }).get('gpt-mixed')
  assert.deepEqual(mixed.levels.map(level => level.id), ['off', 'low', 'high'])
  assert.equal(mixed.defaultEffort, 'persistent')
})

test('parseDeepSeekToml reads official levels, toggle, default and base_model alias', () => {
  const parsed = parseDeepSeekToml(DEEPSEEK_FLASH_TOML, 'deepseek-flash.toml')
  assert.ok(parsed)
  assert.equal(parsed.entry.id, 'deepseek-flash')
  assert.equal(parsed.entry.family, 'deepseek')
  assert.deepEqual(parsed.entry.levels, [
    { id: 'off', wire: 'none' },
    { id: 'low', wire: 'low' },
    { id: 'high', wire: 'high' },
    { id: 'max', wire: 'max' },
  ])
  assert.equal(parsed.entry.defaultEffort, 'high')
  assert.deepEqual(parsed.aliases, ['deepseek-v4.1-flash-1214'])

  assert.equal(parseDeepSeekToml('[capabilities]\nreasoning = { supported = false }', 'deepseek-nope.toml'), undefined)
  assert.equal(parseDeepSeekToml('name = "no capabilities"', 'deepseek-nope.toml'), undefined)
  assert.equal(parseDeepSeekToml(null, 'x.toml'), undefined)
  assert.equal(parseDeepSeekToml(DEEPSEEK_FLASH_TOML, 'gpt-test.toml'), undefined)
  assert.deepEqual(parseDeepSeekToml(DEEPSEEK_FLASH_TOML.replace('deepseek-v4', 'deepseekx'), 'deepseek-x').aliases, [])
})

test('catalogEntry prefers exact ids, then the last path segment, and fetchDeepSeekCatalog adds aliases', async () => {
  const { fetchImpl, calls } = sourceFetch()
  const catalog = await fetchDeepSeekCatalog(DEEPSEEK_DIR_URL, { fetchImpl })
  assert.ok(!calls.includes('unrelated'))
  assert.equal(catalog.get('deepseek-flash'), catalog.get('deepseek-v4.1-flash-1214'))
  assert.ok(catalog.has('deepseek-v4-pro'))
  assert.ok(catalog.has('deepseek-v4-pro-0813'))
  assert.equal(catalogEntry(catalog, 'jws-ds/deepseek-v4.1-flash-1214').id, 'deepseek-flash')
  assert.equal(catalogEntry(catalog, 'deepseek-flash').id, 'deepseek-flash')
  assert.equal(catalogEntry(catalog, 'unknown/model'), undefined)
  assert.equal(resolveUltraEffort('xhigh', new Set(['low', 'max'])), 'max')
})

test('decorateModelInfo and translateReasoningEffort work on pure plans', () => {
  const info = {
    provider: 'openai-beta',
    id: 'gpt-6.3-astra',
    reasoning: {
      efforts: [
        { id: 'minimal', name: 'Minimal' },
        { id: 'low', name: 'Low' },
        { id: 'max', name: 'Max' },
      ],
      defaultEffort: 'minimal',
    },
  }
  const plan = {
    carrier: 'minimal',
    nativeLevels: [{ id: 'low', wire: 'low' }, { id: 'max', wire: 'max' }],
    extra: new Map([['ultra', 'xhigh'], ['persistent', 'minimal']]),
    autoFilled: false,
    defaultEffort: undefined,
  }
  const decorated = decorateModelInfo(info, plan)
  assert.deepEqual(decorated.reasoning.efforts.map(effort => effort.id), ['low', 'max', 'ultra', 'persistent'])
  assert.equal(decorated.reasoning.defaultEffort, undefined)
  const auto = decorateModelInfo({ provider: 'p', id: 'deepseek-flash' }, {
    carrier: undefined,
    nativeLevels: [{ id: 'off', wire: 'none' }, { id: 'low', wire: 'low' }, { id: 'high', wire: 'high' }, { id: 'max', wire: 'max' }],
    extra: new Map(),
    autoFilled: true,
    defaultEffort: 'high',
  })
  assert.deepEqual(auto.reasoning.efforts.map(effort => effort.id), ['off', 'low', 'high', 'max'])
  assert.equal(auto.reasoning.defaultEffort, 'high')

  const options = { provider: 'openai-beta', model: 'gpt-6.3-astra', reasoningEffort: 'persistent', maxTokens: 10 }
  assert.deepEqual(translateReasoningEffort(options, plan), { ...options, reasoningEffort: 'minimal' })
  assert.deepEqual(translateReasoningEffort({ ...options, reasoningEffort: 'high' }, plan), { ...options, reasoningEffort: 'high' })
  assert.deepEqual(translateReasoningEffort({ provider: 'p' }, { ...plan, autoFilled: true, defaultEffort: 'high' }), { provider: 'p', reasoningEffort: 'high' })
  for (const [defaultEffort, expected] of plan.extra) {
    assert.equal(translateReasoningEffort({}, { ...plan, autoFilled: true, defaultEffort }).reasoningEffort, expected)
  }
  assert.equal(translateReasoningEffort(options, undefined), options)
})

test('guidance requires an extra owned by the selected provider and model', () => {
  const selection = { provider: 'p', model: 'm', reasoningEffort: 'ultra' }
  const plan = (provider, model) => provider === 'p' && model === 'm' ? { extra: new Map([['ultra', 'high']]) } : undefined
  assert.match(guidanceFor({ model: { current: () => selection } }, plan), /Ultra mode is active/)
  assert.match(guidanceFor({ options: selection }, plan), /Ultra mode is active/)
  for (const change of [{ provider: 'other' }, { model: 'local-qwen' }, { reasoningEffort: 'persistent' }, { reasoningEffort: 'high' }]) {
    assert.equal(guidanceFor({ modelSelection: { ...selection, ...change }, agent: { options: selection } }, plan), '')
  }
  assert.equal(guidanceFor({ modelSelection: selection }), '')
  assert.equal(guidanceFor(undefined), '')
})

test('fetchCatalog rejects HTTP/shape failures and parses the Codex document', async () => {
  await assert.rejects(() => fetchCatalog(OPENAI_URL, {
    fetchImpl: async () => new Response(null, { status: 503 }),
  }), /HTTP 503/)
  await assert.rejects(() => fetchCatalog(OPENAI_URL, {
    fetchImpl: async () => Response.json({ models: 'nope' }),
  }), /models array/)
  await assert.rejects(() => fetchCatalog(OPENAI_URL, {
    fetchImpl: async () => Response.json({ models: [{ slug: 'codex-auto-review', supported_reasoning_levels: ['low'] }] }),
  }), /no gpt-\* models/)
  await assert.rejects(() => fetchDeepSeekCatalog(DEEPSEEK_DIR_URL, {
    fetchImpl: async () => Response.json({ nope: true }),
  }), /not an array/)
  await assert.rejects(() => fetchDeepSeekCatalog(DEEPSEEK_DIR_URL, {
    fetchImpl: async (url) => url === DEEPSEEK_DIR_URL
      ? Response.json([{ name: 'deepseek-nope.toml', download_url: DEEPSEEK_FLASH_URL }])
      : new Response('name = "no capabilities"'),
  }), /parsed no models/)
  const catalog = await fetchCatalog(OPENAI_URL, { fetchImpl: async () => Response.json(CODEX_DOCUMENT) })
  assert.equal(catalog.has('gpt-6.3-astra'), true)
})

test('apply auto-fills gpt-* and deepseek-* levels from the catalogs and aligns wire efforts', async () => {
  const { adapter, descriptors, seen } = makeAdapter([
    { id: 'gpt-6.3-astra' },
    { id: 'gpt-6.2-sol' },
    { id: 'gpt-6-luna' },
    { id: 'deepseek-flash' },
    { id: 'jws-ds/deepseek-v4.1-flash-1214' },
    { id: 'unknown-1' },
    { id: 'gpt-completion', api: 'openai-completions' },
  ])
  const { fetchImpl, calls } = sourceFetch({
    openai: () => Response.json({
      models: [
        ...CODEX_DOCUMENT.models,
        {
          slug: 'gpt-completion',
          default_reasoning_level: 'low',
          multi_agent_reasoning_effort: 'xhigh',
          supported_reasoning_levels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
        },
      ],
    }),
  })
  await withFetch(fetchImpl, async () => {
    const { ctx, registration, emitted, warnings, refresh } = makeCtx(adapter)
    const originalPrepareCall = adapter.prepareCall
    const dispose = apply(ctx, applyOptions())
    try {
      assert.notEqual(adapter.prepareCall, originalPrepareCall)
      await refresh()
      assert.equal(emitted[0][0], 'llm/models-updated')
      assert.equal(calls.includes(OPENAI_URL), true)
      assert.equal(calls.includes(DEEPSEEK_DIR_URL), true)
      assert.equal(calls.includes(DEEPSEEK_FLASH_URL), true)

      const astra = await registration.adapter.resolveModel('openai-beta', 'gpt-6.3-astra')
      assert.deepEqual(astra.reasoning.efforts.map(effort => effort.id), ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'])
      assert.equal(astra.reasoning.defaultEffort, 'low')
      assert.equal(descriptors.get('gpt-6.3-astra').thinkingLevelMap, undefined)

      const sol = await registration.adapter.resolveModel('openai-beta', 'gpt-6.2-sol')
      assert.deepEqual(sol.reasoning.efforts.map(effort => effort.id), ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'])
      assert.equal(descriptors.get('gpt-6.2-sol').thinkingLevelMap, undefined)

      const luna = await registration.adapter.resolveModel('openai-beta', 'gpt-6-luna')
      assert.deepEqual(luna.reasoning.efforts.map(effort => effort.id), ['low', 'medium', 'high', 'xhigh', 'max'])
      assert.equal(luna.reasoning.defaultEffort, 'medium')

      const completion = await registration.adapter.resolveModel('openai-beta', 'gpt-completion')
      assert.deepEqual(completion.reasoning.efforts.map(effort => effort.id), ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'])
      assert.equal(descriptors.get('gpt-completion').thinkingLevelMap, undefined)

      const flash = await registration.adapter.resolveModel('openai-beta', 'deepseek-flash')
      assert.deepEqual(flash.reasoning.efforts.map(effort => effort.id), ['off', 'low', 'high', 'max'])
      assert.equal(flash.reasoning.defaultEffort, 'high')
      assert.equal(descriptors.get('deepseek-flash').thinkingLevelMap, undefined)

      const aliased = await registration.adapter.resolveModel('openai-beta', 'jws-ds/deepseek-v4.1-flash-1214')
      assert.deepEqual(aliased.reasoning.efforts.map(effort => effort.id), ['off', 'low', 'high', 'max'])
      assert.equal(aliased.reasoning.defaultEffort, 'high')

      const unknown = await registration.adapter.resolveModel('openai-beta', 'unknown-1')
      assert.equal(unknown.reasoning, undefined)
      assert.equal(descriptors.get('unknown-1').reasoning, false)

      const prepared = await registration.adapter.prepareCall('openai-beta', 'gpt-6.3-astra')
      assert.deepEqual(prepared.model.reasoning.efforts.map(effort => effort.id), ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'])
      await collect(prepared.stream({ provider: 'openai-beta', model: 'gpt-6.3-astra', reasoningEffort: 'persistent', messages: [] }))
      await collect(registration.adapter.stream({ provider: 'openai-beta', model: 'gpt-6.3-astra', reasoningEffort: 'ultra', messages: [] }))
      await collect(registration.adapter.stream({ provider: 'openai-beta', model: 'deepseek-flash', messages: [] }))
      await collect(registration.adapter.stream({ provider: 'openai-beta', model: 'deepseek-flash', reasoningEffort: 'off', messages: [] }))
      await collect(registration.adapter.stream({ provider: 'openai-beta', model: 'unknown-1', messages: [] }))
      assert.equal(seen[0].stage, 'prepared')
      assert.equal(seen[0].reasoningEffort, 'minimal')
      assert.equal(seen[0].descriptor.thinkingLevelMap.minimal, 'disabled')
      assert.equal(seen[0].descriptor.thinkingLevelMap.off, null)
      assert.equal(seen[1].stage, 'stream')
      assert.equal(seen[1].reasoningEffort, 'xhigh')
      assert.equal(seen[2].reasoningEffort, 'high')
      assert.deepEqual(seen[2].descriptor.thinkingLevelMap, {
        off: 'none', minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: 'max',
      })
      assert.equal(seen[3].reasoningEffort, 'off')
      assert.equal(seen[4].reasoningEffort, undefined)
      assert.deepEqual(warnings, [])

      dispose()
      assert.equal(adapter.prepareCall, originalPrepareCall)
      assert.equal(descriptors.get('gpt-6.3-astra').reasoning, false)
      assert.equal('thinkingLevelMap' in descriptors.get('gpt-6.3-astra'), false)
      assert.equal(descriptors.get('deepseek-flash').reasoning, false)
    } finally {
      dispose()
    }
  })
})

test('apply preserves manual reasoning levels and only appends source extras', async () => {
  const { adapter, descriptors } = makeAdapter([
    { id: 'gpt-6.3-astra', manualLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'deepseek-flash', manualLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'unknown-1', manualLevels: ['high'] },
  ])
  const originalAstraMap = descriptors.get('gpt-6.3-astra').thinkingLevelMap
  const originalFlashMap = descriptors.get('deepseek-flash').thinkingLevelMap
  const originalPrepareCall = adapter.prepareCall
  const { fetchImpl } = sourceFetch()
  await withFetch(fetchImpl, async () => {
    const { ctx, registration, refresh, promptContexts } = makeCtx(adapter)
    const dispose = apply(ctx, applyOptions())
    try {
      assert.notEqual(adapter.prepareCall, originalPrepareCall)
      await refresh()
      assert.equal(promptContexts.length, 1)
      const route = { provider: 'openai-beta', model: 'gpt-6.3-astra' }
      const agent = { model: { current: () => ({ ...route, reasoningEffort: 'persistent' }) } }
      assert.match(promptContexts[0].text({ agent }), /Persistent mode is active/)
      assert.equal(promptContexts[0].text({
        agent, modelSelection: { ...route, reasoningEffort: 'low' },
      }), '')
      assert.match(promptContexts[0].text({
        agent, modelSelection: { ...route, reasoningEffort: 'ultra' },
      }), /Ultra mode is active/)
      assert.equal(promptContexts[0].text({ agent, modelSelection: { ...route, model: 'deepseek-flash', reasoningEffort: 'ultra' } }), '')

      const astra = await registration.adapter.resolveModel('openai-beta', 'gpt-6.3-astra')
      assert.deepEqual(astra.reasoning.efforts.map(effort => effort.id), ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'])
      assert.equal(descriptors.get('gpt-6.3-astra').thinkingLevelMap, originalAstraMap)
      assert.equal(originalAstraMap.minimal, null)

      const flash = await registration.adapter.resolveModel('openai-beta', 'deepseek-flash')
      assert.deepEqual(flash.reasoning.efforts.map(effort => effort.id), ['low', 'medium', 'high', 'xhigh', 'max'])
      assert.equal(descriptors.get('deepseek-flash').thinkingLevelMap, originalFlashMap)

      const unknown = await registration.adapter.resolveModel('openai-beta', 'unknown-1')
      assert.deepEqual(unknown.reasoning.efforts.map(effort => effort.id), ['high'])

      dispose()
      assert.equal(adapter.prepareCall, originalPrepareCall)
      assert.equal(descriptors.get('gpt-6.3-astra').thinkingLevelMap, originalAstraMap)
      assert.equal(descriptors.get('deepseek-flash').thinkingLevelMap, originalFlashMap)
      assert.equal(promptContexts.length, 0)
    } finally {
      dispose()
    }
  })
})

test('apply composes with another plugin wrapping adapter methods in either order', async () => {
  const { fetchImpl } = sourceFetch()
  for (const foreignFirst of [false, true]) {
    const { adapter, seen } = makeAdapter([{ id: 'gpt-6.3-astra' }])
    let foreignCalls = 0
    const wrapPrepareCall = () => {
      const original = adapter.prepareCall
      const wrapper = function prepareCall(provider, model, signal) {
        foreignCalls += 1
        return original.call(this, provider, model, signal)
      }
      Object.defineProperty(adapter, 'prepareCall', { value: wrapper, configurable: true, writable: true })
    }
    await withFetch(fetchImpl, async () => {
      if (foreignFirst) wrapPrepareCall()
      const { ctx, refresh } = makeCtx(adapter)
      const dispose = apply(ctx, applyOptions())
      try {
        await refresh()
        if (!foreignFirst) wrapPrepareCall()
        const prepared = await adapter.prepareCall('openai-beta', 'gpt-6.3-astra')
        assert.equal(foreignCalls, 1)
        assert.ok(prepared.model.reasoning.efforts.some(effort => effort.id === 'ultra'))
        await collect(prepared.stream({ provider: 'openai-beta', model: 'gpt-6.3-astra', reasoningEffort: 'ultra', messages: [] }))
        assert.equal(seen.at(-1).reasoningEffort, 'xhigh')
      } finally {
        dispose()
      }
    })
  }
})

test('apply lets the route reasoning default override the automatic default', async () => {
  const { adapter } = makeAdapter([{ id: 'gpt-6.3-astra' }, { id: 'deepseek-flash' }], {
    'openai-beta': { reasoning: 'high' },
  })
  const { fetchImpl } = sourceFetch()
  await withFetch(fetchImpl, async () => {
    const { ctx, registration, refresh } = makeCtx(adapter)
    const dispose = apply(ctx, applyOptions())
    try {
      await refresh()
      const astra = await registration.adapter.resolveModel('openai-beta', 'gpt-6.3-astra')
      assert.equal(astra.reasoning.defaultEffort, 'high')
      const flash = await registration.adapter.resolveModel('openai-beta', 'deepseek-flash')
      assert.equal(flash.reasoning.defaultEffort, 'high')
    } finally {
      dispose()
    }
  })
})

test('manual levels never lend off to Persistent, even when it is the only free slot', async () => {
  const provider = 'openai-beta'
  const model = 'gpt-6.3-astra'
  const { fetchImpl } = sourceFetch()
  await withFetch(fetchImpl, async () => {
    for (const manualLevels of [['minimal', 'high'], LEVELS.slice(1), LEVELS]) {
      const { adapter, seen } = makeAdapter([{ id: model, manualLevels }])
      const { ctx, refresh } = makeCtx(adapter)
      const dispose = apply(ctx, applyOptions())
      try {
        await refresh()
        const prepared = await adapter.prepareCall(provider, model)
        const persistent = prepared.model.reasoning.efforts.some(e => e.id === 'persistent')
        assert.equal(persistent, manualLevels.length === 2)
        await collect(prepared.stream({ provider, model }))
        assert.equal(seen[0].reasoningEffort, undefined)
        assert.equal(seen[0].descriptor.thinkingLevelMap.off, manualLevels.includes('off') ? 'off' : null)
      } finally { dispose() }
    }
  })
})

test('only changed routes are notified, manual opt-outs survive by default, and explicit on overrides them', async () => {
  const model = 'gpt-6.3-astra'
  const { adapter } = makeAdapter([{ id: model }], { disabled: { modelOverrides: { [model]: { reasoningEfforts: false } } } })
  const { fetchImpl } = sourceFetch()
  await withFetch(fetchImpl, async () => {
    const first = makeCtx(adapter)
    first.ctx.llm.adapters.set('disabled', { adapter })
    first.ctx.llm.adapters.set('other', makeAdapter([{ id: 'unknown' }]))
    first.ctx.llm.adapters.set('manual', makeAdapter([{ id: 'deepseek-flash', manualLevels: ['low'] }]))
    const dispose = apply(first.ctx, applyOptions())
    try {
      await first.refresh()
      await first.refresh()
      assert.equal((await adapter.resolveModel('disabled', model)).reasoning, undefined)
      assert.equal((await adapter.prepareCall('disabled', model)).model.reasoning, undefined)
      assert.deepEqual(first.emitted, [['llm/models-updated', 'openai-beta']])
    } finally { dispose() }
    assert.deepEqual(first.emitted, Array(2).fill(['llm/models-updated', 'openai-beta']))

    const explicit = makeCtx(adapter)
    explicit.ctx.llm.adapters.set('disabled', { adapter })
    const disposeExplicit = apply(explicit.ctx, applyOptions({ reasoningModels: { disabled: { [model]: 'on' } } }))
    try {
      await explicit.refresh()
      assert.ok((await adapter.resolveModel('disabled', model)).reasoning.efforts.some(effort => effort.id === 'ultra'))
    } finally { disposeExplicit() }
  })
})

test('catalog matching is by name on compatible routes with per-model on/off overrides', async () => {
  const model = 'gpt-6.3-astra'
  const { adapter, descriptors, seen } = makeAdapter([
    { id: model, manualLevels: ['high'] }, { id: `lab/${model}` },
    { id: `claude/${model}`, api: 'anthropic-messages' }, { id: `proxy/${model}`, api: 'unknown-responses' },
    { id: `disabled/${model}` }, { id: `compat/${model}`, api: 'openai-completions' },
  ], {
    openai: { provider: 'openai' }, 'openai-codex': { provider: 'openai-codex', baseURL: 'http://localhost:1234/v1' },
    local: { models: [{ id: `disabled/${model}`, reasoningEfforts: false }] },
  })
  descriptors.get(`compat/${model}`).compat = { supportsReasoningEffort: false }
  const { ctx, promptContexts, refresh, emitted, warnings } = makeCtx(adapter)
  for (const provider of ['openai', 'openai-codex', 'local']) ctx.llm.adapters.set(provider, { adapter })
  await withFetch(sourceFetch().fetchImpl, async () => {
    const dispose = apply(ctx, applyOptions({
      reasoningModels: {
        local: { [`disabled/${model}`]: 'on', [`compat/${model}`]: 'on' },
        invalid: [false],
      },
    }))
    try {
      await refresh()
      assert.equal(warnings.length, 1)
      assert.match(warnings[0], /reasoningModels/)
      assert.deepEqual(emitted, [
        ['llm/models-updated', 'openai-beta'],
        ['llm/models-updated', 'openai'],
        ['llm/models-updated', 'openai-codex'],
        ['llm/models-updated', 'local'],
      ])
      const guidance = (provider, id) => promptContexts[0].text({ modelSelection: { provider, model: id, reasoningEffort: 'ultra' } })
      assert.match(guidance('openai', model), /Ultra mode/)
      assert.match(guidance('local', `lab/${model}`), /Ultra mode/)
      for (const provider of ['local', 'openai-codex', 'openai-beta']) {
        assert.match(guidance(provider, model), /Ultra mode/)
        assert.deepEqual((await adapter.resolveModel(provider, model)).reasoning.efforts.map(e => e.id),
          ['high', 'ultra', 'persistent'])
      }
      for (const id of [`claude/${model}`, `proxy/${model}`, `compat/${model}`]) {
        assert.equal((await adapter.prepareCall('local', id)).model.reasoning, undefined)
        assert.equal(guidance('local', id), '')
      }
      assert.ok((await adapter.prepareCall('local', `disabled/${model}`)).model.reasoning.efforts.length > 0)
      await collect(adapter.stream({ provider: 'openai', model: `lab/${model}` }))
      assert.equal(seen.at(-1).reasoningEffort, 'low')
      await collect(adapter.stream({ provider: 'local', model: `lab/${model}` }))
      assert.equal(seen.at(-1).reasoningEffort, 'low')
      ctx.llm.adapters.delete('local')
      assert.equal(guidance('local', `lab/${model}`), '')
    } finally { dispose() }
  })
})

test('disabled automatic refresh makes no startup requests or timers, including after a manual refresh', async t => {
  const delays = []
  t.mock.method(globalThis, 'setTimeout', (_, delay) => { delays.push(delay) })
  const { fetchImpl, calls } = sourceFetch()
  await withFetch(fetchImpl, async () => {
    for (const autoRefresh of [false, 'false']) {
      calls.length = 0
      const { ctx, refresh, warnings } = makeCtx(makeAdapter([]).adapter)
      const dispose = apply(ctx, applyOptions({ autoRefresh }))
      try {
        assert.equal(calls.length, 0)
        assert.equal(warnings.length, autoRefresh === false ? 0 : 1)
        assert.equal((await refresh()).ok, true)
        assert.equal(calls.length, 4)
        assert.deepEqual(delays, [])
      } finally { dispose() }
    }
  })
})

test('model listing keeps failed providers distinct from empty ones and redacts errors', async t => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected network request'))
  const { ctx, provided, warnings } = makeCtx(makeAdapter([]).adapter)
  ctx.llm.listProviders = () => [{ id: 'bad', name: 'Failed' }, { id: 'empty' }, { id: 'healthy' }]
  ctx.llm.listModels = async provider => {
    if (provider === 'bad') throw new Error('private token in provider response')
    return provider === 'healthy' ? [{ id: 'local-model' }] : []
  }
  t.after(apply(ctx, applyOptions({ autoRefresh: false })))
  const service = provided.get('issueFixesReasoningCatalog')
  const listed = await service.listModels()
  assert.equal(listed.ok, true)
  const { providers } = listed.value
  assert.deepEqual(providers.map(provider => provider.id), ['bad', 'healthy'])
  assert.deepEqual(providers[0].models, [])
  assert.match(providers[0].error, /could not load models/i)
  assert.equal(providers[1].models[0].id, 'local-model')
  ctx.llm.listProviders = () => [{ id: 'bad' }]
  assert.ok((await service.listModels()).value.providers[0].error)
  assert.equal(warnings.length, 1)
  ctx.llm.listProviders = () => { throw new Error('private token in provider list') }
  const failed = await service.listModels()
  assert.equal(failed.code, 'list-failed')
  assert.doesNotMatch(JSON.stringify({ listed, failed, warnings }), /private token/)
})

test('installed Cordis reload keeps the manual catalog only for the same host and sources', {
  skip: !process.env.DSH_INSTALL_DIR && 'DSH_INSTALL_DIR is not set',
}, async t => {
  const resolve = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json')).resolve
  const { Context } = await import(resolve('@deepseek-ai/cordis'))
  const plugin = await import('dsh-issue-fixes')
  const provider = 'openai-beta'
  const model = 'gpt-6.3-astra'
  const manual = applyOptions({ autoRefresh: false, reasoningModels: {} })
  const mount = async () => {
    const ctx = new Context()
    t.after(() => ctx.fiber.dispose())
    const { adapter } = makeAdapter([{ id: model }])
    ctx.provide('llm', { adapters: new Map([[provider, { adapter }]]) })
    ctx.provide('systemPrompt', { context: () => () => {} })
    const events = []
    ctx.on('llm/models-updated', id => events.push(id))
    const fiber = await ctx.plugin(plugin, manual)
    const service = () => ctx.get('issueFixesReasoningCatalog')
    return { adapter, events, fiber, service, size: async () => (await service().listModels()).value.catalogSize }
  }
  const { fetchImpl, calls } = sourceFetch()
  await withFetch(fetchImpl, async () => {
    const { adapter, events, fiber, service, size } = await mount()
    assert.equal((await service().refresh()).ok, true)
    const initial = await size()
    assert.ok(initial > 0)
    const updated = choice => fiber.update({ ...manual, reasoningModels: { [provider]: { [model]: choice } } }, true)
    await updated('off')
    assert.equal(await size(), initial)
    assert.equal((await adapter.resolveModel(provider, model)).reasoning, undefined)
    await updated('on')
    assert.ok((await adapter.resolveModel(provider, model)).reasoning.efforts.some(e => e.id === 'ultra'))
    assert.deepEqual(events, [provider, provider, provider])
    const otherHost = await mount()
    assert.equal(await otherHost.size(), 0)
    assert.equal(calls.length, 4)
    for (const field of ['sourceUrl', 'deepseekSourceUrl']) {
      await fiber.update({ ...manual, [field]: manual[field] + '?changed' }, true)
      assert.equal(await size(), 0)
      await fiber.update(manual, true)
      assert.equal(await size(), 0)
      assert.equal((await service().refresh()).ok, true)
    }
    assert.equal(calls.length, 12)
  })
})

test('a stopped refresh cannot overwrite restored catalogs or leave a timer running', async t => {
  const { ctx, refresh, provided } = makeCtx(makeAdapter([]).adapter)
  const pending = Promise.withResolvers()
  const { fetchImpl } = sourceFetch()
  let blocked = false
  let signal
  const timers = new Set()
  t.mock.method(globalThis, 'setTimeout', callback => { timers.add(callback); return callback })
  t.mock.method(globalThis, 'clearTimeout', callback => timers.delete(callback))
  await withFetch((url, options) => {
    if (!blocked || url !== OPENAI_URL) return fetchImpl(url)
    signal = options.signal
    return pending.promise
  }, async () => {
    const size = async () => (await provided.get('issueFixesReasoningCatalog').listModels()).value.catalogSize
    const stop = apply(ctx, applyOptions())
    await refresh()
    const initial = await size()
    assert.equal(timers.size, 1)
    stop()
    assert.equal(timers.size, 0)
    blocked = true
    const stopNext = apply(ctx, applyOptions())
    const late = refresh()
    stopNext()
    assert.equal(signal.aborted, true)
    const dispose = apply(ctx, applyOptions({ autoRefresh: false }))
    try {
      pending.resolve(Response.json({ models: [CODEX_DOCUMENT.models[0]] }))
      assert.equal((await late).ok, false)
      assert.equal(await size(), initial)
      assert.equal(timers.size, 0)
    } finally { dispose() }
  })
})

test('a failed catalog file cancels sibling downloads before a reload can orphan them', async t => {
  const { ctx, refresh } = makeCtx(makeAdapter([]).adapter)
  const { fetchImpl } = sourceFetch()
  let sibling
  await withFetch((url, { signal }) => {
    if (url === DEEPSEEK_FLASH_URL) return new Response(null, { status: 503 })
    if (url !== DEEPSEEK_PRO_URL) return fetchImpl(url)
    sibling = signal
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
  }, async () => {
    t.after(apply(ctx, applyOptions({ autoRefresh: false })))
    const result = await refresh()
    assert.equal(result.sources.openai.ok, true)
    assert.equal(result.sources.deepseek.ok, false)
    assert.equal(sibling.aborted, true)
  })
})

test('direct adapter errors propagate once instead of retrying the original options', async () => {
  const model = 'gpt-6.3-astra'
  const { adapter } = makeAdapter([{ id: model }])
  const calls = []
  const error = new Error('provider failure')
  adapter.stream = options => { calls.push(options.reasoningEffort); throw error }
  const { ctx, refresh, warnings } = makeCtx(adapter)
  await withFetch(sourceFetch().fetchImpl, async () => {
    const dispose = apply(ctx, applyOptions())
    try {
      await refresh()
      assert.throws(() => adapter.stream({ provider: 'openai-beta', model, reasoningEffort: 'ultra' }), error)
      assert.deepEqual(calls, ['xhigh'])
      assert.deepEqual(warnings, [])
    } finally { dispose() }
  })
})

test('refresh interval bounds reject fractional and overflowing Node timers', async t => {
  const delays = []
  t.mock.method(globalThis, 'setTimeout', (_, delay) => { delays.push(delay) })
  const max = 2_147_483_647
  await withFetch(sourceFetch().fetchImpl, async () => {
    for (const interval of [null, 0, 1.5, 1, max - 1, max, max + 1, 30 * 86400000]) {
      const { ctx, warnings, refresh } = makeCtx(makeAdapter([]).adapter)
      const dispose = apply(ctx, applyOptions({ refreshIntervalMs: interval }))
      try {
        await refresh()
        const valid = [1, max - 1, max].includes(interval)
        assert.equal(delays.pop(), valid ? interval : DEFAULT_REFRESH_INTERVAL_MS)
        assert.equal(warnings.length, valid ? 0 : 1)
      } finally { dispose() }
    }
  })
})

test('prepared dispatch keeps a private descriptor across refresh, replacement, removal and unload', async () => {
  const model = 'gpt-6.3-astra'
  const provider = 'openai-beta'
  const { adapter, descriptors, seen } = makeAdapter([{ id: model }])
  const original = Object.preventExtensions(descriptors.get(model))
  let document = CODEX_DOCUMENT
  const { fetchImpl } = sourceFetch({ openai: () => Response.json(document) })
  await withFetch(fetchImpl, async () => {
    const { ctx, refresh, listeners } = makeCtx(adapter)
    const originalPrepare = adapter.prepareCall
    const dispose = apply(ctx, applyOptions())
    try {
      await refresh()
      const old = await adapter.prepareCall(provider, model)
      assert.equal(original.reasoning, false)
      assert.equal(original.thinkingLevelMap, undefined)
      document = { models: [{ slug: model, supported_reasoning_levels: ['high'] }] }
      await refresh()
      descriptors.set(model, Object.freeze({ ...original }))
      const next = await adapter.prepareCall(provider, model)
      assert.deepEqual(next.model.reasoning.efforts.map(e => e.id), ['high'])
      const pending = adapter.resolveModel(provider, model)
      ctx.llm.adapters.clear()
      listeners.get('llm/adapters-updated')()
      assert.equal(adapter.prepareCall, originalPrepare)
      dispose()
      assert.equal((await pending).reasoning, undefined)
      await collect(old.stream({ provider, model, reasoningEffort: 'persistent' }))
      await collect(next.stream({ provider, model, reasoningEffort: 'high' }))
      assert.equal(seen[0].descriptor.thinkingLevelMap.minimal, 'disabled')
      assert.equal(seen[1].descriptor.thinkingLevelMap.minimal, null)
      assert.equal(descriptors.get(model).reasoning, false)
    } finally {
      dispose()
    }
  })
})

test('installed pi-ai matches catalog names on the local gateway while leaving Claude unchanged', {
  skip: !process.env.DSH_INSTALL_DIR && 'DSH_INSTALL_DIR is not set',
}, async () => {
  const root = process.env.DSH_INSTALL_DIR
  const resolve = createRequire(join(root, 'package.json')).resolve
  const { Context } = await import(resolve('@deepseek-ai/cordis'))
  const pi = await import(resolve('@deepseek-ai/dsh-llm-pi-ai'))
  const { streamSimple } = await import(join(root, 'node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js'))
  const ctx = new Context()
  const adapters = new Map()
  ctx.provide('llm', {
    adapters, registerModelDiscovery() {}, registerConfigurableProviders() { return () => {} },
    registerAdapter(names, adapter) { for (const id of names) adapters.set(id, { adapter }) },
  })
  ctx.provide('systemPrompt', { context: () => () => {} })
  const model = 'gpt-6.3-astra'
  const alias = `lab/${model}`
  const claude = 'claude-sonnet-4-6'
  try {
    await ctx.plugin(pi, { providers: {
      offline: { api: 'openai-completions', baseURL: 'http://localhost:1234/v1', models: [
        { id: alias, reasoningEfforts: false }, { id: model },
      ] },
      messages: { api: 'anthropic-messages', baseURL: 'https://example.invalid', models: [
        { id: claude, reasoningEfforts: { low: 'low', high: 'high' } },
      ] },
    } })
    const { adapter } = adapters.get('offline')
    const original = await adapter.resolveModel('messages', claude)
    const payloads = []
    adapter.current().models.streamSimple = (selected, context, options) => streamSimple(selected, context, {
      ...options, apiKey: 'mock', fetch: () => assert.fail('unexpected network request'),
      onPayload(payload) { payloads.push([payload.model, payload.reasoning_effort]); throw new Error('offline capture') },
    })
    await withFetch(sourceFetch().fetchImpl, async () => {
      await ctx.plugin(await import('dsh-issue-fixes'), applyOptions({ reasoningModels: { offline: [model] } }))
      await ctx.plugin(await import('../lib/settings.js'))
      await ctx.get(MANUAL_REFRESH_SERVICE).refresh()
      assert.deepEqual((await adapter.prepareCall('messages', claude)).model, original)
      assert.ok((await adapter.resolveModel('offline', alias)).reasoning.efforts.some(e => e.id === 'low'))
      for (const id of [alias, model]) {
        const call = await adapter.prepareCall('offline', id)
        await collect(call.stream({ provider: 'offline', model: id, messages: [{ role: 'user', content: [{ type: 'text', text: 'test' }] }] }))
      }
      assert.deepEqual(payloads, [[alias, 'low'], [model, 'low']])
    })
  } finally { await ctx.fiber.dispose() }
})

test('installed Cordis unloads the bundle while prepared pi-ai Responses payloads stay isolated', {
  skip: !process.env.DSH_INSTALL_DIR && 'DSH_INSTALL_DIR is not set',
}, async () => {
  const root = process.env.DSH_INSTALL_DIR
  const resolve = createRequire(join(root, 'package.json')).resolve
  const { Context } = await import(resolve('@deepseek-ai/cordis'))
  const plugin = await import('dsh-issue-fixes')
  const settingsPlugin = await import('../lib/settings.js')
  const { PiAiAdapter } = await import(resolve('@deepseek-ai/dsh-llm-pi-ai'))
  const { streamSimple } = await import(join(root, 'node_modules/@earendil-works/pi-ai/dist/api/openai-responses.js'))
  const provider = 'openai-beta'
  const model = 'gpt-6.3-astra'
  const { descriptors } = makeAdapter([{ id: model, manualLevels: ['minimal', 'low', 'high'] }])
  const descriptor = Object.freeze({ ...descriptors.get(model), provider, baseUrl: 'https://example.invalid/v1' })
  const payloads = []
  const profiles = new Map([[provider, {
    modelErrors: new Map(), configuredMaxTokens: new Map(), streamIdleTimeoutMs: 5000,
    piProvider: { id: provider, getModels: () => [descriptor] },
  }]])
  const adapter = new PiAiAdapter({ profiles: () => profiles, resolveApiKey: async () => 'mock' })
  const prepare = adapter.prepareCall
  adapter.current().models.streamSimple = (selected, context, options) => streamSimple(selected, context, {
    ...options,
    fetch: () => assert.fail('unexpected network request'),
    onPayload(payload) { payloads.push(payload.reasoning?.effort); throw new Error('offline capture') },
  })
  const ctx = new Context()
  ctx.provide('llm', { adapters: new Map([[provider, { adapter }]]) })
  ctx.provide('systemPrompt', { context: () => () => {} })
  const events = []
  ctx.on('llm/models-updated', id => events.push(id))
  let document = CODEX_DOCUMENT
  const { fetchImpl } = sourceFetch({ openai: () => Response.json(document) })
  await withFetch(fetchImpl, async () => {
    try {
      const fiber = await ctx.plugin(plugin, applyOptions())
      await ctx.plugin(settingsPlugin)
      const service = ctx.get(MANUAL_REFRESH_SERVICE)
      await service.refresh()
      const normal = await adapter.prepareCall(provider, model)
      const persistent = await adapter.prepareCall(provider, model)
      document = { models: [{ slug: model, supported_reasoning_levels: ['low', 'high', 'ultra'] }] }
      await service.refresh()
      assert.ok(!(await adapter.resolveModel(provider, model)).reasoning.efforts.some(e => e.id === 'persistent'))
      await fiber.dispose()
      assert.equal(adapter.prepareCall, prepare)
      assert.deepEqual(events, [provider, provider, provider])
      const options = { provider, model, messages: [{ role: 'user', content: [{ type: 'text', text: 'test' }] }] }
      await collect(normal.stream(options))
      await collect(persistent.stream({ ...options, reasoningEffort: 'persistent' }))
      assert.deepEqual(payloads, [undefined, 'disabled'])
    } finally { await ctx.fiber.dispose() }
  })
})

test('apply logs one warning per failing source streak, hides query strings, and recovers', async t => {
  const { adapter } = makeAdapter([{ id: 'gpt-6.3-astra' }, { id: 'deepseek-flash' }])
  const state = { failOpenai: true }
  const openaiUrl = OPENAI_URL + '?token=secret'
  const { fetchImpl } = sourceFetch({
    openaiUrl,
    openai() {
      if (state.failOpenai) throw new Error('offline-openai')
      return Response.json(CODEX_DOCUMENT)
    },
  })
  let tick
  t.mock.method(globalThis, 'setTimeout', callback => { tick = callback })
  await withFetch(fetchImpl, async () => {
    const { ctx, registration, emitted, warnings, refresh } = makeCtx(adapter)
    const dispose = apply(ctx, applyOptions({ sourceUrl: openaiUrl, refreshIntervalMs: 5 }))
    try {
      await refresh()
      tick()
      await refresh()
      assert.equal(warnings.length, 1)
      assert.match(warnings[0], /could not refresh the openai model reasoning catalog/)
      assert.match(warnings[0], /keeping 0 cached entries/)
      assert.doesNotMatch(warnings[0], /token=secret/)
      assert.doesNotMatch(warnings[0], /\?token=/)
      const before = emitted.length
      state.failOpenai = false
      tick()
      await refresh()
      assert.equal(emitted.length, before + 1)
      assert.equal(warnings.length, 1)
      const astra = await registration.adapter.resolveModel('openai-beta', 'gpt-6.3-astra')
      assert.ok(astra.reasoning.efforts.some(effort => effort.id === 'ultra'))
      state.failOpenai = true
      await refresh()
      assert.equal(warnings.length, 2)
    } finally {
      dispose()
    }
  })
})

test('apply fails open when the adapter registry or pi-ai descriptor shape is unavailable', async () => {
  const noDescriptor = {
    resolveModel: async (provider, model) => ({ provider, id: model, name: model }),
    prepareCall: async (provider, model) => ({
      model: { provider, id: model, name: model },
      stream: () => (async function* () {})()
    }),
    stream: () => (async function* () {})(),
  }
  const { fetchImpl } = sourceFetch()
  await withFetch(fetchImpl, async () => {
    const { ctx, warnings, emitted, refresh } = makeCtx(noDescriptor)
    const dispose = apply(ctx, applyOptions())
    try {
      await refresh()
      assert.deepEqual(emitted, [])
      const info = await ctx.llm.adapters.get('openai-beta').adapter.resolveModel('openai-beta', 'gpt-6.3-astra')
      assert.deepEqual(info, { provider: 'openai-beta', id: 'gpt-6.3-astra', name: 'gpt-6.3-astra' })
      assert.equal(warnings.length, 1)
      assert.match(warnings[0], /automatic reasoning levels are unavailable/)
    } finally {
      dispose()
    }
  })
  await withFetch(fetchImpl, async () => {
    const missing = {
      llm: {},
      on() { return () => {} },
      emit() {},
      get() {},
      logger: { warn(message) { this.messages = (this.messages ?? []).concat(message) } },
    }
    const dispose = apply(missing, applyOptions({ sourceUrl: DEFAULT_SOURCE_URL, deepseekSourceUrl: DEFAULT_DEEPSEEK_SOURCE_URL }))
    try {
      assert.equal(missing.logger.messages.length, 2)
      assert.ok(missing.logger.messages.some(message => /adapter registry is unavailable/.test(message)))
      assert.ok(missing.logger.messages.some(message => /systemPrompt context is unavailable/.test(message)))
    } finally {
      dispose()
    }
  })
})

test('apply exposes the catalog service for the settings host and reports each source result', async () => {
  const { adapter } = makeAdapter([{ id: 'gpt-6.3-astra' }, { id: 'deepseek-flash' }])
  const state = { failOpenai: false, document: CODEX_DOCUMENT }
  const { fetchImpl } = sourceFetch({
    openai() {
      if (state.failOpenai) throw new Error('offline-openai')
      return Response.json(state.document)
    },
  })
  await withFetch(fetchImpl, async () => {
    const { ctx, registration, emitted, warnings, provided } = makeCtx(adapter)
    const dispose = apply(ctx, applyOptions())
    try {
      const service = provided.get('issueFixesReasoningCatalog')
      assert.ok(service)
      await service.refresh()
      assert.equal(typeof service.refresh, 'function')
      ctx.llm.adapters.set('empty', { adapter: makeAdapter([]).adapter })
      const listed = await service.listModels()
      assert.equal(listed.ok, true)
      assert.deepEqual(listed.value.providers.map(item => item.id), ['openai-beta'])
      const provider = listed.value.providers.find(item => item.id === 'openai-beta')
      assert.equal(provider.name, 'openai-beta')
      assert.deepEqual(provider.models.map(model => [model.id, model.matched, model.levels.includes('ultra')]), [
        ['gpt-6.3-astra', 'gpt-6.3-astra', true],
        ['deepseek-flash', 'deepseek-flash', false],
      ])

      const first = service.refresh()
      const second = service.refresh()
      assert.equal(first, second)
      const unchanged = await first
      assert.equal(unchanged.ok, true)
      assert.equal(unchanged.updated, false)
      assert.deepEqual(unchanged.sources, {
        openai: { ok: true, count: 3 },
        deepseek: { ok: true, count: 2 },
      })
      const beforeEmit = emitted.length

      state.document = {
        models: [
          ...CODEX_DOCUMENT.models,
          { slug: 'gpt-6.4-orbit', default_reasoning_level: 'high', supported_reasoning_levels: ['high', 'max'] },
        ],
      }
      const changed = await service.refresh()
      assert.equal(changed.ok, true)
      assert.equal(changed.updated, true)
      assert.equal(changed.sources.openai.count, 4)
      assert.equal(emitted.length, beforeEmit, 'new model is not on this route')

      state.failOpenai = true
      const partial = await service.refresh()
      assert.equal(partial.ok, false)
      assert.equal(partial.updated, false)
      assert.equal(partial.sources.openai.ok, false)
      assert.equal(partial.sources.openai.error, 'offline-openai')
      assert.equal(partial.sources.openai.count, 4)
      assert.equal(partial.sources.deepseek.ok, true)
      assert.equal(warnings.filter(message => /could not refresh the openai/.test(message)).length, 1)
      const astra = await registration.adapter.resolveModel('openai-beta', 'gpt-6.3-astra')
      assert.ok(astra.reasoning.efforts.some(effort => effort.id === 'ultra'))

      state.failOpenai = false
      state.document = { models: [] }
      const empty = await service.refresh()
      assert.equal(empty.ok, false)
      assert.equal(empty.updated, false)
      assert.equal(empty.sources.openai.ok, false)
      assert.equal(empty.sources.openai.count, 4)
      assert.match(empty.sources.openai.error, /no gpt-\* models/)
      const cached = await registration.adapter.resolveModel('openai-beta', 'gpt-6.3-astra')
      assert.ok(cached.reasoning.efforts.some(effort => effort.id === 'ultra'))

      dispose()
      assert.equal(provided.has('issueFixesReasoningCatalog'), false)
    } finally {
      dispose()
    }
  })
})
