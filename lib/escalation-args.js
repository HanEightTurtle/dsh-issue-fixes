/**
 * escalation-args: fix model-authored sandbox escalation arguments before the
 * assistant message is assembled.
 *
 * DSH 0.3 tools (`bash`, `edit`, `write`, `apply_patch`) reject a blank
 * `justification` with `invalid justification: expected a non-empty sentence`.
 * Models often send `sandbox_permissions` + `justification: ""` even when the
 * session already runs in that mode or a wider one, where no approval is
 * needed at all. This Host-only plugin wraps the `llm/stream` waterfall and
 * rewrites only `block-end` tool-call blocks:
 *
 * - requested mode known and not strictly wider than the session's effective
 *   mode (equal or weaker): remove both `sandbox_permissions` and
 *   `justification`;
 * - requested mode strictly wider (or the effective mode/requested mode cannot
 *   be resolved): keep `sandbox_permissions` and fill a non-empty sentence when
 *   `justification` is missing or blank;
 * - orphan `justification` without `sandbox_permissions`: remove it.
 *
 * Tool schemas, prompts, request options and other chunks are never touched.
 * Every input object is treated as immutable; changed blocks/chunks are new
 * objects. All failures are fail-open and yield the original chunk.
 */

export const name = 'issue-fixes-escalation-args'
export const inject = ['llm']

/** Default tool names whose escalation arguments are normalized. */
export const DEFAULT_TOOLS = Object.freeze(['bash', 'edit', 'write', 'apply_patch'])

/** Sandbox widening ladder; a lower rank is weaker. */
export const SANDBOX_MODE_RANK = Object.freeze({
  'read-only': 0,
  'workspace-write': 1,
  'danger-full-access': 2,
})

const FALLBACK_JUSTIFICATION = 'This operation needs the requested sandbox access to complete the task.'
const MAX_REASON_DETAIL = 160

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0
}

function rankOf(mode) {
  return typeof mode === 'string' && Object.prototype.hasOwnProperty.call(SANDBOX_MODE_RANK, mode)
    ? SANDBOX_MODE_RANK[mode]
    : undefined
}

function singleLine(value) {
  if (typeof value !== 'string') return ''
  const compact = value.replace(/\s+/g, ' ').trim()
  if (compact.length === 0) return ''
  if (compact.length <= MAX_REASON_DETAIL) return compact
  return compact.slice(0, MAX_REASON_DETAIL - 1).trimEnd() + '…'
}

function sentence(value) {
  if (value.length === 0) return ''
  return /[.!?。！？]$/.test(value) ? value : value + '.'
}

function firstPatchPath(input) {
  if (typeof input !== 'string') return ''
  for (const line of input.split(/\r?\n/)) {
    let match = /^\*\*\* (?:Add|Update|Delete) File:\s*(.+?)\s*$/.exec(line)
    if (match) return singleLine(match[1])
    match = /^\*\*\* Move to:\s*(.+?)\s*$/.exec(line)
    if (match) return singleLine(match[1])
    match = /^\+\+\+\s+(?:b\/)?(.+?)\s*$/.exec(line)
    if (match && match[1] !== '/dev/null') return singleLine(match[1])
  }
  return ''
}

/**
 * Build a deterministic one-sentence justification from the tool arguments.
 * It is only used when the model supplied a blank or missing justification.
 * @param {string} toolName - tool name.
 * @param {Record<string, unknown>} args - parsed tool arguments.
 * @returns {string} a non-empty sentence.
 */
export function buildJustification(toolName, args) {
  const value = isRecord(args) ? args : {}
  if (toolName === 'bash') {
    const description = singleLine(value.description)
    if (description.length > 0) {
      return `Need wider sandbox access to run this command: ${sentence(description)}`
    }
    return 'Need wider sandbox access to run the requested command.'
  }
  if (toolName === 'edit' || toolName === 'write') {
    const path = singleLine(value.file_path) || singleLine(value.path)
    if (path.length > 0) return `Need wider sandbox access to modify ${path}.`
    return `Need wider sandbox access to ${toolName} the requested file.`
  }
  if (toolName === 'apply_patch') {
    const path = firstPatchPath(value.input)
    if (path.length > 0) return `Need wider sandbox access to apply changes to ${path}.`
    return 'Need wider sandbox access to apply the requested patch.'
  }
  const tool = singleLine(toolName)
  return tool.length > 0
    ? `Need wider sandbox access to run ${tool}.`
    : FALLBACK_JUSTIFICATION
}

/**
 * Resolve the configured target tool names. An absent, non-array or empty
 * `config.tools` falls back to {@link DEFAULT_TOOLS}.
 * @param {unknown} config - plugin configuration.
 * @returns {readonly string[]} normalized, non-empty, deduplicated tool names.
 */
export function resolveTools(config) {
  const raw = isRecord(config) ? config.tools : undefined
  if (Array.isArray(raw)) {
    const tools = []
    for (const item of raw) {
      if (typeof item !== 'string') continue
      const trimmed = item.trim()
      if (trimmed.length > 0 && !tools.includes(trimmed)) tools.push(trimmed)
    }
    if (tools.length > 0) return Object.freeze(tools)
  }
  return DEFAULT_TOOLS
}

function service(ctx, key) {
  if (ctx && typeof ctx.get === 'function') {
    try {
      return ctx.get(key)
    } catch {
      // fall through to direct property access for lightweight test doubles
    }
  }
  try {
    return ctx?.[key]
  } catch {
    return undefined
  }
}

