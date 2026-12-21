import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as entry from '../escalation-args.js'
import {
  DEFAULT_TOOLS,
  apply,
  buildJustification,
  createStreamWrapper,
  resolveEffectiveMode,
  resolveTools,
  rewriteArguments,
  rewriteChunk,
  rewriteToolCallBlock,
} from '../lib/escalation-args.js'

function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child)
    Object.freeze(value)
  }
  return value
}

function makeCtx({
  mode = 'danger-full-access',
  session = { id: 'session-1', header: { cwd: '/tmp/workspace' } },
  agentPresent = true,
  policyPresent = true,
  resolveError = null,
  agentsError = null,
} = {}) {
  const calls = { agentsGet: [], resolve: [] }
  const services = new Map()
  services.set('agents', {
    get(id) {
      calls.agentsGet.push(id)
      if (agentsError) throw agentsError
      if (!agentPresent) return undefined
      return { session }
    },
  })
  if (policyPresent) {
    services.set('sandboxPolicy', {
      resolve(request) {
        calls.resolve.push(request)
        if (resolveError) throw resolveError
        return { mode }
      },
    })
  }
  const listeners = new Map()
  const ctx = {
    calls,
    get(name) {
      return services.get(name)
    },
    on(event, handler, options) {
      listeners.set(event, { handler, options })
      return () => listeners.delete(event)
    },
    listener(event) {
      return listeners.get(event)
    },
  }
  return ctx
}

function baseOptions() {
  return {
    provider: 'cpa',
    model: 'gpt-6.2-sol',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    tools: [{ name: 'bash', description: 'bash', parameters: {} }],
  }
}

function optionsWith(sessionId = 'session-1') {
  const options = baseOptions()
  if (sessionId !== undefined) options.sessionId = sessionId
  return deepFreeze(options)
}

function optionsWithoutSession() {
  return deepFreeze(baseOptions())
}

function blockChunk(name, args, { index = 0, id = 'call-1', blockExtra = {}, chunkExtra = {} } = {}) {
  const argumentsText = typeof args === 'string' ? args : JSON.stringify(args)
  return {
    type: 'block-end',
    index,
    block: { type: 'tool-call', id, name, arguments: argumentsText, ...blockExtra },
    ...chunkExtra,
  }
}

async function collect(iterable) {
  const chunks = []
  for await (const chunk of iterable) chunks.push(chunk)
  return chunks
}

function parseOutputArgs(chunk) {
  return JSON.parse(chunk.block.arguments)
}

function installListener(ctx, config) {
  apply(ctx, config)
  const event = ctx.listener('llm/stream')
  assert.ok(event, 'llm/stream listener must be registered')
  return event
}

async function runChunks(ctx, chunks, { options = optionsWith(), config } = {}) {
  const event = installListener(ctx, config)
  const output = await collect(event.handler(options, () => (async function* () {
    for (const chunk of chunks) yield chunk
  })()))
  return { output, event }
}

test('subpath entry forwards the plugin shape', () => {
  assert.equal(entry.name, 'issue-fixes-escalation-args')
  assert.deepEqual(entry.inject, ['llm'])
  assert.equal(typeof entry.apply, 'function')
  assert.equal(entry.apply, apply)
  assert.equal(entry.DEFAULT_TOOLS, DEFAULT_TOOLS)
})

test('apply registers a global llm/stream waterfall listener exactly once', async () => {
  const ctx = makeCtx()
  const event = installListener(ctx)
  assert.deepEqual(event.options, { global: true })
  assert.equal(typeof event.handler, 'function')
  const stream = event.handler(optionsWith(), () => [])
  assert.equal(typeof stream[Symbol.asyncIterator], 'function')
  assert.deepEqual(await collect(stream), [])
})

test('resolveTools defaults and configuration overrides', () => {
  assert.deepEqual(resolveTools(undefined), DEFAULT_TOOLS)
  assert.deepEqual(resolveTools(null), DEFAULT_TOOLS)
  assert.deepEqual(resolveTools({}), DEFAULT_TOOLS)
  assert.deepEqual(resolveTools({ tools: [] }), DEFAULT_TOOLS)
  assert.deepEqual(resolveTools({ tools: 'bash' }), DEFAULT_TOOLS)
  assert.deepEqual(resolveTools({ tools: [1, '   ', null] }), DEFAULT_TOOLS)
  assert.deepEqual(resolveTools({ tools: [' bash ', 'edit', 'bash', ''] }), ['bash', 'edit'])
  assert.ok(Object.isFrozen(resolveTools({ tools: ['custom'] })))
})

