import { isRecord } from './stream-utils.js'
import { DEFAULT_TIMEOUT_MS as DEFAULT_GLOB_TIMEOUT_MS } from './glob-resilient.js'

export const MANUAL_REFRESH_SERVICE = 'issueFixesReasoningLevels'
export const MANUAL_REFRESH_METHOD = 'refresh'
export const READ_CONFIG_METHOD = 'readConfig'
export const UPDATE_CONFIG_METHOD = 'updateConfig'
export const LIST_MODELS_METHOD = 'listModels'

const REMOTE_METHOD_DESCRIPTOR = '@deepseek-ai/dsh-typert-protocol/remote-methods'
const MAX_TIMER_DELAY_MS = 2_147_483_647
const ROW_IDS = Object.freeze({
  reasoning: 'issue-fixes-reasoning-levels',
  glob: 'issue-fixes-glob-resilient',
})
export const DEFAULTS = Object.freeze({
  autoRefresh: true,
  timeoutMs: DEFAULT_GLOB_TIMEOUT_MS,
  excludes: Object.freeze([]),
})

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function failure(code, error) {
  return { ok: false, code, error }
}

/**
 * Normalize one reasoningModels config value into provider -> model -> 'on'|'off'.
 * Legacy arrays list explicitly enabled model ids.
 * @param {unknown} value - raw reasoningModels field.
 * @returns {Record<string, Record<string, 'on' | 'off'>>} normalized overrides.
 */
export function readReasoningOverrides(value) {
  const overrides = {}
  if (!isRecord(value)) return overrides
  for (const [provider, entries] of Object.entries(value)) {
    const name = typeof provider === 'string' ? provider.trim() : ''
    if (!name) continue
    const models = {}
    if (Array.isArray(entries)) {
      for (const id of entries) {
        if (typeof id === 'string' && id.trim()) models[id.trim()] = 'on'
      }
    } else if (isRecord(entries)) {
      for (const [model, choice] of Object.entries(entries)) {
        const id = typeof model === 'string' ? model.trim() : ''
        if (!id) continue
        if (choice === 'on' || choice === true) models[id] = 'on'
        else if (choice === 'off' || choice === false) models[id] = 'off'
      }
    }
    if (Object.keys(models).length > 0) overrides[name] = models
  }
  return overrides
}

/**
 * Read the editable reasoning-row settings.
 * @param {unknown} config - raw row config.
 * @returns {{autoRefresh: boolean, reasoningModels: Record<string, Record<string, 'on' | 'off'>>}} displayed values.
 */
export function readReasoningConfig(config) {
  const source = isRecord(config) ? config : {}
  return {
    autoRefresh: source.autoRefresh === undefined || source.autoRefresh === true,
    reasoningModels: readReasoningOverrides(source.reasoningModels),
  }
}

/**
 * Read the editable glob settings from one row config.
 * @param {unknown} config - raw row config.
 * @returns {{timeoutMs?: number, excludes: string[]}} displayed values.
 */
export function readGlobConfig(config) {
  const source = isRecord(config) ? config : {}
  const timeoutMs = Number.isInteger(source.timeoutMs) && source.timeoutMs > 0
    && source.timeoutMs <= MAX_TIMER_DELAY_MS ? source.timeoutMs : undefined
  const excludes = Array.isArray(source.excludes)
    ? [...new Set(source.excludes.filter(value => typeof value === 'string'
      && value.trim() && value.trim() !== '!' && !value.includes('\0')).map(value => value.trim()))]
    : []
  return { ...(timeoutMs === undefined ? {} : { timeoutMs }), excludes }
}

/**
 * Validate a reasoning-row patch and merge it into the current raw config,
 * preserving unrelated fields and removing values equal to defaults.
 * @param {Record<string, unknown>} current - current raw config.
 * @param {unknown} patch - fields from the page.
 * @returns {Record<string, unknown>} next raw config.
 */
