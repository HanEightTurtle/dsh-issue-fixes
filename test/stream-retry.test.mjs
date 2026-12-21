import test from 'node:test'
import assert from 'node:assert/strict'

import {
  apply,
  createRetryProjection,
  inject,
  localDelay,
  matchesStreamInterruption,
  name,
  retryDelayMs,
  retryPolicyKey,
  retryStateKey,
  retryStateSchema,
  RETRY_PROJECTION_KEY,
  RETRY_PROJECTION_STATE_VERSION,
  STREAM_INTERRUPTION_PATTERN,
} from '../stream-retry.js'

const DEFAULT_CODES = Object.freeze([
  'EMPTY_RESPONSE',
  'INVALID_TOOL_ARGUMENTS',
  'RATE_LIMIT',
  'SERVER',
  'TIMEOUT',
  'TRANSPORT',
])

const DEFAULT_MESSAGE = 'stream error: stream disconnected before completion: stream closed before response.completed'

function createSession({ onAppend } = {}) {
  const events = []
  return {
    events,
    append(type, data) {
      const event = { type, data }
      events.push(event)
      if (typeof onAppend === 'function') onAppend(event)
      return event
    },
  }
}

function createProjectionRegistry() {
  let definition
  const handle = {
    stateOf(session) {
      if (definition === undefined) throw new Error('projection not registered')
      let state = definition.init({}, 0)
      for (const event of session.events) state = definition.apply(state, event)
      return state
    },
  }
  return {
    handle,
    get definition() {
      return definition
    },
    register(registered) {
      definition = registered
      return Promise.resolve(handle)
    },
  }
}

function createContext({ registry = createProjectionRegistry(), fiberUid = 1 } = {}) {
  const listeners = []
  const disposers = []
  const warnings = []
  const ctx = {
    sessionProjections: registry,
    fiber: { uid: fiberUid },
    logger: {
      warn: (...args) => {
        warnings.push(args)
      },
    },
    on(event, listener, options) {
      const entry = { event, listener, options, removed: false }
      listeners.push(entry)
      return () => {
        entry.removed = true
        return true
      }
    },
    effect(factory) {
      const disposer = factory()
      if (typeof disposer === 'function') disposers.push(disposer)
      return () => {}
    },
  }
  return { ctx, registry, listeners, disposers, warnings }
}

async function setup(options = {}) {
  const harness = createContext(options)
  await apply(harness.ctx, options.config ?? {}, options.internals ?? { random: () => 0.5 })
  const listener = harness.listeners.find((entry) => entry.event === 'agent/request-error')
  assert.ok(listener, 'agent/request-error listener is registered')
  return { ...harness, listener, handler: listener.listener }
}

function policy(overrides = {}) {
  return {
    mode: 'normal',
    maxRetries: 5,
    retryableCodes: [...DEFAULT_CODES],
    initialDelayMs: 1,
    maxDelayMs: 5,
    jitterRatio: 0,
    ...overrides,
  }
}

function failure(overrides = {}) {
  return { message: DEFAULT_MESSAGE, code: 'PI_AI_ERROR', ...overrides }
}

function makePayload({ session, signal, ...overrides } = {}) {
  return {
    agent: { id: 'session-1', session },
    turn: 1,
    step: 1,
    provider: 'openai',
    failure: failure(),
    retryPolicy: policy(),
    signal: signal ?? new AbortController().signal,
    ...overrides,
  }
}

function makeNext(result = undefined) {
  const calls = []
  const next = async () => {
    calls.push(Date.now())
    return typeof result === 'function' ? result(calls.length) : result
  }
  return { next, calls }
}

