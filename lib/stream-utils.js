import { constants } from 'node:os'

const SUBPROCESS_CODES = new Set([
  'SUBPROCESS_EXECUTABLE_NOT_FOUND', 'SUBPROCESS_INVALID_ARGV', 'SUBPROCESS_SPAWN_NOT_FOUND',
  'SUBPROCESS_SPAWN_FAILED', 'SUBPROCESS_RUNNER_FAILED', 'SUBPROCESS_RUNNER_IPC_FAILED',
])

export function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function warnOnce(ctx, name) {
  const warned = new Set()
  return (stage, error) => {
    if (warned.has(stage)) return
    warned.add(stage)
    try {
      // DSH wraps spawn errno in cause. Never print arbitrary provider codes or messages.
      const code = [error?.cause?.code, error?.code].find(value => typeof value === 'string'
        && (Object.hasOwn(constants.errno, value) || SUBPROCESS_CODES.has(value)))
      const type = error instanceof TypeError ? 'TypeError' : error instanceof RangeError ? 'RangeError' : 'unexpected error'
      ctx?.logger?.warn?.(`${name}: ${stage} failed (${code ?? type})`)
    } catch {
      // A broken logger must not interrupt a request.
    }
  }
}

export async function* rewriteStream(next, rewrite, warn) {
  for await (const chunk of next()) {
    let output = chunk
    try {
      output = rewrite(chunk)
    } catch (error) {
      warn('llm/stream chunk repair', error)
    }
    yield output
  }
}
