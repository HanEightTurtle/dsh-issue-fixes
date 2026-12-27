import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import {
  DELEGATE,
  DEFAULT_TIMEOUT_MS,
  apply,
  buildGlobCommand,
  inject,
  name,
  normalizeConfig,
  runGlob,
} from '../glob-resilient.js'

function reader(text, lossy = false) {
  return { readFrom: () => ({ text, nextOffset: text.length, lossy }) }
}

function makeHandle({ stdout = '', stderr = '', exitCode = 0, signal = null, pending = false, abortSignal } = {}) {
  let rejectPending
  const done = pending
    ? new Promise((_, reject) => {
      rejectPending = () => reject(new Error('aborted'))
      abortSignal?.addEventListener('abort', rejectPending, { once: true })
    })
    : Promise.resolve({ exitCode, signal })
  return {
    collected: { stdout: reader(stdout), stderr: reader(stderr) },
    done,
    terminate() { rejectPending?.() },
  }
}

const definition = { name: 'glob', host: 'bound', guidance: { order: 'TOOL_GLOB' }, timeoutMs: DEFAULT_TIMEOUT_MS }
const caps = { rawOutputMaxBytes: 4096, stderrMaxBytes: 128, graceMs: 30 }
const filter = Symbol('scope')

function makeCtx({ spawn, resolveExecutable = async () => '/usr/bin/rg', cwd = '/work' } = {}) {
  const listeners = new Map()
  const warnings = []
  const ctx = {
    constructor: { filter },
    tools: { get: () => definition, ownLayer: () => ({ tools: ctx.tools }) },
    logger: { warn: message => warnings.push(message) },
    workingDirectory: { ensure: async () => cwd },
    subprocess: { resolveExecutable, spawn },
    on(event, handler, options) {
      listeners.set(event, { handler: handler.bind({ [filter]: () => true }), options })
      return () => listeners.delete(event)
    },
    listener(event) { return listeners.get(event) },
    warnings,
  }
  ctx.registry = new Map([['search', { name: 'tool-fs-search', fibers: [{ ctx, state: 2, effectiveConfig: caps }] }]])
  return ctx
}

function exec(args, extra = {}) {
  return { name: 'glob', definition, arguments: args, signal: new AbortController().signal, ...extra }
}

function config(overrides = {}) {
  return normalizeConfig(overrides, () => {})
}

test('subpath entry exposes the plugin shape and config defaults', () => {
  assert.equal(name, 'issue-fixes-glob-resilient')
  assert.deepEqual(inject, ['tools', 'subprocess', 'workingDirectory'])
  assert.equal(DEFAULT_TIMEOUT_MS, 30000)
  assert.deepEqual(normalizeConfig(undefined, () => {}), { timeoutMs: undefined, excludes: [] })
})

test('config rejects bad timeout and excludes with one warning per kind', () => {
  const warnings = []
  const warn = (stage, error) => warnings.push([stage, error.constructor.name])
  const normalized = normalizeConfig({ timeoutMs: 0, excludes: ['**/temp/**', '!keep/**', ' ', 3] }, warn)
  assert.deepEqual(normalized, {
    timeoutMs: undefined,
    excludes: ['!**/temp/**', '!keep/**'],
  })
  assert.deepEqual(warnings, [
    ['config timeoutMs', 'RangeError'],
    ['config excludes', 'TypeError'],
  ])
  assert.deepEqual(normalizeConfig({ timeoutMs: 12000, excludes: ['**/node_modules/**'] }, () => {}), {
    timeoutMs: 12000,
    excludes: ['!**/node_modules/**'],
  })
})

test('buildGlobCommand reproduces built-in glob flags and appends configured exclusions', () => {
  assert.deepEqual(buildGlobCommand({ pattern: 'src/**/*.ts', path: 'pkg' }, ['!**/temp/**']), [
    '--files',
    '--glob=src/**/*.ts',
    '--sort=modified',
    '--no-ignore',
    '--hidden',
    '--glob=!**/temp/**',
    '--glob=!**/.git', '--glob=!**/.git/**',
    '--glob=!**/.svn', '--glob=!**/.svn/**',
    '--glob=!**/.hg', '--glob=!**/.hg/**',
    '--glob=!**/.bzr', '--glob=!**/.bzr/**',
    '--glob=!**/.jj', '--glob=!**/.jj/**',
    '--glob=!**/.sl', '--glob=!**/.sl/**',
    '--', 'pkg',
  ])
  const pruned = buildGlobCommand({ pattern: 'src/lib/*.ts' })
  assert.deepEqual(pruned.slice(0, 4), ['--files', '--glob=!**', '--glob={src,lib}/', '--glob=src/lib/*.ts'])
})

