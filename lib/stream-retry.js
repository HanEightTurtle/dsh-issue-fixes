import { isRecord, rewriteStream, warnOnce } from './stream-utils.js'

export const name = 'issue-fixes-stream-retry'
export const inject = ['llm']

/**
 * Confirmed stream truncation wordings this plugin reclassifies. Matching is
 * case-insensitive and allows whitespace between words, so provider prefixes
 * such as `upstream ` or `WebSocket ` and suffixes such as `(last event: …)`
 * still match for the named truncation phrases. The bare `unexpected EOF`
 * alternative is anchored to the whole message so unrelated API error bodies
 * that merely mention EOF are not reclassified.
 */
export const STREAM_INTERRUPTION_PATTERN = /(?:stream\s+closed\s+before\s+(?:response\.completed|a\s+terminal\s+event)|stream\s+disconnected\s+before\s+completion|^\s*unexpected\s+EOF\s*$)/i

/** Confirmed server-overload wording that DSH leaves as `PI_AI_ERROR`. */
export const SERVER_OVERLOAD_PATTERN = /(?:^|[^a-z0-9])overloaded(?:[^a-z0-9]|$)/i

// SDKs sometimes supply the status only in the error prefix. A quoted body is not a status.
const CLIENT_ERROR_PREFIX = /^\s*(?:(?:HTTP(?:\/[\d.]+)?\s+)?4\d\d\b|(?:\S+\s+)?API error \(4\d\d\))/i

function matches(failure, pattern) {
  if (!isRecord(failure) || failure.code === 'ABORTED' || typeof failure.message !== 'string') return false
  const clientError = failure.status === undefined
    ? CLIENT_ERROR_PREFIX.test(failure.message) : failure.status >= 400 && failure.status < 500
  return !clientError && pattern.test(failure.message)
}

export function matchesStreamInterruption(failure) {
  return matches(failure, STREAM_INTERRUPTION_PATTERN)
}

export function matchesServerOverload(failure) {
  return matches(failure, SERVER_OVERLOAD_PATTERN)
}

function resolveFailureCode(failure) {
  if (failure.code !== 'PI_AI_ERROR') return failure.code
  if (matchesStreamInterruption(failure)) return 'TRANSPORT'
  if (matchesServerOverload(failure)) return 'SERVER'
  return failure.code
}

function applyRetryPolicy(failure, policy) {
  if (!isRecord(failure) || failure.code === 'ABORTED' || !isRecord(policy) || policy.mode !== 'normal') return failure
  if (!Array.isArray(policy.retryableCodes) || !policy.retryableCodes.includes(failure.code)) return failure
  if (Number.isFinite(policy.maxRetries) && policy.maxRetries <= 0) return failure
  const { maxDelayMs } = policy
  if (!Number.isFinite(maxDelayMs) || maxDelayMs <= 0) return failure
  const delay = failure.providerRetryAfterMs
  if (!Number.isFinite(delay) || delay <= maxDelayMs) return failure
  // shortcut: over-limit provider delays fall back to local backoff instead of
  // waiting the requested delay; raise retryPolicy.backoff.maxDelayMs if needed.
  const { providerRetryAfterMs, ...rest } = failure
  return rest
}

export function rewriteChunk(chunk, retryPolicy) {
  if (!isRecord(chunk) || chunk.type !== 'finish') return chunk
  const reason = chunk.reason
  if (!isRecord(reason) || reason.kind !== 'error') return chunk
  const failure = reason.failure
  if (!isRecord(failure)) return chunk
  const code = resolveFailureCode(failure)
  const classified = code === failure.code ? failure : { ...failure, code }
  const nextFailure = applyRetryPolicy(classified, retryPolicy)
  if (nextFailure === failure) return chunk
  return { ...chunk, reason: { ...reason, failure: nextFailure } }
}

function directStreamPolicy(ctx, options, warn) {
  try {
    if (!isRecord(options) || typeof options.provider !== 'string') return
    // shortcut: frozen loop-shaped direct calls keep Retry-After until DSH exposes the loop marker on ctx.
    if (Object.isFrozen(options) && 'toolHistory' in options && 'sessionId' in options && 'signal' in options) return
    return ctx?.llm?.providerRetryPolicy?.(options.provider)
  } catch (error) {
    warn('providerRetryPolicy lookup', error)
  }
}

export function createStreamWrapper(ctx) {
  const warn = warnOnce(ctx, name)
  return (options, next) => {
    const policy = directStreamPolicy(ctx, options, warn)
    return rewriteStream(next, chunk => rewriteChunk(chunk, policy), warn)
  }
}

export function apply(ctx) {
  const warn = warnOnce(ctx, name)
  const offStream = ctx.on('llm/stream', createStreamWrapper(ctx), { global: true })
  // Only this waterfall carries the retry policy captured when the agent prepared the call.
  const offError = ctx.on('agent/request-error', async (payload, next) => {
    let original, adjusted
    try {
      original = payload.failure
      adjusted = applyRetryPolicy(original, payload.retryPolicy)
      if (adjusted !== original) payload.failure = adjusted
    } catch (error) {
      warn('agent/request-error delay repair', error)
      return next()
    }
    if (adjusted === original) return next()
    try {
      return await next()
    } finally {
      try {
        if (payload.failure === adjusted) payload.failure = original
      } catch (error) {
        warn('agent/request-error failure restore', error)
      }
    }
  }, { global: true, prepend: true })
  return () => {
    offError()
    offStream()
  }
}