/**
 * Resolve the effective sandbox mode for the request's session. Returns
 * `undefined` whenever the session, agent, policy or mode cannot be read
 * safely; callers must fail safe and preserve escalation requests in that case.
 * @param {object} ctx - plugin context exposing `agents` and `sandboxPolicy`.
 * @param {object} options - model request options.
 * @returns {string | undefined} a known sandbox mode or undefined.
 */
export function resolveEffectiveMode(ctx, options) {
  try {
    const sessionId = isRecord(options) ? options.sessionId : undefined
    if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined
    const agents = service(ctx, 'agents')
    const agent = agents && typeof agents.get === 'function' ? agents.get(sessionId) : undefined
    const session = agent?.session
    if (!session) return undefined
    const policy = service(ctx, 'sandboxPolicy')
    if (!policy || typeof policy.resolve !== 'function') return undefined
    const mode = policy.resolve({ session })?.mode
    return rankOf(mode) === undefined ? undefined : mode
  } catch {
    return undefined
  }
}

/**
 * Normalize escalation fields in one parsed tool-arguments object. Returns the
 * same object reference when nothing needs changing; otherwise returns a new
 * object without mutating the input.
 * @param {Record<string, unknown>} args - parsed arguments object.
 * @param {string} toolName - tool name used to build fallback justification.
 * @param {string | undefined} effectiveMode - resolved session sandbox mode.
 * @returns {Record<string, unknown>} original or updated arguments object.
 */
export function rewriteArguments(args, toolName, effectiveMode) {
  if (!isRecord(args)) return args
  const hasSandbox = Object.prototype.hasOwnProperty.call(args, 'sandbox_permissions')
  const hasJustification = Object.prototype.hasOwnProperty.call(args, 'justification')

  if (!hasSandbox) {
    if (!hasJustification) return args
    const copy = { ...args }
    delete copy.justification
    return copy
  }

  const requestedMode = typeof args.sandbox_permissions === 'string' ? args.sandbox_permissions : undefined
  const requestedRank = rankOf(requestedMode)
  const effectiveRank = rankOf(effectiveMode)
  if (requestedRank !== undefined && effectiveRank !== undefined && requestedRank <= effectiveRank) {
    const copy = { ...args }
    delete copy.sandbox_permissions
    delete copy.justification
    return copy
  }

  if (isNonEmptyString(args.justification)) return args
  const copy = { ...args }
  copy.justification = buildJustification(toolName, args)
  return copy
}

/**
 * Normalize one `tool-call` block. Returns the original block when the tool is
 * not targeted, arguments are not a JSON object, or no change is needed.
 * @param {object} ctx - plugin context used for mode resolution.
 * @param {object} options - model request options.
 * @param {object} block - tool-call block from a `block-end` chunk.
 * @param {Set<string>} tools - target tool names.
 * @returns {object} original or new block.
 */
export function rewriteToolCallBlock(ctx, options, block, tools) {
  if (!isRecord(block) || block.type !== 'tool-call') return block
  if (typeof block.name !== 'string' || !tools.has(block.name)) return block
  if (typeof block.arguments !== 'string') return block
  let parsed
  try {
    parsed = JSON.parse(block.arguments)
  } catch {
    return block
  }
  if (!isRecord(parsed)) return block
  if (!Object.prototype.hasOwnProperty.call(parsed, 'sandbox_permissions')
    && !Object.prototype.hasOwnProperty.call(parsed, 'justification')) return block
  const effectiveMode = resolveEffectiveMode(ctx, options)
  const rewritten = rewriteArguments(parsed, block.name, effectiveMode)
  if (rewritten === parsed) return block
  let serialized
  try {
    serialized = JSON.stringify(rewritten)
  } catch {
    return block
  }
  if (typeof serialized !== 'string' || serialized === block.arguments) return block
  return { ...block, arguments: serialized }
}

/**
 * Rewrite one stream chunk, touching only `block-end` tool-call chunks for
 * targeted tools. Other chunks are returned by identity.
 * @param {object} ctx - plugin context used for mode resolution.
 * @param {object} options - model request options.
 * @param {object} chunk - stream chunk.
 * @param {Set<string>} tools - target tool names.
 * @returns {object} original or new chunk.
 */
export function rewriteChunk(ctx, options, chunk, tools) {
  if (!isRecord(chunk) || chunk.type !== 'block-end') return chunk
  if (!isRecord(chunk.block) || chunk.block.type !== 'tool-call') return chunk
  if (typeof chunk.block.name !== 'string' || !tools.has(chunk.block.name)) return chunk
  const block = rewriteToolCallBlock(ctx, options, chunk.block, tools)
  if (block === chunk.block) return chunk
  return { ...chunk, block }
}

/**
 * Wrap an `llm/stream` waterfall listener body. The downstream stream is only
 * requested when iteration starts; its chunks and errors pass through in order.
 * @param {object} ctx - plugin context.
 * @param {Set<string>} tools - target tool names.
 * @returns {(options: object, next: () => AsyncIterable<object>) => AsyncIterable<object>} waterfall listener.
 */
export function createStreamWrapper(ctx, tools) {
  return function wrapStream(options, next) {
    return (async function* stream() {
      for await (const chunk of next()) {
        let output = chunk
        try {
          output = rewriteChunk(ctx, options, chunk, tools)
        } catch {
          output = chunk
        }
        yield output
      }
    })()
  }
}

/**
 * Install the `llm/stream` waterfall listener.
 * @param {object} ctx - plugin context.
 * @param {{ tools?: string[] }} config - optional target tool name overrides.
 * @returns {unknown} the listener disposer returned by `ctx.on`.
 */
export function apply(ctx, config = {}) {
  const tools = new Set(resolveTools(config))
  return ctx.on('llm/stream', createStreamWrapper(ctx, tools), { global: true })
}
