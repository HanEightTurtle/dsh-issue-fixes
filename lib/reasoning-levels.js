import { isDeepStrictEqual } from 'node:util'
import { isRecord } from './stream-utils.js'
import {
  MANUAL_REFRESH_METHOD,
  MANUAL_REFRESH_SERVICE,
} from './panel-settings.js'

export const name = 'issue-fixes-reasoning-levels'
export const inject = ['llm']

export const DEFAULT_SOURCE_URL = 'https://raw.githubusercontent.com/openai/codex/refs/heads/main/codex-rs/models-manager/models.json'
export const DEFAULT_DEEPSEEK_SOURCE_URL = 'https://api.github.com/repos/anomalyco/models.dev/contents/providers/deepseek/models?ref=dev'
export const DEFAULT_REFRESH_INTERVAL_MS = 3 * 24 * 60 * 60 * 1000
export { MANUAL_REFRESH_SERVICE, MANUAL_REFRESH_METHOD }

const FETCH_TIMEOUT_MS = 30_000
// Keep only source data across Cordis config reloads, never a prior activation's effects.
const hostCatalogs = new WeakMap()
const LEVEL_ORDER = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const RESPONSE_APIS = new Set(['openai-responses', 'openai-codex-responses', 'azure-openai-responses'])
const ULTRA_FALLBACK = LEVEL_ORDER.slice(1).reverse()
const ULTRA_DESCRIPTION = 'Maximum reasoning with automatic task delegation'
const PERSISTENT_DESCRIPTION = 'Keep working on long-running tasks'
const ULTRA_GUIDANCE = 'Ultra mode is active. Use the strongest supported reasoning effort, plan the work, verify the result, and proactively delegate bounded independent work when a subagent tool is available. Respect the user\'s limits and existing tool policy.'
const PERSISTENT_GUIDANCE = 'Persistent mode is active for this turn. Continue toward the user\'s goal: test results, try alternatives after recoverable failures, and verify before finishing. Stop when the task is complete, genuinely blocked, or out of scope.'