export function mergeReasoningConfig(current, patch) {
  if (!isRecord(patch)) throw new TypeError('patch must be an object')
  for (const key of Object.keys(patch)) {
    if (key !== 'autoRefresh' && key !== 'reasoningModels') throw new TypeError(`unknown field ${key}`)
  }
  const next = { ...(isRecord(current) ? current : {}) }
  if (Object.hasOwn(patch, 'autoRefresh')) {
    if (typeof patch.autoRefresh !== 'boolean') throw new TypeError('autoRefresh must be boolean')
    if (patch.autoRefresh) delete next.autoRefresh
    else next.autoRefresh = false
  }
  if (Object.hasOwn(patch, 'reasoningModels')) {
    if (!isRecord(patch.reasoningModels)) throw new TypeError('reasoningModels must map routes to per-model overrides')
    const overrides = {}
    for (const [provider, entries] of Object.entries(patch.reasoningModels)) {
      const name = typeof provider === 'string' ? provider.trim() : ''
      if (!name) throw new TypeError('route ids must be non-empty')
      if (!isRecord(entries)) throw new TypeError(`route ${name} must map model ids to "on" or "off"`)
      const models = {}
      for (const [model, choice] of Object.entries(entries)) {
        const id = typeof model === 'string' ? model.trim() : ''
        if (!id) throw new TypeError(`route ${name} has an empty model id`)
        if (choice !== 'on' && choice !== 'off') throw new TypeError(`route ${name} model ${id} must be "on" or "off"`)
        models[id] = choice
      }
      if (Object.keys(models).length > 0) overrides[name] = models
    }
    if (Object.keys(overrides).length === 0) delete next.reasoningModels
    else next.reasoningModels = overrides
  }
  return next
}

/**
 * Validate a glob tab patch and merge it into the current raw config,
 * preserving unrelated fields and removing values equal to defaults.
 * @param {Record<string, unknown>} current - current raw config.
 * @param {unknown} patch - fields from the page.
 * @returns {Record<string, unknown>} next raw config.
 */
export function mergeGlobConfig(current, patch) {
  if (!isRecord(patch)) throw new TypeError('patch must be an object')
  for (const key of Object.keys(patch)) {
    if (key !== 'timeoutMs' && key !== 'excludes') throw new TypeError(`unknown field ${key}`)
  }
  const next = { ...(isRecord(current) ? current : {}) }
  if (Object.hasOwn(patch, 'timeoutMs')) {
    const value = patch.timeoutMs
    if (value === null || value === undefined) delete next.timeoutMs
    else if (!Number.isInteger(value) || value < 1 || value > MAX_TIMER_DELAY_MS) {
      throw new TypeError('timeoutMs must be a positive integer within the timer range')
    } else next.timeoutMs = value
  }
  if (Object.hasOwn(patch, 'excludes')) {
    if (!Array.isArray(patch.excludes)) throw new TypeError('excludes must be a list of glob patterns')
    const list = new Set()
    for (const item of patch.excludes) {
      if (typeof item !== 'string') throw new TypeError('excludes must contain strings')
      const trimmed = item.trim()
      if (!trimmed || trimmed === '!' || trimmed.includes('\0')) {
        throw new TypeError('excludes must contain non-empty glob patterns')
      }
      list.add(trimmed)
    }
    if (list.size === 0) delete next.excludes
    else next.excludes = [...list]
  }
  return next
}

class PanelSettingsService {
  constructor(ctx, handlers = {}) {
    this.ctx = ctx
    this.run = handlers.refresh
    this.list = handlers.listModels
  }

  refresh() {
    return this.run()
  }

  async listModels() {
    try {
      if (typeof this.list !== 'function') return failure('unavailable', 'model catalog is unavailable')
      const result = await this.list()
      if (result === null || typeof result !== 'object' || typeof result.ok !== 'boolean') {
        return failure('list-failed', 'model catalog returned an invalid response')
      }
      return result
    } catch (error) {
      return failure('list-failed', messageOf(error))
    }
  }

