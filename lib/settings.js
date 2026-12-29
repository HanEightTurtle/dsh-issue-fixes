import { installPanelSettings } from './panel-settings.js'

export const name = 'issue-fixes-settings'

const UNAVAILABLE_REFRESH = Object.freeze({
  ok: false,
  code: 'unavailable',
  updated: false,
  sources: {},
  error: 'reasoning levels plugin is disabled',
})

function catalogService(ctx) {
  try {
    return (typeof ctx?.get === 'function' ? ctx.get('issueFixesReasoningCatalog') : undefined)
      ?? ctx?.issueFixesReasoningCatalog
  } catch {
    return undefined
  }
}

export function apply(ctx) {
  const catalog = () => catalogService(ctx)
  return installPanelSettings(ctx, {
    refresh: () => {
      const service = catalog()
      return typeof service?.refresh === 'function' ? service.refresh() : { ...UNAVAILABLE_REFRESH }
    },
    listModels: () => {
      const service = catalog()
      return typeof service?.listModels === 'function'
        ? service.listModels()
        : { ok: false, code: 'unavailable', error: 'reasoning levels plugin is disabled' }
    },
  })
}
