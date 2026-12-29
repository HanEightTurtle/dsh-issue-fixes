import test from 'node:test'
import assert from 'node:assert/strict'

import {
  apply,
  createStreamWrapper,
  inject,
  matchesServerOverload,
  matchesStreamInterruption,
  name,
  rewriteChunk,
  SERVER_OVERLOAD_PATTERN,
  STREAM_INTERRUPTION_PATTERN,
} from '../stream-retry.js'

function makeCtx(llm) {
  const listeners = new Map()
  return {
    ...(llm === undefined ? {} : { llm }),
    on(event, handler, options) {
      listeners.set(event, { handler, options })
      return () => listeners.delete(event)
    },
    listener(event) {
      return listeners.get(event)
    },
  }
}

async function collect(iterable) {
  const chunks = []
  for await (const chunk of iterable) chunks.push(chunk)
  return chunks
}

function installListener(ctx) {
  apply(ctx)
  const event = ctx.listener('llm/stream')
  assert.ok(event, 'llm/stream listener must be registered')
  return event
}

function finishChunk(failure, extra = {}) {
  return { type: 'finish', reason: { kind: 'error', failure, ...extra } }
}

function failure(overrides = {}) {
  return {
    message: 'stream error: stream disconnected before completion: stream closed before response.completed',
    code: 'PI_AI_ERROR',
    ...overrides,
  }
}

test('subpath entry forwards the plugin shape', () => {
  assert.equal(name, 'issue-fixes-stream-retry')
  assert.deepEqual(inject, ['llm'])
  assert.equal(typeof apply, 'function')
})

test('apply installs and disposes both waterfalls, before built-in recovery', async () => {
  const ctx = makeCtx()
  const dispose = apply(ctx)
  const event = ctx.listener('llm/stream')
  assert.deepEqual(event.options, { global: true })
  assert.deepEqual(ctx.listener('agent/request-error').options, { global: true, prepend: true })
  assert.equal(typeof event.handler, 'function')
  const stream = event.handler({}, () => [])
  assert.equal(typeof stream[Symbol.asyncIterator], 'function')
  assert.deepEqual(await collect(stream), [])
  await dispose()
  assert.equal(ctx.listener('llm/stream'), undefined)
  assert.equal(ctx.listener('agent/request-error'), undefined)
})

test('matches the confirmed stream truncation wordings and skips ABORTED', () => {
  assert.equal(matchesStreamInterruption(failure()), true)
  assert.equal(matchesStreamInterruption(failure({ message: 'stream disconnected before completion' })), true)
  assert.equal(matchesStreamInterruption(failure({ message: 'WebSocket stream closed before response.completed' })), true)
  assert.equal(matchesStreamInterruption(failure({ message: 'STREAM CLOSED BEFORE RESPONSE.COMPLETED' })), true)
  assert.equal(matchesStreamInterruption(failure({ message: 'upstream stream closed before a terminal event (last event: response.output_item.done)' })), true)
  assert.equal(matchesStreamInterruption(failure({ message: 'stream closed before a terminal event' })), true)
  assert.equal(matchesStreamInterruption(failure({ message: 'unexpected EOF' })), true)
  assert.equal(matchesStreamInterruption(failure({ message: '  UNEXPECTED EOF  ' })), true)
  assert.equal(matchesStreamInterruption(failure({ message: 'stream error: unexpected EOF' })), false)
  assert.equal(matchesStreamInterruption(failure({ message: 'cpa API error (500): {"message":"Post \\"https://example.invalid/responses\\": unexpected EOF","type":"server_error"}' })), false)
  assert.equal(matchesStreamInterruption(failure({ message: 'unexpected EOF while looking for matching quote' })), false)
  assert.equal(matchesStreamInterruption(failure({ message: 'stream ended before message_stop' })), false)
  assert.equal(matchesStreamInterruption(failure({ message: 'rate limit exceeded' })), false)
  assert.equal(matchesStreamInterruption(failure({ code: 'ABORTED' })), false)
  assert.equal(matchesStreamInterruption(failure({ message: undefined })), false)
  assert.equal(matchesStreamInterruption(null), false)
  assert.equal(matchesStreamInterruption('stream closed before response.completed'), false)
  assert.equal(STREAM_INTERRUPTION_PATTERN.test('WebSocket stream closed before response.completed'), true)
  assert.equal(STREAM_INTERRUPTION_PATTERN.test('upstream stream closed before a terminal event (last event: response.output_item.done)'), true)
  assert.equal(STREAM_INTERRUPTION_PATTERN.test('unexpected EOF'), true)
})

