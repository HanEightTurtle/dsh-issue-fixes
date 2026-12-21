/**
 * stream-retry: retry provider streams that close before a terminal event by
 * reusing the failed request's resolved DSH retry policy and the host's
 * durable retry events.
 *
 * DSH 0.3's pi-ai stream classifier does not recognize these stream
 * truncation wordings as transport failures:
 * - `stream disconnected before completion: stream closed before
 *   response.completed` (including its WebSocket-prefixed wording);
 * - `upstream stream closed before a terminal event` (with optional upstream
 *   prefix and last-event suffix); or
 * - a failure message consisting only of `unexpected EOF`.
 * Those failures keep the non-retryable `PI_AI_ERROR` code and the built-in
 * retry executor leaves them terminal. This Host-only plugin listens on the
 * `agent/request-error` waterfall ahead of built-in recovery and
 * `dsh-auto-retry` and, only for a matching non-aborted failure with a
 * resolved `retryPolicy`:
 *
 * - treats the truncated stream as TRANSPORT-eligible in normal mode (the
 *   policy must list TRANSPORT or PI_AI_ERROR, or the concrete failure code);
 * - computes the exact same policy key as built-in retry and records
 *   `llm/retry` / `llm/retry-started` events with the same host payload shapes;
 * - keeps retry numbering and `retryId` continuous through a private Host-only
 *   session projection over `llm/retry` events, resetting at step/start and
 *   turn/end, so its retries and built-in retries in the same provider/policy
 *   chain share one valid session-v4 sequence;
 * - honors provider `providerRetryAfterMs` when within bounds, otherwise uses
 *   the host's bounded exponential backoff with symmetric jitter;
 * - in always mode consults downstream recovery first (matching the built-in
 *   executor) and only falls back to its own unbounded retry when downstream
 *   declines; and
 * - delegates to `next()` for every unmatched failure, missing or invalid
 *   policy, non-retryable code, exhausted normal budget, or over-cap provider
 *   delay in normal mode.
 *
 * Cancellation and plugin disposal abort pending waits without writing
 * `llm/retry-started`; disposal drains active recovery. No tool schema,
 * prompt, session event type, or host package is added or imported.
 */

import { randomUUID } from 'node:crypto'

export const name = 'issue-fixes-stream-retry'
export const inject = ['sessionProjections']

/** Host-only session projection key holding this plugin's retry chain mirror. */
export const RETRY_PROJECTION_KEY = 'issueFixesRetry'

/** Persisted state version for the private retry projection. */
export const RETRY_PROJECTION_STATE_VERSION = 1

/**
 * Provider stream truncation wordings this plugin recovers. The bare
 * `unexpected EOF` alternative is anchored to the whole message so wrapped
 * API errors that merely mention EOF in their body are left to their own
 * classified code and downstream retry path.
 */