function retryEvent(session, { retry, retryId, provider = 'openai', policyKey, turn = 1, step = 1 }) {
  return session.append('llm/retry', {
    retryId,
    turn,
    step,
    provider,
    mode: 'normal',
    policyKey,
    retry,
    maxRetries: 5,
    delayMs: 1,
    failure: failure(),
  })
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('exports host plugin metadata and registers a prepended listener plus host-only projection', async () => {
  assert.equal(name, 'issue-fixes-stream-retry')
  assert.deepEqual(inject, ['sessionProjections'])
  assert.equal(RETRY_PROJECTION_KEY, 'issueFixesRetry')
  assert.equal(RETRY_PROJECTION_STATE_VERSION, 1)

  const harness = await setup()
  const entry = harness.listeners.find((item) => item.event === 'agent/request-error')
  assert.ok(entry)
  assert.deepEqual(entry.options, { prepend: true })
  assert.equal(harness.listeners.length, 1)
  assert.equal(harness.registry.definition.key, RETRY_PROJECTION_KEY)
  assert.equal(harness.registry.definition.stateVersion, RETRY_PROJECTION_STATE_VERSION)
  assert.equal(harness.registry.definition.stateSchema, retryStateSchema)
  assert.equal(typeof harness.registry.definition.init, 'function')
  assert.equal(typeof harness.registry.definition.apply, 'function')
  assert.equal(harness.registry.definition.wire, undefined)
  assert.deepEqual(harness.registry.definition.init({}, 0), {})
})

test('apply rejects when the sessionProjections service is unavailable', async () => {
  const harness = createContext()
  harness.ctx.sessionProjections = undefined
  await assert.rejects(() => apply(harness.ctx), /required the sessionProjections service|requires the sessionProjections service/)
  assert.equal(harness.listeners.length, 0)
})

test('apply awaits projection registration and early recovery waits for the projection reader', async () => {
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const definitionRef = {}
  const handle = { stateOf: () => ({}) }
  const registry = {
    register(definition) {
      definitionRef.definition = definition
      return gate.then(() => handle)
    },
  }
  const harness = createContext({ registry })
  let applied = false
  const applyPromise = apply(harness.ctx, {}, { random: () => 0.5 }).then(() => {
    applied = true
  })
  const listener = harness.listeners.find((entry) => entry.event === 'agent/request-error')
  assert.ok(listener, 'listener is installed before awaiting registration')
  assert.equal(applied, false)

  const session = createSession()
  const next = makeNext()
  const pending = listener.listener(makePayload({ session }), next.next)
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(session.events.length, 0, 'recovery waits for the projection handle')

  release()
  await applyPromise
  assert.equal(applied, true)
  const result = await pending
  assert.deepEqual(result, { kind: 'retry' })
  assert.equal(session.events.length, 2)
})

test('matches the supported stream truncation wordings, WebSocket prefixes, and skips ABORTED', () => {
  assert.equal(matchesStreamInterruption(failure()), true)
  assert.equal(matchesStreamInterruption(failure({ message: 'stream disconnected before completion' })), true)
  assert.equal(matchesStreamInterruption(failure({ message: 'WebSocket stream closed before response.completed' })), true)
  assert.equal(matchesStreamInterruption(failure({ message: 'STREAM CLOSED BEFORE RESPONSE.COMPLETED' })), true)
  assert.equal(matchesStreamInterruption(failure({ message: 'upstream stream closed before a terminal event (last event: response.output_item.done)' })), true)
  assert.equal(matchesStreamInterruption(failure({ message: 'stream closed before a terminal event' })), true)
  assert.equal(matchesStreamInterruption(failure({ message: 'unexpected EOF' })), true)
  assert.equal(matchesStreamInterruption(failure({ message: '  UNEXPECTED EOF  ' })), true)
  assert.equal(matchesStreamInterruption(failure({ message: 'stream ended before message_stop' })), false)
  assert.equal(matchesStreamInterruption(failure({ message: 'cpa API error (500): {"message":"Post \\"https://chatgpt.com/backend-api/codex/responses\\": unexpected EOF","type":"server_error","code":"internal_server_error"}' })), false)
  assert.equal(matchesStreamInterruption(failure({ message: 'unexpected EOF while looking for matching quote' })), false)
  assert.equal(matchesStreamInterruption(failure({ message: 'rate limit exceeded' })), false)
  assert.equal(matchesStreamInterruption(failure({ code: 'ABORTED' })), false)
  assert.equal(matchesStreamInterruption(failure({ message: undefined })), false)
  assert.equal(matchesStreamInterruption(null), false)
  assert.equal(matchesStreamInterruption('stream closed before response.completed'), false)
  assert.equal(STREAM_INTERRUPTION_PATTERN.test('WebSocket stream closed before response.completed'), true)
  assert.equal(STREAM_INTERRUPTION_PATTERN.test('upstream stream closed before a terminal event (last event: response.output_item.done)'), true)
  assert.equal(STREAM_INTERRUPTION_PATTERN.test('unexpected EOF'), true)
})

test('recovers observed upstream terminal-event and unexpected EOF PI_AI_ERROR failures with the provider policy', async () => {
  const messages = [
    'upstream stream closed before a terminal event (last event: response.output_item.done)',
    'unexpected EOF',
  ]
  for (const message of messages) {
    const harness = await setup()
    const session = createSession()
    const next = makeNext()
    const usedFailure = failure({ message })
    const result = await harness.handler(
      makePayload({ session, failure: usedFailure, retryPolicy: policy() }),
      next.next,
    )
    assert.deepEqual(result, { kind: 'retry' }, message)
    assert.equal(next.calls.length, 0, message)
    assert.equal(session.events.length, 2, message)
    assert.equal(session.events[0].type, 'llm/retry', message)
    assert.equal(session.events[0].data.retry, 1, message)
    assert.equal(session.events[0].data.failure.message, message, message)
    assert.equal(session.events[1].type, 'llm/retry-started', message)
  }
})

test('delegates non-matching, aborted, missing-policy, and invalid-policy failures without writing events', async () => {
  const cases = [
    { label: 'non-matching message', failure: failure({ message: 'rate limit exceeded', code: 'RATE_LIMIT' }) },
    { label: 'non-matching code only', failure: failure({ message: 'stream ended before message_stop' }) },
    { label: 'aborted code', failure: failure({ code: 'ABORTED' }) },
    { label: 'missing policy', retryPolicy: undefined },
    { label: 'null policy', retryPolicy: null },
    { label: 'missing backoff fields', retryPolicy: { mode: 'normal', maxRetries: 1, retryableCodes: ['TRANSPORT'] } },
    { label: 'unknown mode', retryPolicy: policy({ mode: 'unknown' }) },
    { label: 'empty retryable codes', retryPolicy: policy({ retryableCodes: [] }) },
    { label: 'non-integer maxRetries', retryPolicy: policy({ maxRetries: 1.5 }) },
    { label: 'negative maxRetries', retryPolicy: policy({ maxRetries: -1 }) },
    { label: 'bad jitter', retryPolicy: policy({ jitterRatio: 2 }) },
    { label: 'initial above max', retryPolicy: policy({ initialDelayMs: 10, maxDelayMs: 5 }) },
  ]
  for (const item of cases) {
    const harness = await setup()
    const session = createSession()
    const next = makeNext({ kind: 'retry' })
    const payload = makePayload({ session, failure: item.failure ?? failure(), retryPolicy: item.retryPolicy })
    if (!('retryPolicy' in item)) payload.retryPolicy = policy()
    const result = await harness.handler(payload, next.next)
    assert.equal(result?.kind, 'retry', item.label)
    assert.equal(next.calls.length, 1, item.label)
    assert.equal(session.events.length, 0, item.label)
  }
})

test('normal mode uses the resolved policy, exact policy key, and strict event shapes', async () => {
  const harness = await setup()
  const session = createSession()
  const next = makeNext()
  const usedPolicy = policy({
    maxRetries: 5,
    retryableCodes: [...DEFAULT_CODES].reverse(),
    initialDelayMs: 1,
    maxDelayMs: 4,
    jitterRatio: 0,
  })
  const usedFailure = failure({ status: 503, requestId: 'req-1' })
  const payload = makePayload({ session, failure: usedFailure, retryPolicy: usedPolicy })
  const result = await harness.handler(payload, next.next)
  assert.deepEqual(result, { kind: 'retry' })
  assert.equal(next.calls.length, 0)

  const expectedKey = JSON.stringify([
    'normal',
    5,
    [...DEFAULT_CODES].sort(),
    1,
    4,
    0,
  ])
  assert.equal(session.events.length, 2)
  const retry = session.events[0]
  const started = session.events[1]
  assert.equal(retry.type, 'llm/retry')
  assert.deepEqual(Object.keys(retry.data).sort(), [
    'delayMs',
    'failure',
    'maxRetries',
    'mode',
    'policyKey',
    'provider',
    'retry',
    'retryId',
    'step',
    'turn',
  ])
  assert.equal(retry.data.mode, 'normal')
  assert.equal(retry.data.policyKey, expectedKey)
  assert.equal(retry.data.provider, 'openai')
  assert.equal(retry.data.turn, 1)
  assert.equal(retry.data.step, 1)
  assert.equal(retry.data.retry, 1)
  assert.equal(retry.data.maxRetries, 5)
  assert.equal(retry.data.delayMs, 1)
  assert.deepEqual(retry.data.failure, usedFailure)
  assert.equal(typeof retry.data.retryId, 'string')
  assert.ok(retry.data.retryId.length > 0)

  assert.equal(started.type, 'llm/retry-started')
  assert.deepEqual(started.data, {
    retryId: retry.data.retryId,
    turn: 1,
    step: 1,
    retry: 1,
  })
})

test('policy keys match the built-in format for default, custom, and always policies', () => {
  const defaultPolicy = {
    mode: 'normal',
    maxRetries: 5,
    retryableCodes: [...DEFAULT_CODES],
    initialDelayMs: 500,
    maxDelayMs: 10000,
    jitterRatio: 0.1,
  }
  assert.equal(
    retryPolicyKey(defaultPolicy),
    JSON.stringify(['normal', 5, [...DEFAULT_CODES].sort(), 500, 10000, 0.1]),
  )
  assert.equal(
    retryPolicyKey({ ...defaultPolicy, retryableCodes: [...DEFAULT_CODES].reverse() }),
    retryPolicyKey(defaultPolicy),
  )
  assert.equal(
    retryPolicyKey({ mode: 'always', initialDelayMs: 250, maxDelayMs: 2000, jitterRatio: 0.25 }),
    JSON.stringify(['always', 250, 2000, 0.25]),
  )
  assert.equal(
    retryStateKey('openai', 'key'),
    JSON.stringify(['openai', 'key']),
  )
  assert.throws(() => retryPolicyKey(null), /retryPolicy must be an object/)
  assert.throws(() => retryPolicyKey({ mode: 'weird' }), /unknown retry policy mode/)
})

test('normal mode eligibility honors default TRANSPORT, PI_AI_ERROR, and custom retryableCodes', async () => {
  const eligible = [
    { label: 'default codes', retryableCodes: [...DEFAULT_CODES] },
    { label: 'TRANSPORT only', retryableCodes: ['TRANSPORT'] },
    { label: 'PI_AI_ERROR only', retryableCodes: ['PI_AI_ERROR'] },
    { label: 'direct failure code', retryableCodes: ['SERVER'], failure: failure({ code: 'SERVER' }) },
  ]
  for (const item of eligible) {
    const harness = await setup()
    const session = createSession()
    const next = makeNext()
    const payload = makePayload({
      session,
      failure: item.failure ?? failure(),
      retryPolicy: policy({ maxRetries: 1, retryableCodes: item.retryableCodes }),
    })
    const result = await harness.handler(payload, next.next)
    assert.deepEqual(result, { kind: 'retry' }, item.label)
    assert.equal(next.calls.length, 0, item.label)
    assert.equal(session.events.length, 2, item.label)
  }

  const ineligible = [
    ['RATE_LIMIT', 'SERVER'],
    ['SERVER', 'RATE_LIMIT'],
  ]
  for (const codes of ineligible) {
    const harness = await setup()
    const session = createSession()
    const next = makeNext({ kind: 'retry' })
    const payload = makePayload({ session, retryPolicy: policy({ retryableCodes: codes }) })
    const result = await harness.handler(payload, next.next)
    assert.deepEqual(result, { kind: 'retry' })
    assert.equal(next.calls.length, 1)
    assert.equal(session.events.length, 0)
  }
})

test('normal mode budget stops at maxRetries and counts prior same-chain events', async () => {
  const harness = await setup()
  const usedPolicy = policy({ maxRetries: 2 })
  const policyKey = retryPolicyKey(usedPolicy)
  const session = createSession()
  retryEvent(session, { retry: 1, retryId: 'chain-id', policyKey })

  const next = makeNext()
  const result1 = await harness.handler(makePayload({ session, retryPolicy: usedPolicy }), next.next)
  assert.deepEqual(result1, { kind: 'retry' })
  assert.equal(next.calls.length, 0)
  const second = session.events.at(-2)
  assert.equal(second.data.retry, 2)
  assert.equal(second.data.retryId, 'chain-id')
  assert.deepEqual(session.events.at(-1).data, {
    retryId: 'chain-id',
    turn: 1,
    step: 1,
    retry: 2,
  })

  const next2 = makeNext({ kind: 'retry' })
  const exhausted = await harness.handler(makePayload({ session, retryPolicy: usedPolicy }), next2.next)
  assert.deepEqual(exhausted, { kind: 'retry' })
  assert.equal(next2.calls.length, 1)
  assert.equal(session.events.length, 3)

  const zeroHarness = await setup()
  const zeroSession = createSession()
  const zeroNext = makeNext({ kind: 'retry' })
  const zeroResult = await zeroHarness.handler(
    makePayload({ session: zeroSession, retryPolicy: policy({ maxRetries: 0 }) }),
    zeroNext.next,
  )
  assert.deepEqual(zeroResult, { kind: 'retry' })
  assert.equal(zeroNext.calls.length, 1)
  assert.equal(zeroSession.events.length, 0)
})

test('retry numbers and retryId continue within a step and reset on step/start and turn/end', async () => {
  const harness = await setup()
  const usedPolicy = policy({ maxRetries: 4 })
  const session = createSession()

  const first = await harness.handler(makePayload({ session, retryPolicy: usedPolicy }), makeNext().next)
  assert.deepEqual(first, { kind: 'retry' })
  const firstEvent = session.events.find((event) => event.type === 'llm/retry')
  assert.equal(firstEvent.data.retry, 1)
  const chainId = firstEvent.data.retryId

  const second = await harness.handler(makePayload({ session, retryPolicy: usedPolicy }), makeNext().next)
  assert.deepEqual(second, { kind: 'retry' })
  const retries = session.events.filter((event) => event.type === 'llm/retry')
  assert.equal(retries.length, 2)
  assert.equal(retries[1].data.retry, 2)
  assert.equal(retries[1].data.retryId, chainId)

  session.append('llm/retry-started', {
    retryId: chainId,
    turn: 1,
    step: 1,
    retry: 2,
  })
  session.append('step/start', { turn: 1, step: 2 })
  const afterStep = await harness.handler(
    makePayload({ session, turn: 1, step: 2, retryPolicy: usedPolicy }),
    makeNext().next,
  )
  assert.deepEqual(afterStep, { kind: 'retry' })
  const postStep = session.events.filter((event) => event.type === 'llm/retry').at(-1)
  assert.equal(postStep.data.retry, 1)
  assert.notEqual(postStep.data.retryId, chainId)
  const secondChainId = postStep.data.retryId

  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const afterTurn = await harness.handler(
    makePayload({ session, turn: 2, step: 1, retryPolicy: usedPolicy }),
    makeNext().next,
  )
  assert.deepEqual(afterTurn, { kind: 'retry' })
  const postTurn = session.events.filter((event) => event.type === 'llm/retry').at(-1)
  assert.equal(postTurn.data.retry, 1)
  assert.notEqual(postTurn.data.retryId, chainId)
  assert.notEqual(postTurn.data.retryId, secondChainId)
})

test('shares the retry chain with events written under the same provider and policy key only', async () => {
  const harness = await setup()
  const usedPolicy = policy({ maxRetries: 3 })
  const policyKey = retryPolicyKey(usedPolicy)
  const session = createSession()
  retryEvent(session, { retry: 4, retryId: 'other-plugin', provider: 'openai', policyKey: 'auto-retry' })
  retryEvent(session, { retry: 1, retryId: 'built-in-id', provider: 'openai', policyKey })

  const result = await harness.handler(makePayload({ session, retryPolicy: usedPolicy }), makeNext().next)
  assert.deepEqual(result, { kind: 'retry' })
  const appended = session.events.slice(2)
  assert.equal(appended.length, 2)
  assert.equal(appended[0].type, 'llm/retry')
  assert.equal(appended[0].data.retry, 2)
  assert.equal(appended[0].data.retryId, 'built-in-id')
  assert.equal(appended[1].type, 'llm/retry-started')

  const next = makeNext()
  const second = await harness.handler(makePayload({ session, retryPolicy: usedPolicy }), next.next)
  assert.deepEqual(second, { kind: 'retry' })
  const lastRetry = session.events.filter((event) => event.type === 'llm/retry').at(-1)
  assert.equal(lastRetry.data.retry, 3)
  assert.equal(lastRetry.data.retryId, 'built-in-id')

  const exhaustedNext = makeNext({ kind: 'retry' })
  const exhausted = await harness.handler(makePayload({ session, retryPolicy: usedPolicy }), exhaustedNext.next)
  assert.deepEqual(exhausted, { kind: 'retry' })
  assert.equal(exhaustedNext.calls.length, 1)
})

test('a changed policy starts an independent retry chain', async () => {
  const harness = await setup()
  const session = createSession()
  const policyA = policy({ maxRetries: 3, retryableCodes: ['TRANSPORT'] })
  const policyB = policy({ maxRetries: 3, retryableCodes: ['PI_AI_ERROR'] })

  await harness.handler(makePayload({ session, retryPolicy: policyA }), makeNext().next)
  const first = session.events.find((event) => event.type === 'llm/retry')

  await harness.handler(makePayload({ session, retryPolicy: policyB }), makeNext().next)
  const retries = session.events.filter((event) => event.type === 'llm/retry')
  assert.equal(retries.length, 2)
  assert.equal(retries[1].data.retry, 1)
  assert.notEqual(retries[1].data.policyKey, first.data.policyKey)
  assert.notEqual(retries[1].data.retryId, first.data.retryId)
})

test('always mode consults downstream first and otherwise retries without an attempt cap', async () => {
  const alwaysPolicy = {
    mode: 'always',
    initialDelayMs: 1,
    maxDelayMs: 2,
    jitterRatio: 0,
  }
  const policyKey = retryPolicyKey(alwaysPolicy)

  const ownHarness = await setup()
  const ownSession = createSession()
  retryEvent(ownSession, { retry: 5, retryId: 'always-id', policyKey })
  const ownNext = makeNext(undefined)
  const ownResult = await ownHarness.handler(
    makePayload({ session: ownSession, retryPolicy: alwaysPolicy }),
    ownNext.next,
  )
  assert.deepEqual(ownResult, { kind: 'retry' })
  assert.equal(ownNext.calls.length, 1)
  const events = ownSession.events.filter((event) => event.type === 'llm/retry')
  assert.equal(events.length, 2)
  const retry = events[1]
  assert.equal(retry.data.mode, 'always')
  assert.equal(retry.data.policyKey, policyKey)
  assert.equal(retry.data.retry, 6)
  assert.equal(retry.data.retryId, 'always-id')
  assert.equal('maxRetries' in retry.data, false)
  assert.deepEqual(Object.keys(retry.data).sort(), [
    'delayMs',
    'failure',
    'mode',
    'policyKey',
    'provider',
    'retry',
    'retryId',
    'step',
    'turn',
  ])

  const downstreamHarness = await setup()
  const downstreamSession = createSession()
  const downstreamDecision = { kind: 'retry' }
  const downstreamNext = makeNext(downstreamDecision)
  const downstreamResult = await downstreamHarness.handler(
    makePayload({ session: downstreamSession, retryPolicy: alwaysPolicy }),
    downstreamNext.next,
  )
  assert.equal(downstreamResult, downstreamDecision)
  assert.equal(downstreamNext.calls.length, 1)
  assert.equal(downstreamSession.events.length, 0)

  const errorHarness = await setup()
  const errorSession = createSession()
  const failingNext = async () => {
    throw new Error('downstream failed')
  }
  const errorResult = await errorHarness.handler(
    makePayload({ session: errorSession, retryPolicy: alwaysPolicy }),
    failingNext,
  )
  assert.deepEqual(errorResult, { kind: 'retry' })
  assert.equal(errorSession.events.length, 2)
  assert.equal(errorSession.events[0].data.mode, 'always')
  assert.equal(errorHarness.warnings.length, 1)
})

test('localDelay follows bounded exponential backoff with symmetric jitter', () => {
  const base = {
    mode: 'normal',
    maxRetries: 5,
    retryableCodes: ['TRANSPORT'],
    initialDelayMs: 100,
    maxDelayMs: 1000,
    jitterRatio: 0.25,
  }
  assert.equal(localDelay(base, 1, () => 0), 75)
  assert.equal(localDelay(base, 1, () => 0.5), 100)
  assert.equal(localDelay(base, 1, () => 1), 125)
  assert.equal(localDelay(base, 2, () => 0.5), 200)
  assert.equal(localDelay(base, 4, () => 0.5), 800)
  assert.equal(localDelay(base, 5, () => 0.5), 1000)
  assert.equal(localDelay(base, 2000, () => 0.5), 1000)
  const clamped = {
    ...base,
    initialDelayMs: 600,
    maxDelayMs: 1000,
    jitterRatio: 1,
  }
  assert.equal(localDelay(clamped, 1, () => 1), 1000)
  assert.equal(localDelay({ ...base, jitterRatio: 0 }, 3, () => 0.99), 400)
  assert.equal(localDelay({ ...base, initialDelayMs: 500, maxDelayMs: 10000, jitterRatio: 0.1 }, 1, () => 0.5), 500)
})

test('retryDelayMs honors in-bounds provider hints and delegates only for over-cap normal hints', () => {
  const normal = {
    mode: 'normal',
    maxRetries: 5,
    retryableCodes: ['TRANSPORT'],
    initialDelayMs: 100,
    maxDelayMs: 1000,
    jitterRatio: 0.2,
  }
  const always = {
    mode: 'always',
    initialDelayMs: 100,
    maxDelayMs: 1000,
    jitterRatio: 0.2,
  }
  assert.equal(retryDelayMs(normal, { providerRetryAfterMs: 50 }, 1, () => 0.5), 50)
  assert.equal(retryDelayMs(normal, { providerRetryAfterMs: 1000 }, 1, () => 0.5), 1000)
  assert.equal(retryDelayMs(normal, { providerRetryAfterMs: 1001 }, 1, () => 0.5), undefined)
  assert.equal(retryDelayMs(normal, { providerRetryAfterMs: 0 }, 1, () => 0.5), 100)
  assert.equal(retryDelayMs(normal, { providerRetryAfterMs: -5 }, 1, () => 0.5), 100)
  assert.equal(retryDelayMs(normal, { providerRetryAfterMs: Number.NaN }, 1, () => 0.5), 100)
  assert.equal(retryDelayMs(normal, { providerRetryAfterMs: Number.POSITIVE_INFINITY }, 1, () => 0.5), 100)
  assert.equal(retryDelayMs(normal, { providerRetryAfterMs: '50' }, 1, () => 0.5), 100)
  assert.equal(retryDelayMs(normal, {}, 1, () => 0.5), 100)
  assert.equal(retryDelayMs(always, { providerRetryAfterMs: 1001 }, 1, () => 0.5), 100)
  assert.equal(retryDelayMs(always, { providerRetryAfterMs: 50 }, 1, () => 0.5), 50)
  assert.equal(retryDelayMs(always, {}, 1, () => 0.5), 100)
})

test('provider delay integration uses in-bounds hints and delegates over-cap normal hints', async () => {
  const harness = await setup({ internals: { random: () => 0.5 } })
  const session = createSession()
  const payload = makePayload({
    session,
    failure: failure({ providerRetryAfterMs: 2 }),
    retryPolicy: policy({ initialDelayMs: 50, maxDelayMs: 100, jitterRatio: 0.2 }),
  })
  const result = await harness.handler(payload, makeNext().next)
  assert.deepEqual(result, { kind: 'retry' })
  assert.equal(session.events[0].data.delayMs, 2)
  assert.equal(session.events[1].type, 'llm/retry-started')

  const overHarness = await setup()
  const overSession = createSession()
  const overNext = makeNext({ kind: 'retry' })
  const overResult = await overHarness.handler(
    makePayload({
      session: overSession,
      failure: failure({ providerRetryAfterMs: 101 }),
      retryPolicy: policy({ initialDelayMs: 50, maxDelayMs: 100 }),
    }),
    overNext.next,
  )
  assert.deepEqual(overResult, { kind: 'retry' })
  assert.equal(overNext.calls.length, 1)
  assert.equal(overSession.events.length, 0)

  const alwaysHarness = await setup({ internals: { random: () => 0.5 } })
  const alwaysSession = createSession()
  const alwaysPolicy = {
    mode: 'always',
    initialDelayMs: 2,
    maxDelayMs: 4,
    jitterRatio: 0.5,
  }
  const alwaysResult = await alwaysHarness.handler(
    makePayload({
      session: alwaysSession,
      failure: failure({ providerRetryAfterMs: 100 }),
      retryPolicy: alwaysPolicy,
    }),
    makeNext(undefined).next,
  )
  assert.deepEqual(alwaysResult, { kind: 'retry' })
  const alwaysRetry = alwaysSession.events.filter((event) => event.type === 'llm/retry')[0]
  assert.equal(alwaysRetry.data.delayMs, 2)
})

test('a pre-aborted request signal suppresses the retry without writing events or calling next', async () => {
  const harness = await setup()
  const session = createSession()
  const next = makeNext({ kind: 'retry' })
  const controller = new AbortController()
  controller.abort()
  const result = await harness.handler(
    makePayload({ session, signal: controller.signal }),
    next.next,
  )
  assert.equal(result, undefined)
  assert.equal(next.calls.length, 0)
  assert.equal(session.events.length, 0)
})

test('aborting during the retry wait leaves only the scheduled event and skips retry-started', async () => {
  let notifyRetry
  const retryWritten = new Promise((resolve) => {
    notifyRetry = resolve
  })
  const session = createSession({
    onAppend(event) {
      if (event.type === 'llm/retry') notifyRetry(event.data)
    },
  })
  const harness = await setup()
  const controller = new AbortController()
  const next = makeNext()
  const pending = harness.handler(
    makePayload({
      session,
      signal: controller.signal,
      retryPolicy: policy({ initialDelayMs: 5000, maxDelayMs: 5000, jitterRatio: 0 }),
    }),
    next.next,
  )
  const scheduled = await retryWritten
  assert.equal(scheduled.delayMs, 5000)
  controller.abort()
  const result = await pending
  assert.equal(result, undefined)
  assert.equal(next.calls.length, 0)
  assert.deepEqual(session.events.map((event) => event.type), ['llm/retry'])
})

test('aborting during always-mode downstream consultation suppresses the fallback retry', async () => {
  let release
  const downstreamGate = new Promise((resolve) => {
    release = resolve
  })
  const harness = await setup()
  const session = createSession()
  const controller = new AbortController()
  const next = async () => {
    await downstreamGate
    return undefined
  }
  const pending = harness.handler(
    makePayload({
      session,
      signal: controller.signal,
      retryPolicy: { mode: 'always', initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 },
    }),
    next,
  )
  await Promise.resolve()
  controller.abort()
  release()
  const result = await pending
  assert.equal(result, undefined)
  assert.equal(session.events.length, 0)
})

test('dispose aborts and drains an active wait without writing retry-started', async () => {
  let notifyRetry
  const retryWritten = new Promise((resolve) => {
    notifyRetry = resolve
  })
  const session = createSession({
    onAppend(event) {
      if (event.type === 'llm/retry') notifyRetry(event.data)
    },
  })
  const harness = await setup()
  const next = makeNext()
  let settled = false
  const pending = harness.handler(
    makePayload({
      session,
      retryPolicy: policy({ initialDelayMs: 5000, maxDelayMs: 5000, jitterRatio: 0 }),
    }),
    next.next,
  )
  pending.then(() => {
    settled = true
  })
  await retryWritten
  assert.equal(harness.disposers.length, 1)
  const disposePromise = harness.disposers[0]()
  assert.equal(harness.listener.removed, true)
  await disposePromise
  assert.equal(settled, true)
  const result = await pending
  assert.equal(result, undefined)
  assert.equal(next.calls.length, 0)
  assert.deepEqual(session.events.map((event) => event.type), ['llm/retry'])
})

test('dispose during always-mode downstream wait drains after downstream settles', async () => {
  let release
  let markStarted
  const downstreamStarted = new Promise((resolve) => {
    markStarted = resolve
  })
  const downstreamGate = new Promise((resolve) => {
    release = resolve
  })
  const harness = await setup()
  const session = createSession()
  const pending = harness.handler(
    makePayload({
      session,
      retryPolicy: { mode: 'always', initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 },
    }),
    async () => {
      markStarted()
      await downstreamGate
      return undefined
    },
  )
  await downstreamStarted
  const disposePromise = harness.disposers[0]()
  let disposed = false
  disposePromise.then(() => {
    disposed = true
  })
  await sleep(5)
  assert.equal(disposed, false, 'dispose waits for active downstream recovery')
  release()
  await disposePromise
  assert.equal(disposed, true)
  const result = await pending
  assert.equal(result, undefined)
  assert.equal(session.events.length, 0)
})

test('retryStateSchema parses plain JSON state and rejects malformed shapes', () => {
  const key = retryStateKey('openai', 'pk')
  assert.deepEqual(retryStateSchema.parse({}), {})
  const input = { [key]: { retry: 2, retryId: 'id-1', extra: true } }
  const parsed = retryStateSchema.parse(input)
  assert.deepEqual(parsed, { [key]: { retry: 2, retryId: 'id-1' } })
  assert.deepEqual(input[key], { retry: 2, retryId: 'id-1', extra: true })
  assert.deepEqual(retryStateSchema.parse({ [key]: { retry: 0, retryId: 'zero' } }), {
    [key]: { retry: 0, retryId: 'zero' },
  })

  const malformed = [
    null,
    undefined,
    [],
    'state',
    1,
    new Date(),
    { [key]: null },
    { [key]: [] },
    { [key]: { retryId: 'id' } },
    { [key]: { retry: 1 } },
    { [key]: { retry: -1, retryId: 'id' } },
    { [key]: { retry: 1.5, retryId: 'id' } },
    { [key]: { retry: Number.NaN, retryId: 'id' } },
    { [key]: { retry: Number.MAX_SAFE_INTEGER + 1, retryId: 'id' } },
    { [key]: { retry: 1, retryId: '' } },
    { [key]: { retry: 1, retryId: 7 } },
  ]
  for (const value of malformed) {
    assert.throws(() => retryStateSchema.parse(value), TypeError)
  }
  assert.throws(() => retryStateSchema.parse({ [key]: { retry: -0, retryId: 'id' } }), TypeError)
})

test('retry projection folds llm/retry chains and resets on step/start and turn/end', () => {
  const projection = createRetryProjection()
  assert.equal(projection.key, RETRY_PROJECTION_KEY)
  assert.equal(projection.stateVersion, RETRY_PROJECTION_STATE_VERSION)
  const initial = projection.init({}, 0)
  assert.deepEqual(initial, {})

  const keyA = retryStateKey('openai', 'policy-a')
  const keyB = retryStateKey('anthropic', 'policy-b')
  const firstEvent = {
    type: 'llm/retry',
    data: {
      retryId: 'id-1',
      provider: 'openai',
      policyKey: 'policy-a',
      retry: 1,
      maxRetries: 5,
      mode: 'normal',
      delayMs: 100,
      turn: 1,
      step: 1,
      failure: failure(),
    },
  }
  const afterFirst = projection.apply(initial, firstEvent)
  assert.notEqual(afterFirst, initial)
  assert.deepEqual(afterFirst, { [keyA]: { retry: 1, retryId: 'id-1' } })
  assert.equal(projection.apply(afterFirst, firstEvent), afterFirst)

  const secondEvent = {
    ...firstEvent,
    data: { ...firstEvent.data, retry: 2 },
  }
  const afterSecond = projection.apply(afterFirst, secondEvent)
  assert.notEqual(afterSecond, afterFirst)
  assert.deepEqual(afterSecond, { [keyA]: { retry: 2, retryId: 'id-1' } })
  assert.deepEqual(afterFirst, { [keyA]: { retry: 1, retryId: 'id-1' } })

  const otherEvent = {
    type: 'llm/retry',
    data: {
      retryId: 'id-2',
      provider: 'anthropic',
      policyKey: 'policy-b',
      retry: 4,
      mode: 'always',
      delayMs: 10,
      turn: 1,
      step: 1,
      failure: failure(),
    },
  }
  const both = projection.apply(afterSecond, otherEvent)
  assert.deepEqual(both, {
    [keyA]: { retry: 2, retryId: 'id-1' },
    [keyB]: { retry: 4, retryId: 'id-2' },
  })

  assert.equal(projection.apply(both, { type: 'llm/retry-started', data: {} }), both)
  assert.equal(projection.apply(both, { type: 'user/message', data: {} }), both)
  assert.equal(projection.apply(both, { type: 'llm/retry', data: null }), both)
  assert.equal(projection.apply(both, { type: 'llm/retry', data: { provider: 'openai' } }), both)
  assert.equal(projection.apply(both, { type: 'llm/retry', data: { provider: 'openai', policyKey: 'policy-a', retry: -1, retryId: 'x' } }), both)

  const afterStep = projection.apply(both, { type: 'step/start', data: { turn: 1, step: 2 } })
  assert.deepEqual(afterStep, {})
  assert.notEqual(afterStep, both)
  const afterTurn = projection.apply(both, { type: 'turn/end', data: { turn: 1 } })
  assert.deepEqual(afterTurn, {})
})
