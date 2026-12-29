import { isRecord, rewriteStream, warnOnce } from './stream-utils.js'

export const name = 'issue-fixes-escalation-args'
export const inject = ['llm']

const FALLBACK_JUSTIFICATION = 'This operation needs the requested sandbox access to complete the task.'
const MAX_REASON_DETAIL = 160
const ESCALATION_TOOLS = new Set(['bash', 'pwsh', 'run_code', 'edit', 'write', 'apply_patch'])

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0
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
 * It is only used when the model supplied a missing or blank justification.
 * @param {string} toolName - tool name.
 * @param {Record<string, unknown>} args - parsed tool arguments.
 * @returns {string} a non-empty sentence.
 */
export function buildJustification(toolName, args) {
  const value = isRecord(args) ? args : {}
  if (toolName === 'bash' || toolName === 'pwsh' || toolName === 'run_code') {
    const subject = toolName === 'run_code' ? 'program' : 'command'
    const description = singleLine(value.description)
    if (description.length > 0) {
      return `Need wider sandbox access to run this ${subject}: ${sentence(description)}`
    }
    return `Need wider sandbox access to run the requested ${subject}.`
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

export function rewriteArguments(args, toolName, tools) {
  if (!isRecord(args) || !ESCALATION_TOOLS.has(toolName) || !Array.isArray(tools)) return args
  const hasSandbox = Object.hasOwn(args, 'sandbox_permissions')
  if (!hasSandbox && !Object.hasOwn(args, 'justification')) return args
  if (hasSandbox && isNonEmptyString(args.justification)) return args

  // Names can be shadowed. Only repair the optional pair advertised by DSH's sandbox.
  const schema = tools.find(tool => tool?.name === toolName)?.parameters
  const fields = schema?.properties
  const modes = fields?.sandbox_permissions?.enum
  if (fields?.sandbox_permissions?.type !== 'string' || fields.justification?.type !== 'string'
    || !Array.isArray(modes) || modes.length === 0
    || !modes.every(mode => mode === 'workspace-write' || mode === 'danger-full-access')
    || schema.required?.includes('justification') || schema.required?.includes('sandbox_permissions')
    || (hasSandbox && !modes.includes(args.sandbox_permissions))) return args
  if (hasSandbox) return { ...args, justification: buildJustification(toolName, args) }
  const { justification, ...rest } = args
  return rest
}

export function rewriteToolCallBlock(block, tools, warn) {
  if (!isRecord(block) || block.type !== 'tool-call') return block
  if (typeof block.name !== 'string' || block.name.length === 0) return block
  const text = block.arguments
  if (typeof text !== 'string') return block
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return block
  }
  const rewritten = rewriteArguments(parsed, block.name, tools)
  if (rewritten === parsed) return block
  try {
    return { ...block, arguments: JSON.stringify(rewritten) }
  } catch (error) {
    warn?.('llm/stream tool-call serialization', error)
    return block
  }
}

export function rewriteChunk(chunk, tools, warn) {
  if (!isRecord(chunk) || chunk.type !== 'block-end') return chunk
  const block = rewriteToolCallBlock(chunk.block, tools, warn)
  if (block === chunk.block) return chunk
  return { ...chunk, block }
}

export function createStreamWrapper(ctx) {
  const warn = warnOnce(ctx, name)
  return (options, next) => rewriteStream(next, chunk => rewriteChunk(chunk, options?.tools, warn), warn)
}

export function apply(ctx) {
  return ctx.on('llm/stream', createStreamWrapper(ctx), { global: true })
}