function publicError(error) {
  if (error instanceof SyntaxError) return 'invalid catalog syntax'
  const message = error instanceof Error ? error.message : String(error)
  return message.replace(/https?:\/\/[^\s"'`<>]+/gi, safeSource)
}

function warn(ctx, message) {
  try {
    ctx?.logger?.warn?.(message)
  } catch {
    // Diagnostics must never break a model call.
  }
}

function safeSource(sourceUrl) {
  try {
    const url = new URL(sourceUrl)
    return url.origin + url.pathname
  } catch {
    return 'configured source'
  }
}

function normalizeRaw(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}

function normalizeLevelId(value) {
  const raw = normalizeRaw(value)
  if (raw === 'none' || raw === 'disabled' || raw === 'off') return 'off'
  if (LEVEL_ORDER.includes(raw)) return raw
  if (raw === 'ultra' || raw === 'persistent') return raw
  return ''
}

function makeEntry({ id, family, efforts, defaultEffort, preferred }) {
  const supported = new Map()
  for (const effort of efforts) {
    const raw = normalizeRaw(effort)
    const key = normalizeLevelId(raw)
    if (key && !supported.has(key)) supported.set(key, raw === 'off' ? 'none' : raw)
  }
  const levels = LEVEL_ORDER.filter(key => supported.has(key)).map(key => ({ id: key, wire: supported.get(key) }))
  if (!levels.some(level => level.id !== 'off')) return undefined
  const entry = { id, family, levels }
  const fallback = family === 'deepseek' ? 'high' : undefined
  const selected = normalizeLevelId(defaultEffort) || fallback
  if (supported.has(selected)) entry.defaultEffort = selected
  if (supported.has('ultra')) {
    const target = family === 'deepseek' && supported.has('max') ? 'max' : normalizeRaw(preferred)
    entry.ultra = { preferred: ULTRA_FALLBACK.includes(target) ? target : undefined }
  }
  if (supported.has('persistent')) entry.persistent = true
  return Object.freeze(entry)
}

/**
 * Parse the OpenAI Codex model catalog JSON into model-id -> entry.
 * Only `gpt-*` models are supported for now.
 * @param {unknown} document - parsed Codex models.json.
 * @returns {Map<string, object>} parsed entries.
 */
export function parseCodexCatalog(document) {
  const catalog = new Map()
  if (!isRecord(document) || !Array.isArray(document.models)) return catalog
  for (const item of document.models) {
    if (!isRecord(item)) continue
    const id = typeof item.slug === 'string' ? item.slug.trim() : ''
    if (!id.startsWith('gpt-')) continue
    if (!Array.isArray(item.supported_reasoning_levels)) continue
    const entry = makeEntry({
      id,
      family: 'openai',
      efforts: item.supported_reasoning_levels.map(level => isRecord(level) ? level.effort : level),
      defaultEffort: item.default_reasoning_level,
      preferred: item.multi_agent_reasoning_effort,
    })
    if (entry !== undefined) catalog.set(id, entry)
  }
  return catalog
}

function sectionBody(text, name) {
  const lines = text.split(/\r?\n/)
  const body = []
  let inside = false
  for (const line of lines) {
    const header = /^\s*\[([^\]]+)\]\s*(?:#.*)?$/.exec(line)
    if (header !== null) {
      if (inside) break
      inside = header[1].trim() === name
      continue
    }
    if (inside) body.push(line)
  }
  return body.join('\n')
}

/**
 * Parse one models.dev DeepSeek provider TOML model file.
 * @param {string} text - TOML document text.
 * @param {string} fallbackId - model id derived from the file name.
 * @returns {{entry: object, aliases: string[]} | undefined} parsed entry.
 */
export function parseDeepSeekToml(text, fallbackId) {
  if (typeof text !== 'string') return undefined
  const id = typeof fallbackId === 'string' ? fallbackId.trim().replace(/\.toml$/i, '') : ''
  if (!id.startsWith('deepseek-')) return undefined
  const baseModel = /^\s*base_model\s*=\s*"([^"]+)"/m.exec(text)?.[1]?.trim() ?? ''
  const baseId = baseModel.length > 0 ? baseModel.slice(baseModel.lastIndexOf('/') + 1) : ''
  const capabilities = sectionBody(text, 'capabilities')
  if (capabilities.length === 0) return undefined
  const reasoningLine = /^\s*reasoning\s*=\s*\{(.*)\}\s*(?:#.*)?$/m.exec(capabilities)
  if (reasoningLine === null) return undefined
  const body = reasoningLine[1]
  if (!/\bsupported\s*=\s*true\b/.test(body)) return undefined
  const toggle = /\btoggle\s*=\s*true\b/.test(body)
  const effortsText = /\beffort\s*=\s*\[([^\]]*)\]/.exec(body)?.[1] ?? ''
  const efforts = Array.from(effortsText.matchAll(/"([^"]+)"/g), match => match[1])
  if (toggle) efforts.push('off')
  const defaultText = /\bdefault\s*=\s*\{[^}]*\bvalue\s*=\s*"([^"]+)"/.exec(body)?.[1]
  const entry = makeEntry({ id, family: 'deepseek', efforts, defaultEffort: defaultText })
  if (entry === undefined) return undefined
  const aliases = []
  if (baseId !== id && baseId.startsWith('deepseek-')) aliases.push(baseId)
  return { entry, aliases }
}

