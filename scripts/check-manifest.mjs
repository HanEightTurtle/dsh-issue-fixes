// Dependency-free repository check: manifest, subpath exports, bundle patch
// rows, locale metadata, icon, docs coverage, and syntax. Run by
// `npm run check`; it never imports the plugin or loads it into a DSH process.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const at = (name) => join(root, name)
const fail = (message) => { throw new Error(message) }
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
const insidePackage = (value) => typeof value === 'string' && value.length > 0
  && !value.startsWith('/') && !value.split(/[\\/]/).includes('..')

const pkg = JSON.parse(readFileSync(at('package.json'), 'utf8'))
if (typeof pkg.name !== 'string' || !/^dsh-[a-z0-9-]+$/.test(pkg.name)) {
  fail('package.json name must be a dsh-* package')
}
if (pkg.private !== true) fail('package.json must stay private: this repository is distributed only through git push')
if (typeof pkg.version !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(pkg.version)) fail('package.json version is not semver')
if (pkg.type !== 'module') fail('package.json type must be module')
if (typeof pkg.description !== 'string' || pkg.description.trim() === '') fail('package.json description is missing')
if (pkg.license !== 'MIT') fail('package.json license must be MIT')
if (typeof pkg.engines?.node !== 'string' || pkg.engines.node.trim() === '') fail('package.json engines.node is missing')
if (typeof pkg.engines?.dsh !== 'string' || pkg.engines.dsh.trim() === '') fail('package.json engines.dsh is missing')
if (Object.keys(pkg.dependencies || {}).length > 0) fail('package.json dependencies must stay empty')
if (typeof pkg.scripts?.check !== 'string' || typeof pkg.scripts?.test !== 'string') {
  fail('package.json scripts.check and scripts.test are required')
}

const exportsMap = pkg.exports || {}
if (typeof exportsMap !== 'object' || Array.isArray(exportsMap) || Object.keys(exportsMap).length === 0) {
  fail('package.json exports must declare at least one subpath')
}
if (exportsMap['./package.json'] !== './package.json') fail('package.json must export ./package.json as ./package.json')
for (const subpath of ['./escalation-args', './stream-retry']) {
  if (!Object.prototype.hasOwnProperty.call(exportsMap, subpath)) {
    fail('package.json exports must declare the subpath ' + subpath)
  }
}
for (const [key, target] of Object.entries(exportsMap)) {
  if (!insidePackage(target)) fail('exports[' + key + '] must stay inside the package')
  mustExist(target, 'exports[' + key + ']')
}
for (const entry of [
  'cordis.patch.yml',
  'README.md',
  'docs/README.md',
  'locale/en.json',
  'locale/zh.json',
  'icon.svg',
  'LICENSE',
]) {
  mustExist(entry, 'runtime/docs file')
}
const docFiles = [
  'README.md',
  'docs/README.md',
  'docs/project.md',
  'docs/architecture.md',
  'docs/modules/escalation-args.md',
  'docs/modules/stream-retry.md',
  'docs/modules/limitations.md',
  'docs/code/implementation.md',
]
for (const doc of docFiles) {
  mustExist(doc, 'docs file')
}

const dsh = pkg.dsh || {}
if (!dsh.bundle || typeof dsh.bundle.patch !== 'string') fail('dsh.bundle.patch is missing')
if (!insidePackage(dsh.bundle.patch)) fail('dsh.bundle.patch must stay inside the package')
mustExist(dsh.bundle.patch, 'dsh.bundle.patch')

// Parse the small bundle-patch shape used by this repository: an `insert`
// list of rows with `id`, `name`, and optionally `config`. Every row must
// resolve to a plugin subpath export and every plugin subpath export must be
// mounted by a row, so a manifest edit cannot silently drop a plugin.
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
  if (!key.startsWith('./') || key === './package.json' || key.startsWith('./locale/') || key === './icon') continue
  const expectedName = pkg.name + '/' + key.slice(2)
  if (!rows.some((row) => row.name === expectedName)) {
    fail('exports[' + key + '] is not mounted by any row in ' + dsh.bundle.patch)
  }
}

let referenceLocaleKeys = null
for (const locale of ['en', 'zh']) {
  const file = 'locale/' + locale + '.json'
  mustExist(file, 'manifest locale')
  const document = JSON.parse(readFileSync(at(file), 'utf8'))
  if (!document.meta || typeof document.meta.title !== 'string' || document.meta.title.length === 0) fail(file + ' has no meta.title')
  if (typeof document.meta.description !== 'string' || document.meta.description.length === 0) fail(file + ' has no meta.description')
  if (document.meta.detail !== undefined) {
    if (typeof document.meta.detail !== 'string' || !document.meta.detail.trim().endsWith('.md')) fail(file + ' meta.detail must name a markdown file')
    if (!insidePackage(document.meta.detail)) fail(file + ' meta.detail must stay inside the package')
    mustExist(document.meta.detail, file + ' meta.detail')
  }
  const flatten = (value, prefix = '') => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return [prefix]
    return Object.keys(value).sort().flatMap((key) => flatten(value[key], prefix ? prefix + '.' + key : key))
  }
  const keys = flatten(document.meta)
  if (referenceLocaleKeys === null) referenceLocaleKeys = keys
  else if (JSON.stringify(keys) !== JSON.stringify(referenceLocaleKeys)) fail('locale meta keys differ between en.json and zh.json')
}

const icon = pkg.icon || exportsMap['./icon']
if (typeof icon !== 'string') fail('package.json has no icon')
if (!insidePackage(icon)) fail('package.json icon must stay inside the package')
mustExist(icon, 'icon')
const iconText = readFileSync(at(icon), 'utf8').trim()
if (icon.endsWith('.svg')) {
  if (!iconText.startsWith('<svg') && !iconText.startsWith('<?xml')) fail(icon + ' is not SVG')
  if (statSync(at(icon)).size > 256 * 1024) fail(icon + ' exceeds 256 KiB')
}

const runtimeFiles = [
  ...readdirSync(root).filter((name) => name.endsWith('.js') && !name.startsWith('.')),
  ...expand('lib/*.js'),
]
for (const file of [...runtimeFiles, ...expand('scripts/*.mjs'), ...expand('test/*.mjs')]) {
  execFileSync(process.execPath, ['--check', at(file)], { stdio: 'pipe' })
}
for (const file of runtimeFiles) {
  const text = readFileSync(at(file), 'utf8')
  if (text.includes('@deepseek-ai/')) fail(file + ' imports a host package directly; use ctx services only')
  if (/\bfrom\s+['"]zod['"]/.test(text)) fail(file + ' imports zod directly; use ctx services only')
}
if (statSync(at('README.md')).size < 200) fail('README.md is unexpectedly short')
if (statSync(at('docs/README.md')).size < 200) fail('docs/README.md is unexpectedly short')

console.log(pkg.name + ' manifest check passed')
