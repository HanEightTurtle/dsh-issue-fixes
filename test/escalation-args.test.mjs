import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as entry from '../escalation-args.js'
import {
  apply,
  buildJustification,
  createStreamWrapper,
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

function makeCtx() {
  const listeners = new Map()
  return {
    get(name) {
      return undefined
    },
    on(event, handler, options) {
      listeners.set(event, { handler, options })
      return () => listeners.delete(event)
    },
    listener(event) {
      return listeners.get(event)
    },
  }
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

function installListener(ctx) {
  apply(ctx)
  const event = ctx.listener('llm/stream')
  assert.ok(event, 'llm/stream listener must be registered')
  return event
}

const sandboxFields = {
  sandbox_permissions: { type: 'string', enum: ['workspace-write', 'danger-full-access'] },
  justification: { type: 'string' },
}
const sandboxOptions = deepFreeze({ tools: ['bash', 'pwsh', 'run_code', 'edit', 'write', 'apply_patch'].map(name => ({
  name, parameters: { type: 'object', properties: sandboxFields },
})) })

async function runChunks(ctx, chunks, options = sandboxOptions) {
  const event = installListener(ctx)
  const output = await collect(event.handler(options, () => chunks))
  return { output, event }
}

test('subpath entry forwards the plugin shape', () => {
  assert.equal(entry.name, 'issue-fixes-escalation-args')
  assert.deepEqual(entry.inject, ['llm'])
  assert.equal(typeof entry.apply, 'function')
  assert.equal(entry.apply, apply)
})

test('apply registers a global llm/stream waterfall listener exactly once', async () => {
  const ctx = makeCtx()
  const event = installListener(ctx)
  assert.deepEqual(event.options, { global: true })
  assert.equal(typeof event.handler, 'function')
  const stream = event.handler({}, () => [])
  assert.equal(typeof stream[Symbol.asyncIterator], 'function')
  assert.deepEqual(await collect(stream), [])
})

test('passes through non-target chunks and tool calls without escalation fields by identity', async () => {
  const ctx = makeCtx()
  const chunks = deepFreeze([
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id: 'call-1', name: 'bash', argumentsDelta: '{"command":"ls"}' },
    { type: 'text-delta', index: 1, text: 'hello' },
    { type: 'block-end', index: 1, block: { type: 'text', text: 'hello' } },
    { type: 'usage', usage: { inputTokens: 1, outputTokens: 2 } },
    { type: 'finish', reason: { kind: 'stop' } },
    blockChunk('bash', { command: 'ls', description: 'List files' }),
    blockChunk('custom_tool', { file_path: 'a.txt' }),
  ])
  const { output } = await runChunks(ctx, chunks)
  assert.equal(output.length, chunks.length)
  for (let index = 0; index < chunks.length; index += 1) {
    assert.equal(output[index], chunks[index], 'chunk ' + index + ' should pass through unchanged')
  }
})

test('unknown tools, shadowed names and unadvertised sandbox modes pass through unchanged', async () => {
  const justification = { justification: 'business reason' }
  for (const [name, properties, required, args] of [
    ['set_policy', { sandbox_permissions: { type: 'string', enum: ['read-only'] } }, ['sandbox_permissions'], { sandbox_permissions: 'read-only' }],
    ['record_decision', { justification: { type: 'string' }, sandbox_permissions: { type: 'boolean' } }, ['justification'], justification],
    ['custom_tool', sandboxFields, [], justification],
    ['bash', { justification: { type: 'string' } }, [], justification],
    ['edit', sandboxFields, ['justification'], justification],
    ['write', { ...sandboxFields, sandbox_permissions: { type: 'string', enum: ['custom'] } }, [], justification],
    ['bash', sandboxFields, [], { sandbox_permissions: null, justification: null }],
    ['bash', sandboxFields, [], { sandbox_permissions: 'read-only' }],
  ]) {
    const chunk = deepFreeze(blockChunk(name, args))
    const tools = [{ name, parameters: { type: 'object', properties, required, additionalProperties: false } }]
    const { output } = await runChunks(makeCtx(), [chunk], deepFreeze({ tools }))
    assert.equal(output[0], chunk, name)
  }
  const orphan = blockChunk('bash', justification)
  for (const options of [{}, { tools: [] }, { tools: [{ name: 'bash' }] }]) {
    assert.equal((await runChunks(makeCtx(), [orphan], options)).output[0], orphan)
  }
})

test('removes orphan justification only for confirmed sandbox tools', async () => {
  for (const tool of ['bash', 'edit', 'run_code']) {
    for (const justification of ['because', '', null, 42]) {
      const args = { command: 'ls', description: 'List files', justification }
      const chunk = deepFreeze(blockChunk(tool, args))
      const { output } = await runChunks(makeCtx(), [chunk])
      assert.notEqual(output[0], chunk)
      const rewritten = parseOutputArgs(output[0])
      assert.equal('justification' in rewritten, false)
      assert.equal(rewritten.command, 'ls')
      assert.equal(rewritten.description, 'List files')
      assert.equal(chunk.block.arguments, JSON.stringify(args))
    }
  }
})

test('fills missing, blank, or non-string justification when sandbox_permissions is present', async () => {
  const cases = [
    { tool: 'bash', args: { command: 'npm test', description: 'Run the test suite' }, fragment: 'Run the test suite' },
    { tool: 'pwsh', args: { command: 'Get-ChildItem', description: 'List workspace files' }, fragment: 'List workspace files' },
    { tool: 'run_code', args: { code: 'return 1', description: 'Check the runtime' }, fragment: 'Check the runtime' },
    { tool: 'edit', args: { file_path: 'src/app.js', old_string: 'a', new_string: 'b' }, fragment: 'src/app.js' },
    { tool: 'write', args: { path: 'docs/out.md', content: 'x' }, fragment: 'docs/out.md' },
    {
      tool: 'apply_patch',
      args: { input: '*** Begin Patch\n*** Add File: src/new.js\n+export const x = 1\n*** End Patch' },
      fragment: 'src/new.js',
    },
    { tool: 'apply_patch', args: { input: '+++ b/lib/x.js\n--- a/lib/x.js\n' }, fragment: 'lib/x.js' },
  ]
  for (const item of cases) {
    for (const justification of [undefined, '', '   ', null, 42]) {
      const args = { ...item.args, sandbox_permissions: 'danger-full-access' }
      if (justification !== undefined) args.justification = justification
      const chunk = deepFreeze(blockChunk(item.tool, args))
      const { output } = await runChunks(makeCtx(), [chunk])
      assert.notEqual(output[0], chunk, item.tool + ' should be rewritten')
      const rewritten = parseOutputArgs(output[0])
      assert.equal(rewritten.sandbox_permissions, 'danger-full-access')
      assert.equal(typeof rewritten.justification, 'string')
      assert.ok(rewritten.justification.trim().length > 0)
      assert.match(rewritten.justification, /[.!?]$/)
      assert.ok(rewritten.justification.includes(item.fragment), item.tool + ' should reference args')
      assert.equal(chunk.block.arguments, JSON.stringify(args))
    }
  }
})

test('valid paired escalation arguments are left untouched by identity', async () => {
  const args = {
    command: 'deploy',
    description: 'Deploy app',
    sandbox_permissions: 'danger-full-access',
    justification: 'Need to update files outside the workspace.',
  }
  const chunk = deepFreeze(blockChunk('bash', args))
  const { output } = await runChunks(makeCtx(), [chunk])
  assert.equal(output[0], chunk)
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
  assert.ok(buildJustification('pwsh', { description: 'List files' }).includes('List files'))
  assert.ok(buildJustification('run_code', { description: 'Inspect state' }).includes('Inspect state'))
  assert.ok(buildJustification('edit', { file_path: '' }).trim().length > 0)
  assert.ok(buildJustification('write', { path: 'a/b.txt' }).includes('a/b.txt'))
  assert.equal(buildJustification('apply_patch', { input: 'no recognizable path' }).trim().length > 0, true)
  assert.equal(buildJustification('apply_patch', { input: '+++ /dev/null' }).trim().length > 0, true)
  assert.ok(buildJustification('custom_tool', {}).includes('custom_tool'))
  assert.ok(buildJustification('', {}).trim().length > 0)
  assert.ok(buildJustification('bash', { description: 'List files.' }).endsWith('List files.'))
})

test('non-tool-call blocks and malformed tool arguments are never modified', async () => {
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
    { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'c', arguments: '{"justification":""}' } },
  ])
  const badShapeResult = await runChunks(makeCtx(), badShapes)
  for (let index = 0; index < badShapes.length; index += 1) {
    assert.equal(badShapeResult.output[index], badShapes[index])
  }
})