test('apply registers a prepended tools/execute wrapper and delegates other calls', async () => {
  const ctx = makeCtx({ resolveExecutable: () => assert.fail('unexpected resolution') })
  const dispose = apply(ctx)
  const event = ctx.listener('tools/execute')
  assert.deepEqual(event.options, { prepend: true })
  const delegate = extra => event.handler(exec({ pattern: '*.ts' }, extra), async () => 'native')
  for (const extra of [{ name: 'read' }, { host: { id: 'remote' } }, { definition: undefined }, { definition: { ...definition } }]) {
    assert.equal(await delegate(extra), 'native')
  }
  ctx.registry.get('search').fibers.push({ ctx, state: 2, effectiveConfig: caps })
  assert.equal(await delegate(), 'native')
  ctx.registry.clear()
  assert.equal(await delegate(), 'native')
  assert.deepEqual(ctx.warnings, [])
  await dispose()
  assert.equal(ctx.listener('tools/execute'), undefined)
})

test('applicable glob uses system rg, configured excludes, and returns relative paths', async () => {
  let received
  const ctx = makeCtx({
    spawn(spec) {
      received = spec
      return makeHandle({ stdout: '/work/src/a.ts\nsrc/b.ts\n', exitCode: 0 })
    },
  })
  const dispose = apply(ctx, { timeoutMs: 45000, excludes: ['temp/**'] })
  const spec = ctx.listener('tools/execute')
  const result = await spec.handler(exec({ pattern: '**/*.ts' }, { agent: {} }), async () => assert.fail('must not delegate'))
  assert.deepEqual(result, {
    isError: false,
    value: { root: '.', paths: ['src/a.ts', 'src/b.ts'] },
    content: [],
  })
  assert.equal(received.argv[0], '/usr/bin/rg')
  assert.equal(received.argv[1], '--no-config')
  assert.ok(received.argv.includes('--glob=!temp/**'))
  assert.equal(received.stdio.stdout.maxBytes, caps.rawOutputMaxBytes)
  assert.equal(received.stdio.stderr.maxBytes, caps.stderrMaxBytes)
  assert.equal(received.graceMs, caps.graceMs)
  assert.equal(received.signal.aborted, false)
  await dispose()
})

test('missing system rg delegates to the built-in tool unchanged', async () => {
  const ctx = makeCtx({ resolveExecutable: async () => { throw new Error('ENOENT') } })
  apply(ctx)
  const handler = ctx.listener('tools/execute').handler
  const outcome = await handler(exec({ pattern: '*.ts' }), async () => 'built-in')
  assert.equal(outcome, 'built-in')
  assert.equal(ctx.warnings.filter(message => /ripgrep resolution/.test(message)).length, 1)
})

test('permission-denied exit 2 without matches becomes an empty partial result', async () => {
  const ctx = makeCtx({
    spawn: () => makeHandle({
      stdout: '', exitCode: 2,
      stderr: 'rg: ./private: IO error for operation on ./private: Permission denied (os error 13)',
    }),
  })
  apply(ctx)
  const outcome = await ctx.listener('tools/execute').handler(exec({ pattern: '**/*.md', path: '.' }), async () => assert.fail('delegate'))
  assert.equal(outcome.isError, false)
  assert.deepEqual(outcome.value, {
    root: '.',
    paths: [],
    incomplete: 'rg: ./private: IO error for operation on ./private: Permission denied (os error 13)',
  })
})