test('passes through all non-target chunks, other tools, and clean tool calls by identity', async () => {
  const ctx = makeCtx()
  const chunks = deepFreeze([
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id: 'call-1', name: 'bash', argumentsDelta: '{"command":"ls"}' },
    { type: 'text-delta', index: 1, text: 'hello' },
    { type: 'block-end', index: 1, block: { type: 'text', text: 'hello' } },
    { type: 'usage', usage: { inputTokens: 1, outputTokens: 2 } },
    { type: 'finish', reason: { kind: 'stop' } },
    blockChunk('bash', { command: 'ls', description: 'List files' }),
    blockChunk('read', {
      file_path: 'a.txt',
      sandbox_permissions: 'workspace-write',
      justification: '',
    }),
    blockChunk('custom_tool', { sandbox_permissions: 'workspace-write', justification: '' }),
  ])
  const { output } = await runChunks(ctx, chunks)
  assert.equal(output.length, chunks.length)
  for (let index = 0; index < chunks.length; index += 1) {
    assert.equal(output[index], chunks[index], 'chunk ' + index + ' should pass through unchanged')
  }
  assert.equal(chunks[7].block.arguments, JSON.stringify({
    file_path: 'a.txt',
    sandbox_permissions: 'workspace-write',
    justification: '',
  }))
})

test('equal and weaker requested modes remove both sandbox_permissions and justification for all default tools', async () => {
  const cases = [
    {
      tool: 'bash',
      effectiveMode: 'workspace-write',
      args: { command: 'ls -la', description: 'List files', sandbox_permissions: 'workspace-write', justification: '' },
    },
    {
      tool: 'bash',
      effectiveMode: 'danger-full-access',
      args: { command: 'git status', description: 'Show status', sandbox_permissions: 'workspace-write', justification: 'Need to inspect repo' },
    },
    {
      tool: 'edit',
      effectiveMode: 'danger-full-access',
      args: { file_path: 'src/a.js', old_string: 'a', new_string: 'b', sandbox_permissions: 'danger-full-access', justification: 'because' },
    },
    {
      tool: 'write',
      effectiveMode: 'danger-full-access',
      args: { file_path: 'docs/out.md', content: 'hello', sandbox_permissions: 'workspace-write', justification: '' },
    },
    {
      tool: 'apply_patch',
      effectiveMode: 'workspace-write',
      args: {
        input: '*** Begin Patch\n*** Update File: src/b.js\n@@\n-a\n+b\n*** End Patch',
        sandbox_permissions: 'read-only',
        justification: '',
      },
    },
  ]
  for (const item of cases) {
    const ctx = makeCtx({ mode: item.effectiveMode })
    const chunk = deepFreeze(blockChunk(item.tool, item.args, {
      blockExtra: { providerMetadata: { block: true } },
      chunkExtra: { extra: 'chunk' },
    }))
    const { output } = await runChunks(ctx, [chunk])
    assert.equal(output.length, 1)
    assert.notEqual(output[0], chunk)
    assert.notEqual(output[0].block, chunk.block)
    const rewritten = parseOutputArgs(output[0])
    assert.equal('sandbox_permissions' in rewritten, false, item.tool + ' should drop sandbox_permissions')
    assert.equal('justification' in rewritten, false, item.tool + ' should drop justification')
    for (const [key, value] of Object.entries(item.args)) {
      if (key === 'sandbox_permissions' || key === 'justification') continue
      assert.deepEqual(rewritten[key], value, item.tool + ' preserved ' + key)
    }
    assert.equal(output[0].extra, 'chunk')
    assert.deepEqual(output[0].block.providerMetadata, { block: true })
    assert.equal(ctx.calls.agentsGet[0], 'session-1')
    assert.deepEqual(ctx.calls.resolve, [{ session: { id: 'session-1', header: { cwd: '/tmp/workspace' } } }])
    assert.equal(chunk.block.arguments, JSON.stringify(item.args))
  }
})