test('matches server overload wording and skips ABORTED', () => {
  assert.equal(matchesServerOverload(failure({ message: 'Our servers are currently overloaded. Please try again later.' })), true)
  assert.equal(matchesServerOverload(failure({ message: 'OVERLOADED' })), true)
  assert.equal(matchesServerOverload(failure({ message: 'server_is_overloaded: busy' })), true)
  assert.equal(matchesServerOverload(failure({ message: 'model overloaded' })), true)
  assert.equal(matchesServerOverload(failure({ message: 'rate limit exceeded' })), false)
  assert.equal(matchesServerOverload(failure({ message: 'stream closed before response.completed' })), false)
  assert.equal(matchesServerOverload(failure({ code: 'ABORTED', message: 'overloaded' })), false)
  assert.equal(matchesServerOverload(failure({ message: undefined })), false)
  assert.equal(matchesServerOverload(null), false)
  assert.equal(matchesServerOverload('overloaded'), false)
  assert.equal(SERVER_OVERLOAD_PATTERN.test('Our servers are currently overloaded. Please try again later.'), true)
})

test('client errors cannot become transport or server retries through quoted error text', () => {
  const policy = { mode: 'normal', retryableCodes: ['TRANSPORT', 'SERVER'], maxDelayMs: 10000 }
  for (const [status, message] of [
    [400, 'overloaded_error'], [404, 'model overloaded not found'], [422, 'invalid value "overloaded"'],
    [499, 'stream closed before response.completed'], [404, 'unexpected EOF'],
    [undefined, '404 model overloaded not found'], [undefined, 'HTTP/1.1 422 invalid value "overloaded"'],
    [undefined, 'gateway API error (404): stream disconnected before completion'],
  ]) {
    const chunk = finishChunk(failure({ status, message, providerRetryAfterMs: 60000 }))
    assert.equal(rewriteChunk(chunk, policy), chunk, message)
  }
  for (const status of [undefined, 399, 500]) {
    const chunk = finishChunk(failure({ status, message: 'overloaded_error' }))
    assert.equal(rewriteChunk(chunk).reason.failure.code, 'SERVER')
  }
  const rateLimit = finishChunk(failure({ code: 'RATE_LIMIT', status: 429, message: 'overloaded', providerRetryAfterMs: 60000 }))
  const adjusted = rewriteChunk(rateLimit, { ...policy, retryableCodes: ['RATE_LIMIT'] }).reason.failure
  assert.equal(adjusted.code, 'RATE_LIMIT')
  assert.equal(adjusted.providerRetryAfterMs, undefined)
})

test('rewrites matching PI_AI_ERROR finish failures to TRANSPORT without mutating input', () => {
  const messages = [
    'stream error: stream disconnected before completion: stream closed before response.completed',
    'WebSocket stream closed before response.completed',
    'upstream stream closed before a terminal event (last event: response.output_item.done)',
    'unexpected EOF',
  ]
  for (const message of messages) {
    const originalFailure = failure({ message, status: 502, requestId: 'req-1', providerRetryAfterMs: 25 })
    const chunk = finishChunk(originalFailure)
    const rewritten = rewriteChunk(chunk)
    assert.notEqual(rewritten, chunk, message)
    assert.notEqual(rewritten.reason, chunk.reason, message)
    assert.notEqual(rewritten.reason.failure, originalFailure, message)
    assert.equal(rewritten.type, 'finish')
    assert.equal(rewritten.reason.kind, 'error')
    assert.equal(rewritten.reason.failure.code, 'TRANSPORT', message)
    assert.equal(rewritten.reason.failure.message, message, message)
    assert.equal(rewritten.reason.failure.status, 502, message)
    assert.equal(rewritten.reason.failure.requestId, 'req-1', message)
    assert.equal(rewritten.reason.failure.providerRetryAfterMs, 25, message)
    assert.equal(originalFailure.code, 'PI_AI_ERROR', message)
  }
})