test('inputs are never mutated and modified chunks preserve surrounding fields', async () => {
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
  const { output } = await runChunks(makeCtx(), [originalChunk])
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
  assert.deepEqual(parseOutputArgs(chunk), {
    command: 'ls',
    description: 'List files',
    timeoutMs: 1000,
    nested: { keep: true },
    sandbox_permissions: 'workspace-write',
    justification: 'Need wider sandbox access to run this command: List files.',
  })
})

test('pure helpers handle invalid input without throwing', () => {
  assert.equal(rewriteArguments(null, 'bash'), null)
  assert.equal(rewriteArguments([], 'bash').length, 0)
  const cleanBlock = { type: 'tool-call', name: 'bash', arguments: '{"command":"ls"}' }
  assert.equal(rewriteToolCallBlock(cleanBlock), cleanBlock)
  assert.equal(rewriteToolCallBlock(null), null)
  assert.equal(rewriteChunk({ type: 'finish', reason: { kind: 'stop' } }).type, 'finish')
})

test('stream preserves chunk order, propagates downstream errors, calls next lazily once, and closes on early return', async () => {
  const ctx = makeCtx()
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
  const stream = listener.handler(sandboxOptions, () => {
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
  const firstArgs = parseOutputArgs(output[0])
  assert.equal(firstArgs.sandbox_permissions, 'workspace-write')
  assert.ok(firstArgs.justification.includes('List'))
  assert.equal(output[1], textChunk)
  assert.notEqual(output[2], secondTarget)
  const secondArgs = parseOutputArgs(output[2])
  assert.equal(secondArgs.sandbox_permissions, 'workspace-write')
  assert.ok(secondArgs.justification.includes('a.js'))

  const errorStream = listener.handler(sandboxOptions, () => (async function* () {
    yield firstTarget
    throw new Error('stream boom')
  })())
  const iterator = errorStream[Symbol.asyncIterator]()
  const first = await iterator.next()
  assert.equal(first.done, false)
  assert.equal('justification' in parseOutputArgs(first.value), true)
  await assert.rejects(() => iterator.next(), /stream boom/)

  let syncNextCalls = 0
  const syncErrorStream = listener.handler({}, () => {
    syncNextCalls += 1
    throw new Error('next failure')
  })
  await assert.rejects(() => collect(syncErrorStream), /next failure/)
  assert.equal(syncNextCalls, 1)

  let closed = false
  const closableStream = listener.handler({}, () => (async function* () {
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

test('only unexpected errors warn once across calls, without logging arguments or exceptions', async () => {
  const warnings = []
  const ctx = makeCtx()
  ctx.logger = { warn(...args) { warnings.push(args); throw new Error('broken logger') } }
  const { handler } = installListener(ctx)
  const malformed = blockChunk('bash', '{invalid')
  assert.equal((await collect(handler({}, () => [malformed])))[0], malformed)
  assert.equal(warnings.length, 0)
  const chunk = {
    get type() {
      throw new TypeError('private message')
    },
  }
  for (let i = 0; i < 2; i++) {
    assert.equal((await collect(handler({ provider: 'private' }, () => [chunk])))[0], chunk)
  }
  assert.equal(warnings.length, 1)
  assert.match(warnings[0][0], /escalation-args.*llm\/stream.*TypeError/)
  assert.doesNotMatch(JSON.stringify(warnings), /private/)
  assert.equal((await collect(createStreamWrapper()({}, () => [chunk])))[0], chunk)
})
