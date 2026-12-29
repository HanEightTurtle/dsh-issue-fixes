import { apply as installSettings } from './lib/settings.js'
import { mountWeb } from './lib/web-entry.js'

export { name } from './lib/settings.js'
export const inject = ['loader']
export const apply = ctx => {
  ctx.effect(() => installSettings(ctx))
  return mountWeb(ctx.loader, 'settings')
}