async function request(url, { fetchImpl = globalThis.fetch, signal }, accept) {
  signal?.throwIfAborted()
  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS)
  const response = await fetchImpl(url, {
    headers: accept ? { accept } : undefined,
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return response
}

/**
 * Fetch and parse the OpenAI Codex catalog. Network and shape errors throw;
 * callers keep their previous catalog.
 * @param {string} sourceUrl - catalog URL.
 * @param {{ fetchImpl?: Function, signal?: AbortSignal }} [options] - injectable fetch/signal.
 * @returns {Promise<Map<string, object>>} parsed catalog.
 */
export async function fetchCatalog(sourceUrl, options = {}) {
  const response = await request(sourceUrl, options, 'application/json')
  const document = await response.json()
  if (!isRecord(document) || !Array.isArray(document.models)) {
    throw new Error('catalog has no models array')
  }
  const catalog = parseCodexCatalog(document)
  if (catalog.size === 0) throw new Error('catalog parsed no gpt-* models')
  return catalog
}

/**
 * Fetch and parse the models.dev DeepSeek provider model files from GitHub.
 * The source URL is the GitHub contents API directory listing; each entry's
 * `download_url` supplies one TOML model file.
 * @param {string} sourceUrl - GitHub contents API directory URL.
 * @param {{ fetchImpl?: Function, signal?: AbortSignal }} [options] - injectable fetch/signal.
 * @returns {Promise<Map<string, object>>} parsed catalog including base-model aliases.
 */
export async function fetchDeepSeekCatalog(sourceUrl, options = {}) {
  const response = await request(sourceUrl, options, 'application/vnd.github+json')
  const listing = await response.json()
  if (!Array.isArray(listing)) throw new Error('deepseek catalog listing is not an array')
  const files = listing.filter(entry => isRecord(entry)
    && typeof entry.name === 'string'
    && entry.name.startsWith('deepseek-') && entry.name.endsWith('.toml')
    && typeof entry.download_url === 'string')
  if (files.length === 0) throw new Error('deepseek catalog listing has no model files')
  const parsed = await Promise.all(files.map(async file => {
    const fileResponse = await request(file.download_url, options)
    return parseDeepSeekToml(await fileResponse.text(), file.name)
  }))
  const primary = new Map()
  const aliases = new Map()
  for (const result of parsed) {
    if (result === undefined) continue
    primary.set(result.entry.id, result.entry)
    for (const alias of result.aliases) {
      if (alias !== result.entry.id) aliases.set(alias, result.entry)
    }
  }
  const catalog = new Map(primary)
  for (const [alias, entry] of aliases) {
    if (!catalog.has(alias)) catalog.set(alias, entry)
  }
  if (catalog.size === 0) throw new Error('deepseek catalog parsed no models')
  return catalog
}

/**
 * Find a catalog entry by exact model id, then by the last path segment for
 * provider-prefixed ids.
 * @param {Map<string, object>} catalog - parsed catalog.
 * @param {string} modelId - provider model id.
 * @returns {object | undefined} the matched entry.
 */
export function catalogEntry(catalog, modelId) {
  if (!(catalog instanceof Map) || typeof modelId !== 'string' || modelId.length === 0) return undefined
  const exact = catalog.get(modelId)
  if (exact !== undefined) return exact
  const slash = modelId.lastIndexOf('/')
  if (slash >= 0) return catalog.get(modelId.slice(slash + 1))
  return undefined
}

/**
 * Resolve the native effort Ultra should run at.
 * @param {string} preferred - catalog's multi-agent effort, when present.
 * @param {Set<string> | readonly string[]} supported - supported native effort ids.
 * @returns {string | undefined} a non-off native effort id.
 */
export function resolveUltraEffort(preferred, supported) {
  const has = value => supported instanceof Set ? supported.has(value) : Array.isArray(supported) && supported.includes(value)
  const candidates = [typeof preferred === 'string' ? preferred.trim().toLowerCase() : '', ...ULTRA_FALLBACK]
  for (const candidate of candidates) {
    if (candidate.length === 0 || candidate === 'ultra' || candidate === 'persistent' || candidate === 'off') continue
    if (has(candidate)) return candidate
  }
  return undefined
}

function supportedLevelsFromMap(levels) {
  const result = []
  for (const level of LEVEL_ORDER) {
    const value = levels[level]
    if (value === null) continue
    if ((level === 'xhigh' || level === 'max') && value === undefined) continue
    const wire = typeof value === 'string' ? value : (level === 'off' ? 'none' : level)
    result.push({ id: level, wire })
  }
  return result
}

function buildAutoMap(entry) {
  const map = {}
  for (const level of LEVEL_ORDER) map[level] = null
  for (const level of entry.levels) map[level.id] = level.wire
  return map
}

function planFor(state, entry, provider, descriptor, profile) {
  const { id, api } = descriptor
  const override = state.reasoningModels.get(provider)?.get(id)
  if (override === 'off' || !entry) return
  if (api !== 'openai-completions' && !RESPONSE_APIS.has(api)) return
  if (descriptor.compat?.supportsReasoningEffort === false) return
  const manuallyDisabled = profile?.modelOverrides?.[id]?.reasoningEfforts === false
    || (Array.isArray(profile?.models) && profile.models.some(model => model?.id === id && model.reasoningEfforts === false))
  if (manuallyDisabled && override !== 'on') return
  const autoFilled = descriptor.reasoning !== true
  const map = autoFilled ? buildAutoMap(entry) : { ...descriptor.thinkingLevelMap }
  const nativeLevels = autoFilled ? entry.levels : supportedLevelsFromMap(map)
  const nativeIds = new Set(nativeLevels.map(level => level.id))
  let carrier
  if (entry.persistent === true && RESPONSE_APIS.has(api)) {
    // pi-ai consults off and the route default even when the caller selects nothing.
    carrier = LEVEL_ORDER.find(id => id !== 'off' && id !== profile?.reasoning && map[id] === null)
    if (carrier !== undefined) map[carrier] = 'disabled'
  }
  const extra = new Map()
  if (entry.ultra !== undefined) {
    const effective = resolveUltraEffort(entry.ultra.preferred, nativeIds)
    if (effective !== undefined) extra.set('ultra', effective)
  }
  if (carrier !== undefined) extra.set('persistent', carrier)
  if (!autoFilled && extra.size === 0) return undefined

  const visibleIds = new Set([...nativeIds, ...extra.keys()])
  let defaultEffort
  if (autoFilled) {
    const configured = normalizeLevelId(profile?.reasoning)
    if (visibleIds.has(configured)) defaultEffort = configured
    else if (visibleIds.has(entry.defaultEffort)) defaultEffort = entry.defaultEffort
  }
  return { carrier, nativeLevels, extra, autoFilled, defaultEffort, map }
}

// PiAiAdapter captures this.current() at preparation but reads this.modelOf() again at dispatch.
function callReceiver(adapter, snapshot, provider, model, descriptor, plan) {
  const selected = { ...descriptor, reasoning: true, thinkingLevelMap: plan.map }
  const receiver = Object.create(adapter)
  if (typeof adapter.modelOf === 'function') {
    receiver.current = () => snapshot
    receiver.modelOf = (source, route, id) => source === snapshot && route === provider && id === model
      ? selected : adapter.modelOf(source, route, id)
  } else {
    const models = Object.create(snapshot.models)
    models.getModel = (route, id) => route === provider && id === model
      ? selected : snapshot.models.getModel(route, id)
    receiver.current = () => ({ ...snapshot, models })
  }
  return receiver
}

/**
 * Apply one request plan's levels to an adapter's model metadata.
 * Existing native efforts are kept; the hidden carrier and stale synthetic
 * levels are removed, then Ultra -> Persistent are appended.
 * @param {object} info - adapter model metadata.
 * @param {object | undefined} plan - request plan from `planFor`.
 * @returns {object} original or decorated metadata.
 */
export function decorateModelInfo(info, plan) {
  if (!isRecord(info) || !isRecord(plan)) return info
  const existingEfforts = isRecord(info.reasoning) && Array.isArray(info.reasoning.efforts)
    ? info.reasoning.efforts
    : []
  const efforts = existingEfforts.filter(effort => typeof effort?.id !== 'string'
    || (effort.id !== plan.carrier && effort.id !== 'ultra' && effort.id !== 'persistent'))
  if (efforts.length === 0) {
    for (const { id } of plan.nativeLevels) efforts.push({ id, name: id.charAt(0).toUpperCase() + id.slice(1) })
  }
  if (plan.extra instanceof Map && plan.extra.has('ultra')) {
    efforts.push({ id: 'ultra', name: 'Ultra', description: ULTRA_DESCRIPTION })
  }
  if (plan.extra instanceof Map && plan.extra.has('persistent')) {
    efforts.push({ id: 'persistent', name: 'Persistent', description: PERSISTENT_DESCRIPTION })
  }
  let defaultEffort = plan.autoFilled ? plan.defaultEffort : info.reasoning?.defaultEffort
  if (defaultEffort !== undefined && !efforts.some(effort => effort?.id === defaultEffort)) {
    defaultEffort = undefined
  }
  if (existingEfforts.length === efforts.length
    && efforts.every((effort, index) => effort === existingEfforts[index])
    && info.reasoning?.defaultEffort === defaultEffort) return info
  return {
    ...info,
    reasoning: {
      efforts,
      ...(defaultEffort === undefined ? {} : { defaultEffort }),
    },
  }
}

/**
 * Translate one extra selection to the native level the pi-ai adapter accepts,
 * and materialize an automatic official default when a direct stream omits it.
 * @param {object} options - generate/prepare options.
 * @param {object | undefined} plan - request plan from `planFor`.
 * @returns {object} original or translated options.
 */
export function translateReasoningEffort(options, plan) {
  if (!isRecord(options) || !isRecord(plan)) return options
  const current = options.reasoningEffort
  const effective = current === undefined && plan.autoFilled ? plan.defaultEffort : current
  const next = plan.extra instanceof Map ? plan.extra.get(effective) ?? effective : effective
  if (next === current) return options
  return { ...options, reasoningEffort: next }
}

/**
 * Fixed guidance for the active model selection, or empty text otherwise.
 * @param {object | undefined} context - prompt assembly context, carrying the
 * captured step `modelSelection` when inside an agent step.
 * @param {Function} lookupPlan - the active adapter's plan for this route.
 * @returns {string} guidance text.
 */
export function guidanceFor(context, lookupPlan) {
  if (!isRecord(context)) return ''
  let selection = context.modelSelection
  if (!isRecord(selection)) {
    const agent = context.agent ?? context
    try {
      selection = typeof agent?.model?.current === 'function' ? agent.model.current() : undefined
    } catch {
      selection = undefined
    }
    if (!isRecord(selection)) selection = agent?.options
  }
  const { provider, model, reasoningEffort } = selection ?? {}
  if (reasoningEffort !== 'ultra' && reasoningEffort !== 'persistent') return ''
  if (!provider || !model || !lookupPlan?.(provider, model)?.extra.has(reasoningEffort)) return ''
  return reasoningEffort === 'ultra' ? ULTRA_GUIDANCE : PERSISTENT_GUIDANCE
}

function modelCount(catalog) {
  // Aliases point to the same entry as their primary model.
  return new Set(catalog.values()).size
}

function warnUnexpected(ctx, state, key, message) {
  if (state.warned.has(key)) return
  state.warned.add(key)
  warn(ctx, message)
}

// Wrap adapter methods in place so other plugins wrapping the same adapter
// compose around this wrapper; a Proxy recurses when another plugin wraps it.
function patchAdapter(ctx, state, adapter) {
  let active = true
  const restores = []
  const lookup = (target, provider, model) => {
    if (!active) return
    const entry = catalogEntry(state.catalog, model)
    if (!entry) return
    try {
      const snapshot = target.current()
      const descriptor = typeof target.modelOf === 'function'
        ? target.modelOf(snapshot, provider, model) : snapshot.models.getModel(provider, model)
      if (!isRecord(descriptor) || descriptor.id !== model
        || (descriptor.provider !== undefined && descriptor.provider !== provider)) throw new Error('mismatched model descriptor')
      const plan = planFor(state, entry, provider, descriptor, snapshot.profiles?.get(provider))
      if (plan) return { plan, receiver: callReceiver(target, snapshot, provider, model, descriptor, plan) }
    } catch {
      warnUnexpected(ctx, state, `probe:${provider}`, `issue-fixes-reasoning-levels: could not read the adapter model descriptor for ${provider}/${model}; automatic reasoning levels are unavailable on this route`)
    }
  }
  const translate = (options, plan) => {
    try {
      return translateReasoningEffort(options, plan)
    } catch {
      warnUnexpected(ctx, state, 'translate', 'issue-fixes-reasoning-levels: could not translate request effort; using original options')
      return options
    }
  }
  const restore = () => {
    active = false
    for (const undo of restores) {
      try { undo() } catch {
        warnUnexpected(ctx, state, 'restore', 'issue-fixes-reasoning-levels: could not restore an adapter method')
      }
    }
  }
  const patch = (key, wrap) => {
    const original = adapter[key]
    if (typeof original !== 'function') return
    const previous = Object.getOwnPropertyDescriptor(adapter, key)
    const wrapper = wrap(original)
    Object.defineProperty(adapter, key, { value: wrapper, configurable: true, writable: true })
    restores.push(() => {
      if (Object.getOwnPropertyDescriptor(adapter, key)?.value !== wrapper) return
      if (previous) Object.defineProperty(adapter, key, previous)
      else delete adapter[key]
    })
  }
  try {
    patch('resolveModel', original => async function resolveModel(provider, model, signal) {
      const info = await original.call(this, provider, model, signal)
      if (!active) return info
      try {
        return decorateModelInfo(info, lookup(this, provider, model)?.plan)
      } catch {
        warnUnexpected(ctx, state, `decorate:${provider}`, `issue-fixes-reasoning-levels: could not decorate model metadata for ${provider}/${model}`)
        return info
      }
    })
    patch('prepareCall', original => async function prepareCall(provider, model, signal) {
      const binding = lookup(this, provider, model)
      const call = await original.call(binding?.receiver ?? this, provider, model, signal)
      if (!binding) return call
      try {
        const { plan } = binding
        return {
          ...call,
          model: decorateModelInfo(call.model, plan),
          stream: options => call.stream(translate(options, plan)),
        }
      } catch {
        warnUnexpected(ctx, state, `prepare:${provider}`, `issue-fixes-reasoning-levels: could not decorate prepared call for ${provider}/${model}`)
        return call
      }
    })
    patch('stream', original => function stream(options) {
      let binding
      try {
        binding = lookup(this, options?.provider, options?.model)
      } catch {
        warnUnexpected(ctx, state, 'stream', 'issue-fixes-reasoning-levels: could not read the stream route; using original options')
      }
      return original.call(binding?.receiver ?? this, translate(options, binding?.plan))
    })
  } catch (error) {
    restore()
    warnUnexpected(ctx, state, 'wrap', `issue-fixes-reasoning-levels: could not wrap adapter methods: ${publicError(error)}`)
    return undefined
  }
  return { restore, lookup }
}

function installAdapterWrapping(ctx, state) {
  const llm = ctx.llm ?? ctx.get?.('llm')
  const patched = new Map()
  const sync = () => {
    const adapters = llm?.adapters
    if (!(adapters instanceof Map)) {
      warnUnexpected(ctx, state, 'registry', 'issue-fixes-reasoning-levels: llm adapter registry is unavailable; model reasoning levels are not extended')
      return
    }
    const seen = new Set()
    for (const registration of adapters.values()) {
      if (!isRecord(registration) || !isRecord(registration.adapter)) continue
      const adapter = registration.adapter
      seen.add(adapter)
      if (!patched.has(adapter)) patched.set(adapter, patchAdapter(ctx, state, adapter))
    }
    for (const [adapter, patch] of patched) {
      if (seen.has(adapter)) continue
      patch?.restore()
      patched.delete(adapter)
    }
  }
  state.lookupPlan = (provider, model) => {
    const adapter = llm?.adapters?.get?.(provider)?.adapter
    return patched.get(adapter)?.lookup(adapter, provider, model)?.plan
  }
  state.notify = (before, after) => {
    if (!(llm?.adapters instanceof Map)) return
    for (const [provider, registration] of llm.adapters) {
      const adapter = registration?.adapter
      if (!patched.get(adapter)) continue
      try {
        const snapshot = adapter.current?.()
        const models = snapshot?.models?.getModels?.(provider) ?? []
        const profile = snapshot?.profiles?.get(provider)
        const changed = models.some(descriptor => {
          const model = descriptor.id
          const oldEntry = catalogEntry(before, model)
          const newEntry = catalogEntry(after, model)
          return !isDeepStrictEqual(oldEntry, newEntry) && !isDeepStrictEqual(
            planFor(state, oldEntry, provider, descriptor, profile), planFor(state, newEntry, provider, descriptor, profile))
        })
        if (changed) ctx.emit?.('llm/models-updated', provider)
      } catch (error) {
        warnUnexpected(ctx, state, `notify:${provider}`, `issue-fixes-reasoning-levels: could not announce updated reasoning levels for ${provider}: ${publicError(error)}`)
      }
    }
  }
  const off = ctx.on?.('llm/adapters-updated', () => {
    try { sync() } catch (error) {
      warnUnexpected(ctx, state, 'adapters-updated', `issue-fixes-reasoning-levels: adapter sync failed: ${publicError(error)}`)
    }
  }, { global: true })
  sync()
  return () => {
    try {
      off?.()
    } catch {
      // Event cleanup is best effort.
    }
    for (const patch of patched.values()) patch?.restore()
    state.notify(state.catalog, new Map())
    patched.clear()
  }
}

function installGuidance(ctx, lookupPlan) {
  let prompt
  try {
    prompt = ctx.get?.('systemPrompt') ?? ctx.systemPrompt
  } catch {
    prompt = undefined
  }
  if (!isRecord(prompt) || typeof prompt.context !== 'function') {
    warn(ctx, 'issue-fixes-reasoning-levels: systemPrompt context is unavailable; Ultra/Persistent guidance is not registered')
    return () => {}
  }
  try {
    return prompt.context({
      name: 'issue-fixes-reasoning-levels',
      order: 9000,
      text: context => guidanceFor(context, lookupPlan),
      interpolate: false,
      required: true,
    })
  } catch (error) {
    warn(ctx, `issue-fixes-reasoning-levels: could not register reasoning guidance: ${publicError(error)}`)
    return () => {}
  }
}

function mergedCatalog({ deepseek, openai }) {
  return new Map([...deepseek, ...openai])
}

function startRefresh(ctx, state) {
  let stopped = false
  let timer
  let controller
  let inFlight
  const schedule = () => {
    if (stopped || !state.autoRefresh) return
    timer = setTimeout(() => {
      timer = undefined
      void refresh()
    }, state.refreshIntervalMs)
    if (typeof timer?.unref === 'function') timer.unref()
  }
  const runRefresh = async () => {
    if (stopped) return { ok: false, updated: false, sources: {}, error: 'plugin is unloading' }
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    controller = new AbortController()
    const signal = controller.signal
    const outcome = { ok: false, updated: false, sources: {} }
    try {
      const sources = [
        { key: 'openai', url: state.sourceUrl, fetch: () => fetchCatalog(state.sourceUrl, { signal }) },
        { key: 'deepseek', url: state.deepseekSourceUrl, fetch: () => fetchDeepSeekCatalog(state.deepseekSourceUrl, { signal }) },
      ]
      const results = await Promise.allSettled(sources.map(source => source.fetch()))
      if (stopped) return { ok: false, updated: false, sources: {}, error: 'plugin is unloading' }
      for (let index = 0; index < sources.length; index += 1) {
        const source = sources[index]
        const result = results[index]
        if (result.status === 'fulfilled') {
          state.sourceCatalogs[source.key] = result.value
          state.failureLogged[source.key] = false
          outcome.sources[source.key] = { ok: true, count: modelCount(result.value) }
          continue
        }
        const error = result.reason
        const cached = modelCount(state.sourceCatalogs[source.key])
        if (signal.aborted || error?.name === 'AbortError') {
          outcome.sources[source.key] = { ok: false, count: cached, error: 'refresh aborted' }
          continue
        }
        outcome.sources[source.key] = { ok: false, count: cached, error: publicError(error) }
        if (state.failureLogged[source.key]) continue
        state.failureLogged[source.key] = true
        warn(ctx, `issue-fixes-reasoning-levels: could not refresh the ${source.key} model reasoning catalog from ${safeSource(source.url)}; keeping ${cached} cached entr${cached === 1 ? 'y' : 'ies'}: ${publicError(error)}`)
      }
      const before = state.catalog
      const next = mergedCatalog(state.sourceCatalogs)
      if (!isDeepStrictEqual(before, next)) {
        state.catalog = next
        outcome.updated = true
        state.notify(before, next)
      }
      outcome.ok = Object.values(outcome.sources).every(source => source.ok)
      return outcome
    } catch (error) {
      if (!stopped) {
        warnUnexpected(ctx, state, 'refresh', `issue-fixes-reasoning-levels: reasoning catalog refresh failed: ${publicError(error)}`)
        return { ...outcome, ok: false, error: publicError(error) }
      }
      return { ok: false, updated: false, sources: {}, error: 'plugin is unloading' }
    } finally {
      // One rejected DeepSeek download can leave its Promise.all siblings in flight.
      if (!outcome.ok) controller.abort()
      controller = undefined
      if (!stopped) schedule()
    }
  }
  const refresh = () => {
    inFlight ??= runRefresh().finally(() => {
      inFlight = undefined
    })
    return inFlight
  }
  if (state.autoRefresh) void refresh()
  return {
    refresh,
    dispose: () => {
      stopped = true
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      controller?.abort()
    },
  }
}

function parseReasoningOverrides(value) {
  const overrides = new Map()
  let invalid = false
  if (!isRecord(value)) return { overrides, invalid: value !== undefined }
  for (const [provider, entries] of Object.entries(value)) {
    const route = typeof provider === 'string' ? provider.trim() : ''
    if (!route) {
      invalid = true
      continue
    }
    const models = new Map()
    if (Array.isArray(entries)) {
      for (const id of entries) {
        const model = typeof id === 'string' ? id.trim() : ''
        if (!model) {
          invalid = true
          continue
        }
        models.set(model, 'on')
      }
    } else if (isRecord(entries)) {
      for (const [id, choice] of Object.entries(entries)) {
        const model = typeof id === 'string' ? id.trim() : ''
        if (!model) {
          invalid = true
          continue
        }
        if (choice === 'on' || choice === true) models.set(model, 'on')
        else if (choice === 'off' || choice === false) models.set(model, 'off')
        else invalid = true
      }
    } else {
      invalid = true
    }
    if (models.size > 0) overrides.set(route, models)
  }
  return { overrides, invalid }
}

function visibleCatalogLevels(entry) {
  if (!entry) return []
  const levels = entry.levels.map(level => level.id)
  if (entry.ultra !== undefined) levels.push('ultra')
  if (entry.persistent === true) levels.push('persistent')
  return levels
}

async function listReasoningModels(ctx, state) {
  const llm = ctx.llm ?? ctx.get?.('llm')
  if (!isRecord(llm)) return { ok: false, code: 'unavailable', error: 'model catalog is unavailable' }
  let providers
  try {
    if (typeof llm.listProviders === 'function') providers = llm.listProviders()
    else if (llm.adapters instanceof Map) providers = [...llm.adapters.keys()].map(id => ({ id, name: id }))
    else providers = []
  } catch {
    warnUnexpected(ctx, state, 'list-providers', `${name}: llm.listProviders failed`)
    return { ok: false, code: 'list-failed', error: 'Could not load model providers.' }
  }
  const result = []
  for (const info of Array.isArray(providers) ? providers : []) {
    if (!isRecord(info) || typeof info.id !== 'string' || info.id.length === 0) continue
    const provider = info.id
    let discovered = []
    let error
    try {
      if (typeof llm.listModels === 'function') {
        discovered = await llm.listModels(provider)
      } else {
        const adapter = llm.adapters instanceof Map ? llm.adapters.get(provider)?.adapter : undefined
        const snapshot = adapter?.current?.()
        discovered = (snapshot?.models?.getModels?.(provider) ?? []).map(model => ({
          provider,
          id: model.id,
          name: model.name ?? model.id,
        }))
      }
    } catch {
      error = 'Could not load models for this provider.'
      warnUnexpected(ctx, state, `list:${provider}`, `${name}: could not list models for ${provider}`)
    }
    const models = []
    for (const model of Array.isArray(discovered) ? discovered : []) {
      if (!isRecord(model) || typeof model.id !== 'string' || model.id.length === 0) continue
      const entry = catalogEntry(state.catalog, model.id)
      models.push({
        id: model.id,
        name: typeof model.name === 'string' && model.name.length > 0 ? model.name : model.id,
        matched: entry === undefined ? null : entry.id,
        levels: visibleCatalogLevels(entry),
      })
    }
    if (models.length === 0 && error === undefined) continue
    result.push({
      id: provider,
      name: typeof info.name === 'string' && info.name.length > 0 ? info.name : provider,
      models,
      ...(error === undefined ? {} : { error }),
    })
  }
  return { ok: true, value: { providers: result, catalogSize: state.catalog.size } }
}

function installCatalogService(ctx, service) {
  if (typeof ctx?.provide !== 'function') return () => {}
  try {
    const dispose = ctx.provide('issueFixesReasoningCatalog', Object.freeze(service))
    return () => {
      try {
        if (typeof dispose === 'function') dispose()
      } catch {
        // Service cleanup is best effort.
      }
    }
  } catch (error) {
    warn(ctx, `${name}: could not expose the reasoning catalog service: ${publicError(error)}`)
    return () => {}
  }
}

// Cordis constructs ordinary functions with `new` and discards their returned disposer.
export const apply = (ctx, config = {}) => {
  const sourceUrl = typeof config?.sourceUrl === 'string' && config.sourceUrl.length > 0
    ? config.sourceUrl
    : DEFAULT_SOURCE_URL
  const deepseekSourceUrl = typeof config?.deepseekSourceUrl === 'string' && config.deepseekSourceUrl.length > 0
    ? config.deepseekSourceUrl
    : DEFAULT_DEEPSEEK_SOURCE_URL
  let { refreshIntervalMs = DEFAULT_REFRESH_INTERVAL_MS } = config ?? {}
  if (!Number.isInteger(refreshIntervalMs) || refreshIntervalMs < 1 || refreshIntervalMs > 2_147_483_647) {
    warn(ctx, 'issue-fixes-reasoning-levels: refreshIntervalMs must be an integer from 1 to 2147483647; using the 3-day default')
    refreshIntervalMs = DEFAULT_REFRESH_INTERVAL_MS
  }
  const { autoRefresh = true, reasoningModels = {} } = config ?? {}
  if (typeof autoRefresh !== 'boolean') warn(ctx, `${name}: autoRefresh must be boolean; automatic refresh disabled`)
  const { overrides, invalid } = parseReasoningOverrides(reasoningModels)
  if (invalid) {
    warn(ctx, `${name}: reasoningModels must map routes to model overrides ("on"/"off") or legacy model-id lists; invalid entries ignored`)
  }
  const host = ctx[ctx.constructor?.root] ?? ctx
  const previous = hostCatalogs.get(host)
  const sourceCatalogs = previous?.sourceUrl === sourceUrl && previous.deepseekSourceUrl === deepseekSourceUrl
    ? previous.sourceCatalogs : { openai: new Map(), deepseek: new Map() }
  hostCatalogs.set(host, { sourceUrl, deepseekSourceUrl, sourceCatalogs })
  const state = {
    sourceUrl,
    deepseekSourceUrl,
    refreshIntervalMs,
    autoRefresh: autoRefresh === true,
    reasoningModels: overrides,
    sourceCatalogs,
    catalog: mergedCatalog(sourceCatalogs),
    warned: new Set(),
    failureLogged: { openai: false, deepseek: false },
  }
  const disposeAdapters = installAdapterWrapping(ctx, state)
  const disposeGuidance = installGuidance(ctx, state.lookupPlan)
  const refreshHandle = startRefresh(ctx, state)
  const disposeCatalogService = installCatalogService(ctx, {
    refresh: refreshHandle.refresh,
    listModels: () => listReasoningModels(ctx, state),
  })
  if (state.catalog.size) state.notify(new Map(), state.catalog)
  return () => {
    disposeCatalogService()
    refreshHandle.dispose()
    disposeAdapters()
    try {
      disposeGuidance()
    } catch {
      // Prompt context cleanup is best effort.
    }
  }
}