test('reclassifies overloaded PI_AI_ERROR finish failures to SERVER without mutating input', () => {
  const messages = [
    'Our servers are currently overloaded. Please try again later.',
    'server_is_overloaded: Our servers are currently overloaded. Please try again later.',
    'OVERLOADED',
  ]
  for (const message of messages) {
    const originalFailure = failure({ message, status: 503, requestId: 'req-2', providerRetryAfterMs: 25 })
    const chunk = finishChunk(originalFailure)
    const rewritten = rewriteChunk(chunk)
    assert.notEqual(rewritten, chunk, message)
    assert.notEqual(rewritten.reason, chunk.reason, message)
    assert.notEqual(rewritten.reason.failure, originalFailure, message)
    assert.equal(rewritten.reason.failure.code, 'SERVER', message)
    assert.equal(rewritten.reason.failure.message, message, message)
    assert.equal(rewritten.reason.failure.status, 503, message)
    assert.equal(rewritten.reason.failure.requestId, 'req-2', message)
    assert.equal(rewritten.reason.failure.providerRetryAfterMs, 25, message)
    assert.equal(originalFailure.code, 'PI_AI_ERROR', message)
  }
})

test('drops an over-limit providerRetryAfterMs under an eligible normal policy', () => {
  const policy = {
    mode: 'normal',
    maxRetries: 5,
    retryableCodes: ['EMPTY_RESPONSE', 'INVALID_TOOL_ARGUMENTS', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT'],
    initialDelayMs: 500,
    maxDelayMs: 10000,
    jitterRatio: 0.1,
  }
  const originalFailure = failure({ message: 'cpa API error (503): auth_unavailable', code: 'SERVER', status: 503, requestId: 'req-3', providerRetryAfterMs: 60000 })
  const chunk = finishChunk(originalFailure)
  const rewritten = rewriteChunk(chunk, policy)
  assert.notEqual(rewritten, chunk)
  assert.notEqual(rewritten.reason, chunk.reason)
  assert.notEqual(rewritten.reason.failure, originalFailure)
  assert.equal(rewritten.reason.failure.code, 'SERVER')
  assert.equal(rewritten.reason.failure.message, originalFailure.message)
  assert.equal(rewritten.reason.failure.status, 503)
  assert.equal(rewritten.reason.failure.requestId, 'req-3')
  assert.equal(Object.hasOwn(rewritten.reason.failure, 'providerRetryAfterMs'), false)
  assert.equal(originalFailure.providerRetryAfterMs, 60000)
  assert.equal(Object.hasOwn(originalFailure, 'providerRetryAfterMs'), true)

  for (const providerRetryAfterMs of [250, 10000]) {
    const withinLimit = finishChunk(failure({ code: 'SERVER', providerRetryAfterMs }))
    assert.equal(rewriteChunk(withinLimit, policy), withinLimit)
  }
  for (const nonEligiblePolicy of [
    undefined,
    { ...policy, mode: 'always' },
    { ...policy, retryableCodes: ['TRANSPORT'] },
    { ...policy, maxRetries: 0 },
    { ...policy, maxDelayMs: undefined },
    { ...policy, maxDelayMs: 0 },
  ]) {
    const unchanged = finishChunk(failure({ code: 'SERVER', providerRetryAfterMs: 60000 }))
    assert.equal(rewriteChunk(unchanged, nonEligiblePolicy), unchanged)
  }
  for (const badRetryAfter of [undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    const unchanged = finishChunk(failure({ code: 'SERVER', providerRetryAfterMs: badRetryAfter }))
    assert.equal(rewriteChunk(unchanged, policy), unchanged)
  }
})

test('applies code reclassification and over-limit Retry-After removal together', () => {
  const policy = {
    mode: 'normal',
    retryableCodes: ['SERVER', 'TRANSPORT'],
    maxDelayMs: 10000,
  }
  const chunk = finishChunk(failure({
    message: 'Our servers are currently overloaded. Please try again later.',
    providerRetryAfterMs: 30000,
  }))
  const rewritten = rewriteChunk(chunk, policy)
  assert.equal(rewritten.reason.failure.code, 'SERVER')
  assert.equal(Object.hasOwn(rewritten.reason.failure, 'providerRetryAfterMs'), false)
  assert.equal(chunk.reason.failure.code, 'PI_AI_ERROR')
  assert.equal(chunk.reason.failure.providerRetryAfterMs, 30000)
})

test('agent streams classify first and use only the prepared policy at recovery, even after settings change', async () => {
  let lookups = 0
  const normal = { mode: 'normal', retryableCodes: ['SERVER'], maxRetries: 2, maxDelayMs: 10_000 }
  const ctx = makeCtx({ providerRetryPolicy() { lookups++; return normal } })
  const stream = installListener(ctx).handler
  const recover = ctx.listener('agent/request-error').handler
  const options = Object.freeze({ provider: 'p', sessionId: 's', signal: new AbortController().signal, toolHistory: {} })
  const original = failure({ message: 'overloaded', providerRetryAfterMs: 20_000, requestId: 'r' })
  const [chunk] = await collect(stream(options, () => [finishChunk(original)]))
  const classified = Object.freeze(chunk.reason.failure)
  assert.equal(lookups, 0)
  assert.deepEqual(classified, { ...original, code: 'SERVER' })
  const action = { kind: 'retry' }
  for (const retryPolicy of [undefined, { ...normal, maxDelayMs: 30_000 }, { mode: 'always' }, normal]) {
    const payload = { failure: classified, retryPolicy }
    const result = await recover(payload, async () => {
      await Promise.resolve()
      if (retryPolicy === normal) {
        assert.deepEqual(payload.failure, { code: 'SERVER', message: 'overloaded', requestId: 'r' })
      } else assert.equal(payload.failure, classified)
      return action
    })
    assert.equal(result, action)
    assert.equal(payload.failure, classified)
  }
  const payload = { failure: classified, retryPolicy: normal }
  let calls = 0
  await assert.rejects(recover(payload, () => { calls++; throw new Error('downstream') }), /downstream/)
  assert.equal(calls, 1)
  assert.equal(payload.failure, classified)
  assert.equal(lookups, 0)
})

test('direct streams retain current-policy behavior, including frozen hand-built options', async () => {
  const policy = { mode: 'normal', retryableCodes: ['SERVER'], maxDelayMs: 10000 }
  const providerCalls = []
  const ctx = makeCtx({
    providerRetryPolicy(provider) {
      providerCalls.push(provider)
      return policy
    },
  })
  const listener = installListener(ctx)
  const chunk = finishChunk(failure({ code: 'SERVER', providerRetryAfterMs: 60000 }))
  const output = await collect(listener.handler(Object.freeze({ provider: 'cpa' }), () => [chunk]))
  assert.deepEqual(providerCalls, ['cpa'])
  assert.equal(output.length, 1)
  assert.equal(Object.hasOwn(output[0].reason.failure, 'providerRetryAfterMs'), false)

  const plainListener = installListener(makeCtx())
  const noLlm = await collect(plainListener.handler({ provider: 'cpa' }, () => [chunk]))
  assert.equal(noLlm[0], chunk)
})

test('leaves non-matching, already-classified, non-error, and non-finish chunks untouched', () => {
  const unchanged = [
    finishChunk(failure({ message: 'rate limit exceeded', code: 'RATE_LIMIT' })),
    finishChunk(failure({ message: 'stream closed before response.completed', code: 'TRANSPORT' })),
    finishChunk(failure({ message: 'unexpected EOF', code: 'SERVER' })),
    finishChunk(failure({ message: 'overloaded', code: 'SERVER' })),
    finishChunk(failure({ message: 'stream ended before message_stop' })),
    finishChunk(failure({ message: 'stream error: unexpected EOF' })),
    finishChunk(failure({ message: 'cpa API error: {"message":"unexpected EOF"}' })),
    { type: 'finish', reason: { kind: 'stop' } },
    { type: 'finish', reason: { kind: 'aborted', failure: failure() } },
    { type: 'finish', reason: { kind: 'max-tokens' } },
    { type: 'text-delta', index: 0, text: 'hello' },
    { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'c', name: 'bash', arguments: '{}' } },
    { type: 'finish', reason: null },
    { type: 'finish', reason: { kind: 'error', failure: null } },
    null,
    undefined,
    'not a chunk',
  ]
  for (const chunk of unchanged) {
    assert.equal(rewriteChunk(chunk), chunk)
  }
})

test('stream preserves chunk order, propagates errors, calls next lazily once, and closes on early return', async () => {
  const ctx = makeCtx()
  const listener = installListener(ctx)
  const matching = finishChunk(failure({ message: 'unexpected EOF' }))
  const textChunk = { type: 'text-delta', index: 0, text: 'ok' }
  const nonMatching = finishChunk(failure({ message: 'rate limit exceeded', code: 'RATE_LIMIT' }))
  let nextCalls = 0
  const stream = listener.handler({}, () => {
    nextCalls += 1
    return (async function* () {
      yield textChunk
      yield matching
      yield nonMatching
    })()
  })
  assert.equal(nextCalls, 0, 'next() must not be called before iteration starts')
  const output = await collect(stream)
  assert.equal(nextCalls, 1)
  assert.equal(output.length, 3)
  assert.equal(output[0], textChunk)
  assert.notEqual(output[1], matching)
  assert.equal(output[1].reason.failure.code, 'TRANSPORT')
  assert.equal(output[2], nonMatching)

  const errorStream = listener.handler({}, () => (async function* () {
    yield matching
    throw new Error('stream boom')
  })())
  const iterator = errorStream[Symbol.asyncIterator]()
  const first = await iterator.next()
  assert.equal(first.done, false)
  assert.equal(first.value.reason.failure.code, 'TRANSPORT')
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
      yield matching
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

test('repair errors warn once per stage and preserve original chunks and recovery decisions', async () => {
  const warnings = []
  const broken = () => { throw new Error('private error') }
  const ctx = makeCtx({ providerRetryPolicy: broken })
  ctx.logger = { warn(...args) { warnings.push(args) } }
  const stream = installListener(ctx).handler
  const recover = ctx.listener('agent/request-error').handler
  const chunk = { get type() { return broken() } }
  const original = finishChunk(failure({ code: 'SERVER', providerRetryAfterMs: 30_000 }))
  const payload = Object.freeze({
    failure: original.reason.failure,
    retryPolicy: { mode: 'normal', maxRetries: 1, retryableCodes: ['SERVER'], maxDelayMs: 10_000 },
  })
  for (let i = 0; i < 2; i++) {
    const output = await collect(stream({ provider: 'private' }, () => [chunk, original]))
    assert.equal(output[0], chunk)
    assert.equal(output[1], original)
    assert.equal(await recover(payload, async () => payload.failure), original.reason.failure)
  }
  assert.equal(warnings.length, 3)
  for (const stage of ['providerRetryPolicy', 'llm/stream', 'agent/request-error']) {
    assert.ok(warnings.some(([message]) => message.includes(stage)))
  }
  assert.doesNotMatch(JSON.stringify(warnings), /private/)
  assert.equal((await collect(createStreamWrapper()({}, () => [chunk])))[0], chunk)
})