test('exit 2 with matches keeps them and reports diagnostics as incomplete', async () => {
  const ctx = makeCtx({
    spawn: () => makeHandle({ stdout: 'a.md\n', exitCode: 2, stderr: 'rg: ./hidden: Permission denied' }),
  })
  apply(ctx)
  const outcome = await ctx.listener('tools/execute').handler(exec({ pattern: '**/*.md' }), async () => assert.fail('delegate'))
  assert.deepEqual(outcome.value, { root: '.', paths: ['a.md'], incomplete: 'rg: ./hidden: Permission denied' })
  ctx.subprocess.spawn = () => makeHandle({ stdout: 'a.md\n', exitCode: 2 })
  assert.equal((await ctx.listener('tools/execute').handler(exec({ pattern: '*' }))).value.incomplete, '')
})

test('only permission errors strictly below the search root can turn a failed search into empty success', async () => {
  const ctx = makeCtx()
  apply(ctx)
  for (const stderr of ['rg: pkg: Permission denied (os error 13)', 'pkg: Not a directory (os error 20)',
    'pkg2/child: Permission denied', 'pkg/lost: No such file or directory (os error 2)',
    'pkg/private: Permission denied\nrg: invalid option', 'unknown failure', '']) {
    ctx.subprocess.spawn = () => makeHandle({ exitCode: 2, stderr })
    const outcome = await ctx.listener('tools/execute').handler(exec({ pattern: '*', path: 'pkg' }))
    assert.equal(outcome.error.info.code, 'SEARCH_FAILED', stderr)
  }
})

test('only independent empty-stdin probes can discard a broken exclusion, even with truncated diagnostics', async () => {
  const calls = []
  const ctx = makeCtx({ spawn({ argv, stdio }) {
    assert.equal(stdio.stdin, 'ignore')
    if (argv.at(-1) === '-') return makeHandle({ exitCode: argv.includes('--glob=![') ? 2 : 1, stderr: "error parsing glob '![': invalid" })
    calls.push(argv)
    if (argv.includes('--glob=![')) {
      const handle = makeHandle({ exitCode: 2 })
      handle.collected.stderr = reader('character class', true)
      return handle
    }
    if (argv.includes("--glob=!temp/**': [")) return makeHandle({ exitCode: 2, stderr: "error parsing glob '!temp/**': [': invalid" })
    return makeHandle()
  } })
  apply(ctx, { excludes: ['[', 'temp/**'] })
  const run = pattern => ctx.listener('tools/execute').handler(exec({ pattern }))
  assert.equal((await run('*.ts')).isError, false)
  assert.equal((await run("!temp/**': [")).error.info.code, 'SEARCH_INVALID_PATTERN')
  assert.equal((await run('*')).isError, false)
  assert.equal(calls.length, 4)
  assert.ok(calls.every(args => args.includes('--glob=!temp/**')))
  assert.equal(ctx.warnings.length, 1)
  assert.ok(!ctx.warnings[0].includes('!['))
})

test('missing path returns FsError FS_NOT_FOUND', async () => {
  const ctx = makeCtx({
    spawn: () => makeHandle({ stdout: '', exitCode: 2, stderr: 'rg: missingdir: IO error for operation on missingdir: No such file or directory (os error 2)' }),
  })
  apply(ctx)
  const outcome = await ctx.listener('tools/execute').handler(exec({ pattern: '*.ts', path: 'missingdir' }), async () => assert.fail('delegate'))
  assert.equal(outcome.isError, true)
  assert.deepEqual(outcome.error, {
    message: 'glob path not found: missingdir',
    info: { name: 'FsError', code: 'FS_NOT_FOUND' },
  })
  assert.deepEqual(outcome.content, [{ type: 'text', text: 'Error: glob path not found: missingdir' }])
  for (const path of ['root: missing', 'error parsing glob XYZ', ' leading space']) {
    ctx.subprocess.spawn = () => makeHandle({ exitCode: 2, stderr: `${path}: No such file or directory (os error 2)\n` })
    assert.equal((await ctx.listener('tools/execute').handler(exec({ pattern: '*', path }))).error.info.code, 'FS_NOT_FOUND')
  }
})

