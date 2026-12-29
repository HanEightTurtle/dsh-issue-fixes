import { mountWeb } from './lib/web-entry.js'

export const name = 'issue-fixes-recent-view-cache'
export const inject = ['loader']
export const apply = ctx => mountWeb(ctx.loader, 'recent-view-cache')