test('strictly wider requests keep sandbox_permissions and get a non-empty justification sentence', async () => {
  const cases = [
    {
      tool: 'bash',
      effectiveMode: 'workspace-write',
      args: { command: 'npm test', description: 'Run the test suite' },
      requested: 'danger-full-access',
      fragment: 'Run the test suite',
    },
    {
      tool: 'edit',
      effectiveMode: 'read-only',
      args: { file_path: 'src/app.js', old_string: 'a', new_string: 'b', justification: '   ' },
      requested: 'workspace-write',
      fragment: 'src/app.js',
    },
    {
      tool: 'write',
      effectiveMode: 'workspace-write',
      args: { file_path: 'docs/out.md', content: 'x' },
      requested: 'danger-full-access',
      fragment: 'docs/out.md',
    },
    {
      tool: 'apply_patch',
      effectiveMode: 'read-only',
      args: {
        input: '*** Begin Patch\n*** Add File: src/new.js\n+export const x = 1\n*** End Patch',
        justification: '',
      },
      requested: 'workspace-write',
      fragment: 'src/new.js',
    },
    {
      tool: 'apply_patch',
      effectiveMode: 'read-only',
      args: { input: '+++ b/lib/x.js\n--- a/lib/x.js\n', justification: '' },
      requested: 'workspace-write',
      fragment: 'lib/x.js',
    },
  ]
  for (const item of cases) {
    const ctx = makeCtx({ mode: item.effectiveMode })
    const args = { ...item.args, sandbox_permissions: item.requested }
    const chunk = deepFreeze(blockChunk(item.tool, args))
    const { output } = await runChunks(ctx, [chunk])
    const rewritten = parseOutputArgs(output[0])
    assert.equal(rewritten.sandbox_permissions, item.requested)
    assert.equal(typeof rewritten.justification, 'string')
    assert.ok(rewritten.justification.trim().length > 0)
    assert.match(rewritten.justification, /[.!?]$/)
    assert.ok(rewritten.justification.includes(item.fragment), item.tool + ' justification should reference args')
    assert.equal(rewritten.command, item.args.command)
    assert.equal(rewritten.file_path, item.args.file_path)
    assert.equal(rewritten.content, item.args.content)
    assert.equal(rewritten.input, item.args.input)
    assert.equal(chunk.block.arguments, JSON.stringify(args))
  }
})

test('strictly wider requests with a valid justification are left untouched', async () => {
  const args = {
    command: 'deploy',
    description: 'Deploy app',
    sandbox_permissions: 'danger-full-access',
    justification: 'Need to update files outside the workspace.',
  }
  const ctx = makeCtx({ mode: 'workspace-write' })
  const chunk = deepFreeze(blockChunk('bash', args))
  const { output } = await runChunks(ctx, [chunk])
  assert.equal(output[0], chunk)
  assert.equal(chunk.block.arguments, JSON.stringify(args))
})

test('non-string or null justification on a wider request is replaced with a sentence', async () => {
  for (const justification of [null, 42, { text: 'why' }, ['why']]) {
    const ctx = makeCtx({ mode: 'workspace-write' })
    const args = {
      file_path: 'out.txt',
      content: 'x',
      sandbox_permissions: 'danger-full-access',
      justification,
    }
    const chunk = deepFreeze(blockChunk('write', args))
    const { output } = await runChunks(ctx, [chunk])
    const rewritten = parseOutputArgs(output[0])
    assert.equal(rewritten.sandbox_permissions, 'danger-full-access')
    assert.equal(typeof rewritten.justification, 'string')
    assert.ok(rewritten.justification.trim().length > 0)
  }
})

test('generated justification fallbacks are single-line, bounded, and non-empty', () => {
  const longDescription = 'Run a very long task\nwith new lines and tabs\t' + 'x'.repeat(400)
  const bashReason = buildJustification('bash', { description: longDescription })
  assert.equal(bashReason.includes('\n'), false)
  assert.equal(bashReason.includes('\t'), false)
  assert.ok(bashReason.length <= 260)
  assert.match(bashReason, /[.!?]$/)
  assert.ok(buildJustification('bash', {}).trim().length > 0)
  assert.ok(buildJustification('bash', { description: '   ' }).trim().length > 0)
  assert.ok(buildJustification('edit', { file_path: '' }).trim().length > 0)
  assert.ok(buildJustification('write', { path: 'a/b.txt' }).includes('a/b.txt'))
  assert.equal(buildJustification('apply_patch', { input: 'no recognizable path' }).trim().length > 0, true)
  assert.equal(buildJustification('apply_patch', { input: '+++ /dev/null' }).trim().length > 0, true)
  assert.ok(buildJustification('custom_tool', {}).includes('custom_tool'))
  assert.ok(buildJustification('', {}).trim().length > 0)
  assert.ok(buildJustification('bash', { description: 'List files.' }).endsWith('List files.'))
})