test('invalid pattern, unusual exits, and blank arguments return coded failures', async () => {
  const ctx = makeCtx({
    spawn: () => makeHandle({ stdout: '', exitCode: 2, stderr: 'regex parse error on pattern' }),
  })
  apply(ctx)
  const handler = ctx.listener('tools/execute').handler
  const delegate = async () => assert.fail('delegate')
  const blank = await handler(exec({ pattern: '  ' }), delegate)
  assert.equal(blank.error.info.code, 'INVALID_ARGS')
  const invalid = await handler(exec({ pattern: '[' }), delegate)
  assert.equal(invalid.error.info.code, 'SEARCH_INVALID_PATTERN')
  ctx.subprocess.spawn = () => makeHandle({ stdout: '', exitCode: 7, stderr: 'boom' })
  const failed = await handler(exec({ pattern: '*.ts' }), delegate)
  assert.equal(failed.error.info.code, 'SEARCH_FAILED')
  assert.match(failed.error.message, /exit 7/)
})

test('configured timeout aborts the search and returns TOOL_TIMEOUT', async () => {
  let spec
  const ctx = makeCtx({
    spawn(input) {
      spec = input
      return makeHandle({ pending: true, abortSignal: input.signal })
    },
  })
  apply(ctx, { timeoutMs: 10 })
  const outcome = await ctx.listener('tools/execute').handler(exec({ pattern: '**/*', path: '/workspace' }), async () => assert.fail('delegate'))
  assert.equal(outcome.isError, true)
  assert.deepEqual(outcome.error, {
    message: 'tool call timed out after 10ms',
    info: { name: 'ToolTimeoutError', code: 'TOOL_TIMEOUT' },
  })
  assert.equal(spec.signal.aborted, true)
})

test('definition timeoutMs applies when config timeout is omitted', async () => {
  let spec
  const ctx = makeCtx({
    spawn(input) {
      spec = input
      return makeHandle({ pending: true, abortSignal: input.signal })
    },
  })
  const tool = { ...definition, timeoutMs: 12 }
  ctx.tools.get = () => tool
  apply(ctx)
  const outcome = await ctx.listener('tools/execute').handler(
    exec({ pattern: '*.ts' }, { agent: {}, definition: tool }),
    async () => assert.fail('delegate'),
  )
  assert.equal(outcome.error.info.code, 'TOOL_TIMEOUT')
  assert.match(outcome.error.message, /after 12ms/)
  assert.equal(spec.signal.aborted, true)
})

test('caller cancellation returns SEARCH_ABORTED before spawning', async () => {
  const controller = new AbortController()
  controller.abort()
  const ctx = makeCtx({ spawn: () => assert.fail('must not spawn') })
  apply(ctx)
  const outcome = await ctx.listener('tools/execute').handler(
    exec({ pattern: '*.ts' }, { signal: controller.signal }),
    async () => assert.fail('delegate'),
  )
  assert.equal(outcome.error.info.code, 'SEARCH_ABORTED')
})

test('runGlob never assumes default budgets when host limits are unavailable', async () => {
  const ctx = makeCtx({})
  const result = await runGlob(ctx, exec({ pattern: '*.ts' }), config(), () => assert.fail('unexpected resolution'))
  assert.equal(result, DELEGATE)
})

test('the same timeout covers rg lookup and directory recovery; caller cancellation wins even with slow teardown', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const stage of ['lookup', 'directory', 'cancel', 'drain']) {
    const caller = new AbortController()
    const slow = signal => {
      if (stage === 'cancel' || stage === 'drain') caller.abort()
      t.mock.timers.tick(10)
      signal.throwIfAborted()
      assert.fail('preparation must use the deadline signal')
    }
    const ctx = makeCtx({ spawn: ({ signal }) => {
      assert.equal(stage, 'drain')
      return { done: Promise.resolve().then(() => slow(signal)) }
    } })
    if (stage === 'lookup') ctx.subprocess.resolveExecutable = (_, env, signal) => slow(signal)
    if (stage === 'directory' || stage === 'cancel') ctx.workingDirectory.ensure = (_, signal) => slow(signal)
    apply(ctx, { timeoutMs: 10 })
    const result = await ctx.listener('tools/execute').handler(exec({ pattern: '*' }, { agent: {}, signal: caller.signal }))
    assert.equal(result.error.info.code, caller.signal.aborted ? 'SEARCH_ABORTED' : 'TOOL_TIMEOUT')
  }
})

