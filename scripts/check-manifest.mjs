// Repository check: manifest export targets, bundle patch rows, locale/icon
// resources, and JS/MJS syntax. Run by `npm run check`; it never loads DSH.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const at = (name) => join(root, name)
const fail = (message) => { throw new Error(message) }
const insidePackage = (value) => typeof value === 'string' && value.length > 0
  && !value.startsWith('/') && !value.split(/[\\/]/).includes('..')
const expand = (pattern) => {
  if (!pattern.includes('*')) return existsSync(at(pattern)) ? [pattern] : []
  const dir = dirname(pattern)
  const base = pattern.slice(pattern.lastIndexOf('/') + 1)
  if (!existsSync(at(dir))) return []
  const matcher = new RegExp('^' + base.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$')
  return readdirSync(at(dir)).filter((name) => matcher.test(name)).map((name) => (dir === '.' ? name : dir + '/' + name))
}
const mustExist = (pattern, label) => {
  if (expand(pattern).length === 0) fail(label + ' has no match for ' + pattern)
}

const pkg = JSON.parse(readFileSync(at('package.json'), 'utf8'))
const exportsMap = pkg.exports || {}
if (typeof exportsMap !== 'object' || Array.isArray(exportsMap) || Object.keys(exportsMap).length === 0) {
  fail('package.json exports must declare at least one subpath')
}
for (const [key, target] of Object.entries(exportsMap)) {
  if (!insidePackage(target)) fail('exports[' + key + '] must stay inside the package')
  mustExist(target, 'exports[' + key + ']')
}

const dsh = pkg.dsh || {}
if (!dsh.bundle || typeof dsh.bundle.patch !== 'string') fail('dsh.bundle.patch is missing')
if (!insidePackage(dsh.bundle.patch)) fail('dsh.bundle.patch must stay inside the package')
mustExist(dsh.bundle.patch, 'dsh.bundle.patch')
if (dsh.client !== undefined) fail('the reasoning root must not activate a Web component')

if (!exportsMap['.'] || exportsMap['.'] !== exportsMap['./reasoning-levels']) {
  fail('the legacy root and reasoning-levels must export the same plugin')
}

// The Components list uses insertions, not group containers or later overrides.
const patchText = readFileSync(at(dsh.bundle.patch), 'utf8')
const rows = []
let current = null
let inserting = false
for (const rawLine of patchText.split(/\r?\n/)) {
  const line = rawLine.replace(/\s+#.*$/, '')
  if (line.startsWith('- ')) inserting = line.startsWith('- insert:')
  if (!inserting) continue
  const idMatch = /^\s*-\s+id:\s*(.+?)\s*$/.exec(line)
  if (idMatch) {
    current = { id: idMatch[1].replace(/^['"]|['"]$/g, ''), name: null }
    rows.push(current)
    continue
  }
  const nameMatch = /^\s+name:\s*(.+?)\s*$/.exec(line)
  if (nameMatch && current && current.name === null) {
    current.name = nameMatch[1].replace(/^['"]|['"]$/g, '')
  }
}
if (rows.length === 0) fail(dsh.bundle.patch + ' inserts no plugin rows')
const seenIds = new Set()
const mounted = new Set()
for (const row of rows) {
  if (!row.id) fail(dsh.bundle.patch + ' has a row without id')
  if (seenIds.has(row.id)) fail(dsh.bundle.patch + ' has duplicate row id ' + row.id)
  seenIds.add(row.id)
  if (typeof row.name !== 'string' || row.name.length === 0) fail('row ' + row.id + ' has no name')
  if (row.name === 'cordis:group') continue
  if (!row.name.startsWith(pkg.name + '/')) fail('expected a component subpath for ' + row.id)
  const subpath = './' + row.name.slice(pkg.name.length + 1)
  if (!Object.prototype.hasOwnProperty.call(exportsMap, subpath)) {
    fail('row ' + row.id + ' references ' + row.name + ' but exports has no ' + subpath)
  }
  mounted.add(subpath)
}
for (const key of Object.keys(exportsMap)) {
  if (!key.startsWith('./') || key === './package.json' || key === './client'
    || key.endsWith('/locale/*.json') || key === './icon') continue
  if (!mounted.has(key)) {
    fail('exports[' + key + '] is not mounted by any row in ' + dsh.bundle.patch)
  }
}

const uiFiles = []
for (const part of ['recent-view-cache', 'settings']) {
  const dir = 'ui/' + part
  const component = JSON.parse(readFileSync(at(dir + '/package.json'), 'utf8'))
  if (!rows.some(row => row.id === 'issue-fixes-' + part && row.name === pkg.name + '/' + part)) {
    fail('missing Web component subpath: ' + part)
  }
  if (component.name !== pkg.name + '-' + part || component.version !== pkg.version || component.engines?.dsh !== pkg.engines.dsh
    || component.dsh?.client?.platform !== 'web' || component.exports?.['.'] !== './index.js'
    || component.exports?.['./client'] !== './client.js') fail('invalid client component: ' + dir)
  uiFiles.push(dir + '/index.js', dir + '/client.js')
}

for (const locale of ['en', 'zh']) {
  for (const prefix of ['', '/reasoning-levels']) {
    const file = new URL(import.meta.resolve(pkg.name + prefix + '/locale/' + locale + '.json'))
    const document = JSON.parse(readFileSync(file, 'utf8'))
    for (const field of ['title', 'description']) {
      const text = document.meta?.[field]
      if (typeof text !== 'string' || !text.trim()) fail(file + ' has no meta.' + field)
    }
  }
}

const icon = pkg.icon || exportsMap['./icon']
if (typeof icon !== 'string') fail('package.json has no icon')
if (!insidePackage(icon)) fail('package.json icon must stay inside the package')
mustExist(icon, 'icon')
const iconText = readFileSync(at(icon), 'utf8').trim()
if (iconText.length === 0) fail(icon + ' is empty')
if (icon.endsWith('.svg') && !iconText.startsWith('<svg') && !iconText.startsWith('<?xml')) fail(icon + ' is not SVG')
if (statSync(at(icon)).size > 256 * 1024) fail(icon + ' exceeds 256 KiB')

const runtimeFiles = [
  ...readdirSync(root).filter((name) => name.endsWith('.js') && !name.startsWith('.')),
  ...expand('lib/*.js'),
  ...uiFiles,
]
for (const file of [...runtimeFiles, ...expand('scripts/*.mjs'), ...expand('test/*.mjs')]) {
  execFileSync(process.execPath, ['--check', at(file)], { stdio: 'pipe' })
}

console.log(pkg.name + ' manifest check passed')
