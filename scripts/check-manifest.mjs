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
if (dsh.client !== undefined && !Object.prototype.hasOwnProperty.call(exportsMap, './client')) {
  fail('package.json declares dsh.client but exports has no ./client')
}

// Every plugin subpath export must be mounted by a bundle-patch row and every
// row must resolve to an exported subpath, so the manifest cannot silently
// drop or mismatch a plugin.
const patchText = readFileSync(at(dsh.bundle.patch), 'utf8')
const rows = []
let current = null
for (const rawLine of patchText.split(/\r?\n/)) {
  const line = rawLine.replace(/\s+#.*$/, '')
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
for (const row of rows) {
  if (!row.id) fail(dsh.bundle.patch + ' has a row without id')
  if (seenIds.has(row.id)) fail(dsh.bundle.patch + ' has duplicate row id ' + row.id)
  seenIds.add(row.id)
  if (typeof row.name !== 'string' || row.name.length === 0) fail('row ' + row.id + ' has no name')
  if (row.name !== pkg.name && !row.name.startsWith(pkg.name + '/')) {
    fail('row ' + row.id + ' name ' + row.name + ' does not belong to ' + pkg.name)
  }
  const subpath = row.name === pkg.name ? '.' : './' + row.name.slice(pkg.name.length + 1)
  if (!Object.prototype.hasOwnProperty.call(exportsMap, subpath)) {
    fail('row ' + row.id + ' references ' + row.name + ' but exports has no ' + subpath)
  }
}
for (const key of Object.keys(exportsMap)) {
  if (key === '.') {
    if (!rows.some((row) => row.name === pkg.name)) fail('exports["."] is not mounted by any row in ' + dsh.bundle.patch)
    continue
  }
  if (!key.startsWith('./') || key === './package.json' || key === './client'
    || key.startsWith('./locale/') || key === './icon') continue
  const expectedName = pkg.name + '/' + key.slice(2)
  if (!rows.some((row) => row.name === expectedName)) {
    fail('exports[' + key + '] is not mounted by any row in ' + dsh.bundle.patch)
  }
}

for (const locale of ['en', 'zh']) {
  const file = 'locale/' + locale + '.json'
  mustExist(file, 'manifest locale')
  const document = JSON.parse(readFileSync(at(file), 'utf8'))
  if (typeof document.meta?.title !== 'string' || document.meta.title.length === 0) fail(file + ' has no meta.title')
  if (typeof document.meta?.description !== 'string' || document.meta.description.length === 0) {
    fail(file + ' has no meta.description')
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
  ...expand('ui/*.js'),
]
for (const file of [...runtimeFiles, ...expand('scripts/*.mjs'), ...expand('test/*.mjs')]) {
  execFileSync(process.execPath, ['--check', at(file)], { stdio: 'pipe' })
}

console.log(pkg.name + ' manifest check passed')