test('installed Cordis and DSH isolate preset budgets and reject undeclared glob before any search', {
  skip: !process.env.DSH_INSTALL_DIR && 'DSH_INSTALL_DIR is not set',
}, async () => {
  const resolve = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json')).resolve
  const { Context } = await import(resolve('@deepseek-ai/cordis'))
  const { createScope } = await import(resolve('@deepseek-ai/dsh-scope'))
  const { default: Tools } = await import(resolve('@deepseek-ai/dsh-tools'))
  const native = await import(resolve('@deepseek-ai/dsh-tool-registry-native'))
  const { PtcToolRegistry } = await import(resolve('@deepseek-ai/dsh-tool-registry-ptc'))
  const search = await import(resolve('@deepseek-ai/dsh-tool-fs-search'))
  const ctx = new Context()
  const requests = []
  let stdout = 'a.ts\n'
  ctx.provide('systemPrompt', { tools() {}, section() { return () => {} }, getSectionOrder: () => 1 })
  ctx.provide('workingDirectory', { ensure: async () => '/work' })
  ctx.provide('subprocess', { resolveExecutable: async () => '/mock/rg', spawn(spec) {
    requests.push(spec)
    return makeHandle({ stdout })
  } })
  try {
    await ctx.plugin(Tools)
    await ctx.plugin(native)
    await ctx.plugin(await import('../glob-resilient.js'))
    const agent = { id: 'synthetic' }
    const run = async () => {
      const calls = [{ type: 'tool-call', id: 'test', name: 'glob', arguments: '{"pattern":"*"}' }]
      const batch = await ctx.tools.execute({ calls, signal: new AbortController().signal, agent })
      return batch.results[0].result
    }
    assert.equal((await run()).error.info.code, 'UNKNOWN_TOOL')
    const preset = {}
    const scope = createScope(ctx, preset).ctx
    const child = createScope(ctx, agent, { parent: preset }).ctx
    await scope.plugin(search, { sampleOverCapGlobResults: false, rawOutputMaxBytes: 4, stderrMaxBytes: 100, graceMs: 20 })
    const deny = await child.plugin({ inject: ['tools'], apply(c) { c.tools.restrict({ deny: ['glob'] }) } })
    assert.equal((await run()).error.info.code, 'UNKNOWN_TOOL')
    await deny.dispose()
    const custom = { ...ctx.tools.get('glob', agent), execute: async () => ({ root: '.', paths: ['custom'] }) }
    const shadow = await child.plugin({ inject: ['tools'], apply(c) { c.tools.register(custom) } })
    assert.deepEqual((await run()).value.paths, ['custom'])
    await shadow.dispose()
    assert.equal(requests.length, 0)
    assert.equal((await run()).error.info.code, 'SEARCH_RAW_OUTPUT_OVERFLOW')
    const ptcAgent = { id: 'program' }
    const other = createScope(ctx, ptcAgent).ctx
    await other.plugin(search, { sampleOverCapGlobResults: false, rawOutputMaxBytes: 5, stderrMaxBytes: 101, graceMs: 21 })
    let pipeline
    await other.plugin({ inject: ['tools', 'systemPrompt', 'workingDirectory'], apply(c) {
      const ptc = new PtcToolRegistry(c, { name: 'run_code', host: 'bound', runtime: { language: 'typescript', programFormat: 'typescript' } })
      ptc.mountRoot()
      pipeline = ptc.pipeline
    } })
    const prepared = await pipeline.prepare(exec({ pattern: '*' }, { agent: ptcAgent, callId: 'subcall', parent: { token: Symbol() } }))
    const result = await pipeline.complete(prepared.exec, await pipeline.dispatch(prepared.exec))
    assert.deepEqual(result.value.paths, ['a.ts'])
    stdout = 'abc'
    assert.deepEqual((await run()).value.paths, ['abc'])
    assert.deepEqual(requests.map(({ argv, stdio, graceMs }) => [argv[0], stdio.stdout.maxBytes, stdio.stderr.maxBytes, graceMs]),
      [['/mock/rg', 4, 100, 20], ['/mock/rg', 5, 101, 21], ['/mock/rg', 4, 100, 20]])
  } finally { await ctx.fiber.dispose() }
})