export const STREAM_INTERRUPTION_PATTERN = /(?:stream\s+closed\s+before\s+(?:response\.completed|a\s+terminal\s+event)|stream\s+disconnected\s+before\s+completion|^\s*unexpected\s+EOF\s*$)/i

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isPlainObject(value) {
  if (!isRecord(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function isNonNegativeSafeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0)
}

function isAborted(signal) {
  try {
    return signal !== undefined && signal !== null && signal.aborted === true
  } catch {
    return false
  }
}

function fuseSignals(signal, lifetimeSignal) {
  if (!signal || typeof signal !== 'object') return lifetimeSignal
  if (typeof AbortSignal === 'undefined' || typeof AbortSignal.any !== 'function') return lifetimeSignal
  try {
    return AbortSignal.any([signal, lifetimeSignal])
  } catch {
    return lifetimeSignal
  }
}

/**
 * Whether a failed request is one of the stream truncations this plugin
 * recovers. `ABORTED` is never matched.
 * @param {unknown} failure - normalized LlmFailure payload.
 * @returns {boolean} true when the failure wording matches.
 */
export function matchesStreamInterruption(failure) {
  if (!isRecord(failure)) return false
  if (failure.code === 'ABORTED') return false
  return typeof failure.message === 'string' && STREAM_INTERRUPTION_PATTERN.test(failure.message)
}

/**
 * Compute the same policy key as the built-in retry executor so both share one
 * provider/policy retry chain in the session log.
 * @param {object} policy - resolved retry policy.
 * @returns {string} canonical policy key.
 */
export function retryPolicyKey(policy) {
  if (!isRecord(policy)) throw new TypeError('retryPolicy must be an object')
  if (policy.mode === 'always') {
    return JSON.stringify([
      policy.mode,
      policy.initialDelayMs,
      policy.maxDelayMs,
      policy.jitterRatio,
    ])
  }
  if (policy.mode === 'normal') {
    return JSON.stringify([
      policy.mode,
      policy.maxRetries,
      [...policy.retryableCodes].sort(),
      policy.initialDelayMs,
      policy.maxDelayMs,
      policy.jitterRatio,
    ])
  }
  throw new TypeError(`unknown retry policy mode: ${String(policy.mode)}`)
}

/**
 * Build the projection entry key for one provider and policy key.
 * @param {string} provider - provider route name.
 * @param {string} policyKey - canonical retry policy key.
 * @returns {string} JSON object key.
 */
export function retryStateKey(provider, policyKey) {
  return JSON.stringify([provider, policyKey])
}

/**
 * Host-compatible bounded exponential backoff with symmetric jitter.
 * @param {object} policy - resolved retry policy.
 * @param {number} retry - one-based retry attempt number.
 * @param {() => number} random - jitter sample in the zero-to-one range.
 * @returns {number} delay in milliseconds.
 */
export function localDelay(policy, retry, random) {
  const exponent = Math.min(retry - 1, 1024)
  const exponential = Math.min(policy.initialDelayMs * 2 ** exponent, policy.maxDelayMs)
  const jitter = 1 - policy.jitterRatio + 2 * policy.jitterRatio * random()
  return Math.min(exponential * jitter, policy.maxDelayMs)
}

/**
 * Choose the retry delay using the provider hint when valid and within bounds,
 * otherwise local backoff. Returns `undefined` only when normal mode must
 * delegate because the provider hint exceeds `maxDelayMs`.
 * @param {object} policy - resolved retry policy.
 * @param {object} failure - normalized LlmFailure payload.
 * @param {number} retry - one-based retry attempt number.
 * @param {() => number} random - jitter sample.
 * @returns {number | undefined} delay in milliseconds or delegate signal.
 */
export function retryDelayMs(policy, failure, retry, random) {
  const hint = isRecord(failure) ? failure.providerRetryAfterMs : undefined
  if (typeof hint === 'number' && Number.isFinite(hint) && hint > 0) {
    if (hint > policy.maxDelayMs) {
      if (policy.mode === 'normal') return undefined
      return localDelay(policy, retry, random)
    }
    return hint
  }
  return localDelay(policy, retry, random)
}

function isValidRetryPolicy(policy) {
  if (!isRecord(policy)) return false
  const { mode, initialDelayMs, maxDelayMs, jitterRatio } = policy
  if (typeof initialDelayMs !== 'number' || !Number.isFinite(initialDelayMs) || initialDelayMs <= 0) return false
  if (typeof maxDelayMs !== 'number' || !Number.isFinite(maxDelayMs) || maxDelayMs <= 0) return false
  if (initialDelayMs > maxDelayMs) return false
  if (typeof jitterRatio !== 'number' || !Number.isFinite(jitterRatio) || jitterRatio < 0 || jitterRatio > 1) return false
  if (mode === 'always') return true
  if (mode !== 'normal') return false
  if (!Number.isSafeInteger(policy.maxRetries) || policy.maxRetries < 0) return false
  if (!Array.isArray(policy.retryableCodes) || policy.retryableCodes.length === 0) return false
  return policy.retryableCodes.every((code) => typeof code === 'string' && code.length > 0)
}

function isNormalModeEligible(policy, failure) {
  const codes = policy.retryableCodes
  if (typeof failure.code === 'string' && codes.includes(failure.code)) return true
  // A stream truncation mislabeled as PI_AI_ERROR is treated as TRANSPORT for
  // eligibility, matching what the host classifier would have assigned.
  return codes.includes('TRANSPORT') || codes.includes('PI_AI_ERROR')
}

/**
 * Minimal duck-typed schema for persisted projection state. The host calls
 * only `parse(value)` before seeding a fold.
 */
export const retryStateSchema = Object.freeze({
  parse(value) {
    if (!isPlainObject(value)) {
      throw new TypeError('issueFixesRetry projection state must be a plain object')
    }
    const parsed = {}
    for (const [key, entry] of Object.entries(value)) {
      if (!isPlainObject(entry)) {
        throw new TypeError(`issueFixesRetry entry ${JSON.stringify(key)} must be a plain object`)
      }
      if (!isNonNegativeSafeInteger(entry.retry)) {
        throw new TypeError(`issueFixesRetry entry ${JSON.stringify(key)} retry must be a non-negative safe integer`)
      }
      if (typeof entry.retryId !== 'string' || entry.retryId.length === 0) {
        throw new TypeError(`issueFixesRetry entry ${JSON.stringify(key)} retryId must be a non-empty string`)
      }
      parsed[key] = { retry: entry.retry, retryId: entry.retryId }
    }
    return parsed
  },
})

function applyRetryEvent(state, event) {
  if (!isRecord(event)) return state
  if (event.type === 'step/start' || event.type === 'turn/end') return {}
  if (event.type !== 'llm/retry') return state
  const data = event.data
  if (!isRecord(data)) return state
  if (typeof data.provider !== 'string' || data.provider.length === 0) return state
  if (typeof data.policyKey !== 'string' || data.policyKey.length === 0) return state
  if (!isNonNegativeSafeInteger(data.retry)) return state
  if (typeof data.retryId !== 'string' || data.retryId.length === 0) return state
  const key = retryStateKey(data.provider, data.policyKey)
  const entry = isRecord(state) ? state[key] : undefined
  if (entry?.retry === data.retry && entry?.retryId === data.retryId) return state
  return { ...(isRecord(state) ? state : {}), [key]: { retry: data.retry, retryId: data.retryId } }
}

/**
 * Build the Host-only projection definition used to continue the session's
 * retry sequence across plugin activation and built-in retry events.
 * @returns {object} projection definition consumed by `sessionProjections.register`.
 */
export function createRetryProjection() {
  return {
    key: RETRY_PROJECTION_KEY,
    stateVersion: RETRY_PROJECTION_STATE_VERSION,
    stateSchema: retryStateSchema,
    init: () => ({}),
    apply: (state, event) => applyRetryEvent(state, event),
  }
}

function cancellableDelay(delayMs, signal) {
  if (signal.aborted) return Promise.resolve(false)
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve(true)
    }, delayMs)
    function onAbort() {
      clearTimeout(timer)
      resolve(false)
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

async function settleDownstream(next) {
  try {
    return { type: 'decision', decision: await next() }
  } catch (error) {
    return { type: 'error', error }
  }
}

/**
 * Install the prepended `agent/request-error` listener and its Host-only retry
 * projection. Awaiting registration lets early failures wait for the reader.
 * @param {object} ctx - plugin context exposing `sessionProjections`, `on`, and `effect`.
 * @param {object} config - unused; the resolved provider policy owns retry rules.
 * @param {{ random?: () => number }} internals - deterministic jitter hook for tests.
 * @returns {Promise<void>} resolves when the projection registration is ready.
 */
export async function apply(ctx, config = {}, internals = {}) {
  if (!ctx?.sessionProjections || typeof ctx.sessionProjections.register !== 'function') {
    throw new Error('issue-fixes-stream-retry requires the sessionProjections service')
  }
  const random = isRecord(internals) && typeof internals.random === 'function'
    ? internals.random
    : Math.random
  const projectionReady = ctx.sessionProjections.register(createRetryProjection())
  const lifetime = new AbortController()
  const active = new Set()

  function track(operation) {
    const tracked = operation.finally(() => active.delete(tracked))
    active.add(tracked)
    return tracked
  }

  function warn(message, error) {
    try {
      const logger = ctx?.logger
      if (logger && typeof logger.warn === 'function') {
        const detail = error instanceof Error ? error.message : String(error)
        logger.warn(`${message}: ${detail}`)
      }
    } catch {
      // Logging must never break request recovery.
    }
  }

  function pluginInactive() {
    if (lifetime.signal.aborted) return true
    try {
      return ctx?.fiber !== undefined && ctx.fiber.uid === null
    } catch {
      return false
    }
  }

  async function backoff(
    session,
    turn,
    step,
    failure,
    provider,
    policy,
    policyKey,
    retry,
    retryId,
    delayMs,
    signal,
  ) {
    const fusedSignal = fuseSignals(signal, lifetime.signal)
    const eventData = policy.mode === 'normal'
      ? {
        retryId,
        turn,
        step,
        provider,
        mode: policy.mode,
        policyKey,
        retry,
        maxRetries: policy.maxRetries,
        delayMs,
        failure,
      }
      : {
        retryId,
        turn,
        step,
        provider,
        mode: policy.mode,
        policyKey,
        retry,
        delayMs,
        failure,
      }
    session.append('llm/retry', eventData)
    if (!await cancellableDelay(delayMs, fusedSignal)) return undefined
    session.append('llm/retry-started', { retryId, turn, step, retry })
    return { kind: 'retry' }
  }

  async function recover(payload, next) {
    if (!isRecord(payload)) return next()
    const failure = payload.failure
    if (!matchesStreamInterruption(failure)) return next()
    const policy = payload.retryPolicy
    if (policy === undefined || !isValidRetryPolicy(policy)) return next()
    const agent = payload.agent
    const session = isRecord(agent) ? agent.session : undefined
    if (!isRecord(session) || typeof session.append !== 'function') return next()
    const { turn, step, provider } = payload
    if (!isNonNegativeSafeInteger(turn) || !isNonNegativeSafeInteger(step)) return next()
    if (typeof provider !== 'string' || provider.length === 0) return next()

    const handle = await projectionReady
    const signal = payload.signal
    if (isAborted(signal) || pluginInactive()) return undefined
    const fusedSignal = fuseSignals(signal, lifetime.signal)

    if (policy.mode === 'always') {
      // Match the built-in executor: always mode lets downstream recovery own
      // the failure first and only falls back to its own unbounded retry.
      const downstream = await settleDownstream(next)
      if (fusedSignal.aborted || pluginInactive()) return undefined
      if (downstream.type === 'error') {
        warn(`issue-fixes-stream-retry: provider "${provider}" always policy ignored a downstream recovery failure`, downstream.error)
      }
      if (downstream.type === 'decision' && downstream.decision?.kind === 'retry') {
        return downstream.decision
      }
    } else if (!isNormalModeEligible(policy, failure)) {
      return next()
    }

    const policyKey = retryPolicyKey(policy)
    let previous
    try {
      const retryState = handle.stateOf(session)
      if (!isPlainObject(retryState)) throw new TypeError('retry projection state is not an object')
      previous = retryState[retryStateKey(provider, policyKey)]
      if (previous !== undefined) {
        if (!isRecord(previous)
          || !isNonNegativeSafeInteger(previous.retry)
          || typeof previous.retryId !== 'string'
          || previous.retryId.length === 0) {
          throw new TypeError('retry projection entry is malformed')
        }
      }
    } catch (error) {
      if (policy.mode === 'normal') return next()
      warn('issue-fixes-stream-retry: failed to read the retry projection', error)
      return undefined
    }

    const previousRetry = previous?.retry ?? 0
    if (policy.mode === 'normal' && previousRetry >= policy.maxRetries) return next()
    if (!Number.isSafeInteger(previousRetry + 1)) {
      if (policy.mode === 'normal') return next()
      return undefined
    }
    const retry = previousRetry + 1
    const retryId = previous?.retryId ?? randomUUID()
    let delayMs
    try {
      delayMs = retryDelayMs(policy, failure, retry, random)
    } catch (error) {
      if (policy.mode === 'normal') return next()
      warn('issue-fixes-stream-retry: failed to compute the retry delay', error)
      return undefined
    }
    if (delayMs === undefined) return next()
    if (typeof delayMs !== 'number' || !Number.isFinite(delayMs) || delayMs < 0) {
      if (policy.mode === 'normal') return next()
      warn('issue-fixes-stream-retry: computed an invalid retry delay', new Error(String(delayMs)))
      return undefined
    }

    return backoff(session, turn, step, failure, provider, policy, policyKey, retry, retryId, delayMs, signal)
  }

  const disposeListener = ctx.on('agent/request-error', (payload, next) => {
    return track(recover(payload, next))
  }, { prepend: true })

  ctx.effect(() => async () => {
    disposeListener()
    lifetime.abort(new Error('issue-fixes-stream-retry plugin disposed'))
    await Promise.allSettled([...active])
  }, 'issue-fixes-stream-retry: abort and drain active recovery')

  await projectionReady
}