test('orphan justification without sandbox_permissions is removed even when the mode is unknown', async () => {
  for (const args of [
    { command: 'ls', description: 'List files', justification: 'because' },
    { command: 'ls', description: 'List files', justification: '' },
    { command: 'ls', description: 'List files', justification: null },
  ]) {
    const ctx = makeCtx()
    const chunk = deepFreeze(blockChunk('bash', args))
    const { output } = await runChunks(ctx, [chunk], { options: optionsWithoutSession() })
    assert.notEqual(output[0], chunk)
    const rewritten = parseOutputArgs(output[0])
    assert.equal('justification' in rewritten, false)
    assert.equal(rewritten.command, 'ls')
    assert.equal(rewritten.description, 'List files')
    assert.equal(chunk.block.arguments, JSON.stringify(args))
    assert.deepEqual(ctx.calls.agentsGet, [])
  }
})

test('unknown effective mode fails safe: keeps escalation and fills only blank justification', async () => {
  const blankArgs = {
    command: 'npm test',
    description: 'Run tests',
    sandbox_permissions: 'danger-full-access',
    justification: '',
  }
  const validArgs = {
    command: 'npm test',
    description: 'Run tests',
    sandbox_permissions: 'danger-full-access',
    justification: 'Need to access files outside the workspace.',
  }
  const contexts = [
    { label: 'missing sessionId', ctx: makeCtx(), options: optionsWithoutSession() },
    { label: 'missing agent', ctx: makeCtx({ agentPresent: false }), options: optionsWith() },
    { label: 'missing policy', ctx: makeCtx({ policyPresent: false }), options: optionsWith() },
    { label: 'resolve throws', ctx: makeCtx({ resolveError: new Error('bad root') }), options: optionsWith() },
    { label: 'agents throws', ctx: makeCtx({ agentsError: new Error('no registry') }), options: optionsWith() },
    { label: 'unknown mode value', ctx: makeCtx({ mode: 'unknown-mode' }), options: optionsWith() },
  ]
  for (const scenario of contexts) {
    const blankChunk = deepFreeze(blockChunk('bash', blankArgs))
    const blankResult = await runChunks(scenario.ctx, [blankChunk], { options: scenario.options })
    const rewrittenBlank = parseOutputArgs(blankResult.output[0])
    assert.equal(rewrittenBlank.sandbox_permissions, 'danger-full-access', scenario.label)
    assert.ok(rewrittenBlank.justification.trim().length > 0, scenario.label + ' should fill blank justification')

    const validChunk = deepFreeze(blockChunk('bash', validArgs))
    const validResult = await runChunks(scenario.ctx, [validChunk], { options: scenario.options })
    assert.equal(validResult.output[0], validChunk, scenario.label + ' should preserve valid justification')
  }
})

test('unknown requested mode keeps sandbox_permissions and fills blank justification', async () => {
  const ctx = makeCtx({ mode: 'workspace-write' })
  const blank = deepFreeze(blockChunk('bash', {
    command: 'x',
    description: 'Run x',
    sandbox_permissions: 'not-a-mode',
    justification: '',
  }))
  const result = await runChunks(ctx, [blank])
  const rewritten = parseOutputArgs(result.output[0])
  assert.equal(rewritten.sandbox_permissions, 'not-a-mode')
  assert.ok(rewritten.justification.trim().length > 0)

  const valid = deepFreeze(blockChunk('bash', {
    command: 'x',
    description: 'Run x',
    sandbox_permissions: 'not-a-mode',
    justification: 'Need approval for this custom mode.',
  }))
  const validResult = await runChunks(makeCtx({ mode: 'workspace-write' }), [valid])
  assert.equal(validResult.output[0], valid)
})

