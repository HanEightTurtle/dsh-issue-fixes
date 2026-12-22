export function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function warnOnce(ctx, name) {
  const warned = new Set()
  return (stage, error) => {
    if (warned.has(stage)) return
    warned.add(stage)
    try {
      const type = error instanceof TypeError ? 'TypeError' : error instanceof RangeError ? 'RangeError' : 'unexpected error'
      ctx?.logger?.warn?.(`${name}: ${stage} failed (${type})`)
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