  editor() {
    const ctx = this.ctx
    const editor = typeof ctx?.get === 'function' ? ctx.get('configEditor') : ctx?.configEditor
    return editor?.entries && typeof editor.editRow === 'function' ? editor : undefined
  }

  rowConfig(editor, rowId) {
    return editor.entries().find(entry => entry?.options?.id === rowId)?.options?.config
  }

  async readConfig() {
    try {
      const editor = this.editor()
      if (editor === undefined) return failure('unavailable', 'configuration editor is unavailable')
      return {
        ok: true,
        value: {
          reasoning: readReasoningConfig(this.rowConfig(editor, ROW_IDS.reasoning)),
          glob: readGlobConfig(this.rowConfig(editor, ROW_IDS.glob)),
          defaults: {
            autoRefresh: DEFAULTS.autoRefresh,
            timeoutMs: DEFAULTS.timeoutMs,
            excludes: [],
          },
        },
      }
    } catch (error) {
      return failure('read-failed', messageOf(error))
    }
  }

  async updateConfig(section, patch) {
    try {
      const editor = this.editor()
      if (editor === undefined) return failure('unavailable', 'configuration editor is unavailable')
      if (typeof section !== 'string') return failure('invalid-section', `unknown settings section: ${String(section)}`)
      const rowId = ROW_IDS[section]
      if (rowId === undefined) return failure('invalid-section', `unknown settings section: ${String(section)}`)
      const entry = editor.entries().find(candidate => candidate?.options?.id === rowId)
      if (entry === undefined) return failure('missing-entry', `plugin row ${rowId} is not available`)
      const merge = section === 'reasoning' ? mergeReasoningConfig : mergeGlobConfig
      let changes, resets
      try {
        changes = merge({}, patch)
        resets = Object.keys(patch).filter(key => !Object.hasOwn(changes, key))
      } catch (error) {
        return failure('invalid-config', messageOf(error))
      }
      let next
      try {
        await editor.editRow(entry, current => {
          next = { ...current, ...changes }
          for (const key of resets) delete next[key]
          return next
        })
      } catch (error) {
        return failure('save-failed', messageOf(error))
      }
      return {
        ok: true,
        value: section === 'reasoning' ? readReasoningConfig(next) : readGlobConfig(next),
      }
    } catch (error) {
      return failure('read-failed', messageOf(error))
    }
  }
}

Object.defineProperty(PanelSettingsService.prototype, REMOTE_METHOD_DESCRIPTOR, {
  configurable: true,
  value: Object.freeze({
    version: 1,
    methods: Object.freeze([
      Object.freeze({ method: MANUAL_REFRESH_METHOD, invocation: Object.freeze({ kind: 'direct' }) }),
      Object.freeze({ method: READ_CONFIG_METHOD, invocation: Object.freeze({ kind: 'direct' }) }),
      Object.freeze({ method: UPDATE_CONFIG_METHOD, invocation: Object.freeze({ kind: 'direct' }) }),
      Object.freeze({ method: LIST_MODELS_METHOD, invocation: Object.freeze({ kind: 'direct' }) }),
    ]),
  }),
})

export function installPanelSettings(ctx, handlers) {
  if (typeof ctx?.provide !== 'function') return () => {}
  try {
    const service = new PanelSettingsService(ctx, typeof handlers === 'function'
      ? { refresh: handlers } : handlers)
    service.typertRemote = Object.freeze({
      service,
      serviceKey: MANUAL_REFRESH_SERVICE,
      namespace: MANUAL_REFRESH_SERVICE,
    })
    const dispose = ctx.provide(MANUAL_REFRESH_SERVICE, service)
    return () => {
      try {
        if (typeof dispose === 'function') dispose()
      } catch {
        // Service cleanup is best effort.
      }
    }
  } catch (error) {
    try {
      ctx?.logger?.warn?.(`issue-fixes-reasoning-levels: could not expose page settings: ${messageOf(error)}`)
    } catch {
      // Diagnostics must never break plugin startup.
    }
    return () => {}
  }
}