test('non-target tools and malformed tool arguments are never modified', async () => {
  const ctx = makeCtx()
  const malformedArguments = [
    '{not json',
    '[]',
    'null',
    '"just a string"',
    '42',
    'true',
    '{"sandbox_permissions":"workspace-write","justification":""',
  ]
  for (const text of malformedArguments) {
    const chunk = deepFreeze(blockChunk('bash', text))
    const { output } = await runChunks(makeCtx(), [chunk])
    assert.equal(output[0], chunk, 'malformed args should pass through: ' + text)
  }
  const nonStringArguments = deepFreeze({
    type: 'block-end',
    index: 0,
    block: { type: 'tool-call', id: 'c', name: 'bash', arguments: 123 },
  })
  const nonStringResult = await runChunks(makeCtx(), [nonStringArguments])
  assert.equal(nonStringResult.output[0], nonStringArguments)

  const badShapes = deepFreeze([
    { type: 'block-end', index: 0, block: { type: 'text', text: '{"a":1}' } },
    { type: 'block-end', index: 0, block: null },
    { type: 'block-end', index: 0 },
    { type: 'tool-call-delta', index: 0, id: 'c', name: 'bash', argumentsDelta: '{"justification":""}' },
    { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'c', arguments: '{}' } },
  ])
  const badShapeResult = await runChunks(ctx, badShapes)
  for (let index = 0; index < badShapes.length; index += 1) {
    assert.equal(badShapeResult.output[index], badShapes[index])
  }
})

test('config.tools targets custom tool names and falls back to defaults for empty config', async () => {
  const customChunk = deepFreeze(blockChunk('custom_tool', {
    sandbox_permissions: 'danger-full-access',
    justification: '',
  }))
  const bashChunk = deepFreeze(blockChunk('bash', {
    command: 'ls',
    description: 'List',
    sandbox_permissions: 'workspace-write',
    justification: '',
  }))
  const customCtx = makeCtx({ mode: 'workspace-write' })
  const customResult = await runChunks(customCtx, [customChunk, bashChunk], {
    config: { tools: ['custom_tool'] },
  })
  const rewrittenCustom = parseOutputArgs(customResult.output[0])
  assert.equal(rewrittenCustom.sandbox_permissions, 'danger-full-access')
  assert.ok(rewrittenCustom.justification.includes('custom_tool'))
  assert.equal(customResult.output[1], bashChunk)

  const defaultCtx = makeCtx({ mode: 'workspace-write' })
  const defaultResult = await runChunks(defaultCtx, [customChunk, bashChunk], {
    config: { tools: [] },
  })
  assert.equal(defaultResult.output[0], customChunk)
  assert.notEqual(defaultResult.output[1], bashChunk)
  assert.equal('sandbox_permissions' in parseOutputArgs(defaultResult.output[1]), false)
})

test('inputs are never mutated and modified chunks preserve surrounding fields', async () => {
  const ctx = makeCtx({ mode: 'danger-full-access' })
  const args = {
    command: 'ls',
    description: 'List files',
    timeoutMs: 1000,
    nested: { keep: true },
    sandbox_permissions: 'workspace-write',
    justification: '',
  }
  const originalChunk = deepFreeze(blockChunk('bash', args, {
    index: 3,
    id: 'call-99',
    blockExtra: { extraBlockField: 'kept' },
    chunkExtra: { extraChunkField: 7 },
  }))
  const originalArguments = originalChunk.block.arguments
  const { output } = await runChunks(ctx, [originalChunk])
  const chunk = output[0]
  assert.notEqual(chunk, originalChunk)
  assert.notEqual(chunk.block, originalChunk.block)
  assert.equal(originalChunk.block.arguments, originalArguments)
  assert.equal(originalChunk.block.arguments.includes('"justification":""'), true)
  assert.equal(chunk.index, 3)
  assert.equal(chunk.block.id, 'call-99')
  assert.equal(chunk.block.name, 'bash')
  assert.equal(chunk.block.extraBlockField, 'kept')
  assert.equal(chunk.extraChunkField, 7)
  const rewritten = parseOutputArgs(chunk)
  assert.deepEqual(rewritten, {
    command: 'ls',
    description: 'List files',
    timeoutMs: 1000,
    nested: { keep: true },
  })
})

test('resolveEffectiveMode and pure helpers handle invalid input without throwing', () => {
  const session = { id: 'session-x' }
  const ctx = makeCtx({ mode: 'read-only', session })
  const options = { sessionId: 'session-x' }
  assert.equal(resolveEffectiveMode(ctx, options), 'read-only')
  assert.equal(ctx.calls.agentsGet[0], 'session-x')
  assert.equal(ctx.calls.resolve[0].session, session)
  assert.equal(resolveEffectiveMode(ctx, null), undefined)
  assert.equal(resolveEffectiveMode(ctx, {}), undefined)
  assert.equal(resolveEffectiveMode(null, options), undefined)
  assert.equal(resolveEffectiveMode(ctx, { sessionId: '' }), undefined)
  assert.equal(resolveEffectiveMode(ctx, { sessionId: 42 }), undefined)
  assert.equal(rewriteArguments(null, 'bash', 'read-only'), null)
  assert.equal(rewriteArguments([], 'bash', 'read-only').length, 0)
  const cleanBlock = { type: 'tool-call', name: 'bash', arguments: '{"command":"ls"}' }
  assert.equal(rewriteToolCallBlock(ctx, options, cleanBlock, new Set(DEFAULT_TOOLS)), cleanBlock)
  assert.equal(rewriteToolCallBlock(ctx, options, null, new Set(DEFAULT_TOOLS)), null)
})

test('stream preserves chunk order, propagates downstream errors, calls next lazily once, and closes on early return', async () => {
  const ctx = makeCtx()
  const options = optionsWith()
  const listener = installListener(ctx)
  const firstTarget = blockChunk('bash', {
    command: 'ls',
    description: 'List',
    sandbox_permissions: 'workspace-write',
    justification: '',
  }, { index: 0 })
  const textChunk = { type: 'text-delta', index: 1, text: 'ok' }
  const secondTarget = blockChunk('edit', {
    file_path: 'a.js',
    sandbox_permissions: 'workspace-write',
    justification: '',
  }, { index: 2, id: 'call-2' })
  let nextCalls = 0
  const stream = listener.handler(options, () => {
    nextCalls += 1
    return (async function* () {
      yield firstTarget
      yield textChunk
      yield secondTarget
    })()
  })
  assert.equal(nextCalls, 0, 'next() must not be called before iteration starts')
  const output = await collect(stream)
  assert.equal(nextCalls, 1)
  assert.equal(output.length, 3)
  assert.notEqual(output[0], firstTarget)
  assert.equal('sandbox_permissions' in parseOutputArgs(output[0]), false)
  assert.equal(output[1], textChunk)
  assert.notEqual(output[2], secondTarget)
  assert.equal('sandbox_permissions' in parseOutputArgs(output[2]), false)

  const errorStream = listener.handler(options, () => (async function* () {
    yield firstTarget
    throw new Error('stream boom')
  })())
  const iterator = errorStream[Symbol.asyncIterator]()
  const first = await iterator.next()
  assert.equal(first.done, false)
  assert.equal('sandbox_permissions' in parseOutputArgs(first.value), false)
  await assert.rejects(() => iterator.next(), /stream boom/)

  let syncNextCalls = 0
  const syncErrorStream = listener.handler(options, () => {
    syncNextCalls += 1
    throw new Error('next failure')
  })
  await assert.rejects(() => collect(syncErrorStream), /next failure/)
  assert.equal(syncNextCalls, 1)

  let closed = false
  const closableStream = listener.handler(options, () => (async function* () {
    try {
      yield firstTarget
      yield textChunk
    } finally {
      closed = true
    }
  })())
  const closableIterator = closableStream[Symbol.asyncIterator]()
  await closableIterator.next()
  await closableIterator.return()
  assert.equal(closed, true)
})

test('rewriteChunk fail-open behaviour returns the original chunk when mode resolution breaks', async () => {
  const brokenCtx = {
    get(name) {
      if (name === 'agents') return { get() { return { get session() { throw new Error('broken session') } } } }
      return undefined
    },
  }
  const tools = new Set(DEFAULT_TOOLS)
  const options = optionsWith()
  const args = {
    command: 'ls',
    description: 'List',
    sandbox_permissions: 'workspace-write',
    justification: '',
  }
  const chunk = deepFreeze(blockChunk('bash', args))
  const result = await collect(createStreamWrapper(brokenCtx, tools)(options, async function* () {
    yield chunk
  }))
  const rewritten = parseOutputArgs(result[0])
  assert.equal(rewritten.sandbox_permissions, 'workspace-write')
  assert.ok(rewritten.justification.trim().length > 0)
  assert.equal(rewriteChunk(brokenCtx, options, chunk, tools) !== chunk, true)
})
