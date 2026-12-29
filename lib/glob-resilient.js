import { isAbsolute, relative, resolve, sep } from 'node:path'
import { isRecord, warnOnce } from './stream-utils.js'

export const name = 'issue-fixes-glob-resilient'
export const inject = ['tools', 'subprocess', 'workingDirectory']

export const DEFAULT_TIMEOUT_MS = 30_000
const MAX_TIMER_DELAY_MS = 2_147_483_647
const ACTIVE = 2 // Cordis FiberState.ACTIVE (a const enum, not a runtime export).
const VCS_EXCLUDES = ['.git', '.svn', '.hg', '.bzr', '.jj', '.sl']
export const DELEGATE = Symbol('delegate to built-in search')

function errorResult(message, infoName, infoCode) {
  return {
    content: [{ type: 'text', text: `Error: ${message}` }],
    isError: true,
    error: { message, info: { name: infoName, code: infoCode } },
  }
}

function successResult(value) {
  return { isError: false, value, content: [] }
}

function timeoutResult(timeoutMs) {
  return errorResult(`tool call timed out after ${timeoutMs}ms`, 'ToolTimeoutError', 'TOOL_TIMEOUT')
}

function abortedResult(toolName) {
  return errorResult(`${toolName} was aborted before completion (tool timeout or caller cancellation)`, 'SearchError', 'SEARCH_ABORTED')
}

function exclusionPattern(value) {
  return value.startsWith('!') ? value : `!${value}`
}

export function normalizeConfig(config, warn) {
  const source = isRecord(config) ? config : {}
  let { timeoutMs } = source
  if (timeoutMs !== undefined && !(Number.isInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= MAX_TIMER_DELAY_MS)) {
    warn('config timeoutMs', new RangeError('expected a positive integer within the timer range'))
    timeoutMs = undefined
  }
  const patterns = Array.isArray(source.excludes) ? source.excludes : []
  const valid = patterns.filter(value => typeof value === 'string' && !value.includes('\0') && !['', '!'].includes(value.trim()))
  if (source.excludes !== undefined && (patterns !== source.excludes || valid.length !== patterns.length)) {
    warn('config excludes', new TypeError('expected non-empty glob patterns'))
  }
  return { timeoutMs, excludes: [...new Set(valid.map(value => exclusionPattern(value.trim())))] }
}

function parseInput(args) {
  if (!isRecord(args) || typeof args.pattern !== 'string' || args.pattern.trim().length === 0) {
    return { error: errorResult('pattern must be a non-empty string', 'ToolArgsError', 'INVALID_ARGS') }
  }
  if (args.path !== undefined && (typeof args.path !== 'string' || args.path.trim().length === 0)) {
    return { error: errorResult('path must be a non-empty string when given', 'ToolArgsError', 'INVALID_ARGS') }
  }
  return { input: { pattern: args.pattern, ...(args.path === undefined ? {} : { path: args.path }) } }
}

function parseGrepInput(args) {
  if (!isRecord(args) || typeof args.pattern !== 'string' || args.pattern.length === 0) {
    return { error: errorResult('pattern must be a non-empty string', 'ToolArgsError', 'INVALID_ARGS') }
  }
  if (args.path !== undefined && (typeof args.path !== 'string' || args.path.trim().length === 0)) {
    return { error: errorResult('path must be a non-empty string when given', 'ToolArgsError', 'INVALID_ARGS') }
  }
  if (args.include !== undefined && typeof args.include !== 'string') {
    return { error: errorResult('include must be a non-empty glob when given', 'ToolArgsError', 'INVALID_ARGS') }
  }
  const include = args.include === '' ? undefined : args.include
  if (include !== undefined) {
    if (include.trim().length === 0) {
      return { error: errorResult('include must be a non-empty glob when given', 'ToolArgsError', 'INVALID_ARGS') }
    }
    if (include.startsWith('!')) {
      return { error: errorResult('include must be a positive glob filter; negated patterns ("!…") are not supported', 'ToolArgsError', 'INVALID_ARGS') }
    }
    let braceDepth = 0
    for (const char of include) {
      if (char === '{') braceDepth++
      else if (char === '}') braceDepth = Math.max(0, braceDepth - 1)
      else if (char === ',' && braceDepth === 0) {
        return { error: errorResult('include must be one glob, not a comma-separated list (use {a,b} alternation instead)', 'ToolArgsError', 'INVALID_ARGS') }
      }
    }
  }
  return {
    input: {
      pattern: args.pattern,
      ...(args.path === undefined ? {} : { path: args.path }),
      ...(include === undefined ? {} : { include }),
    },
  }
}

// Match the built-in traversal; later exclusions win ripgrep's last-match rule.
export function buildGlobCommand(input, excludes = []) {
  const directories = input.pattern.split('/').slice(0, -1)
  const pruning = []
  if (input.path === undefined && directories.length > 0
    && directories.every(part => /^[\w .-]+$/.test(part) && part !== '.' && part !== '..' && !VCS_EXCLUDES.includes(part))) {
    const directoryGlob = `--glob={${[...new Set(directories)].join(',')}}/`
    if (directoryGlob.length + '--glob=!**'.length + 2 <= 8 * 1024) {
      pruning.push('--glob=!**', directoryGlob)
    }
  }
  const parts = [
    '--files',
    ...pruning,
    `--glob=${input.pattern}`,
    '--sort=modified',
    '--no-ignore',
    '--hidden',
    ...excludes.map(pattern => `--glob=${exclusionPattern(pattern)}`),
    ...VCS_EXCLUDES.flatMap(name => [`--glob=!**/${name}`, `--glob=!**/${name}/**`]),
  ]
  if (input.path !== undefined) parts.push('--', input.path)
  return parts
}

export function buildGrepCommand(input, excludes = []) {
  const parts = ['--json', `--regexp=${input.pattern}`]
  if (input.include !== undefined) parts.push(`--glob=${input.include}`)
  for (const pattern of excludes) parts.push(`--glob=${exclusionPattern(pattern)}`)
  if (input.path !== undefined) parts.push('--', input.path)
  return parts
}

function toWorkdirRelative(path, workdir) {
  if (!isAbsolute(path)) return path
  const rel = relative(workdir, path)
  if (rel.length === 0) return '.'
  if (rel === '..' || rel.startsWith(`..${sep}`)) return path
  return rel
}

function createRgResolver(subprocess, warn) {
  let resolved
  let unavailable = false
  return async function resolve(signal, toolName) {
    if (unavailable) return undefined
    if (resolved !== undefined) return resolved
    try {
      resolved = await subprocess.resolveExecutable('rg', undefined, signal)
      return resolved
    } catch (error) {
      if (signal?.aborted) throw error
      unavailable = true
      warn(`${toolName} ripgrep resolution`, error)
      return undefined
    }
  }
}

// DSH can mount search once per preset. Never borrow a sibling preset's limits.
function searchLimits(ctx, carrier, exec, toolName, guidanceOrder) {
  const { definition, agent } = exec
  if (definition?.name !== toolName || definition.host !== 'bound' || definition.guidance?.order !== guidanceOrder) return
  // PTC programs use registered bindings, not the root's directly callable entries.
  const current = exec.parent ? ctx.tools.registered(toolName, agent) : ctx.tools.get(toolName, agent)
  if (current !== definition) return
  const matches = carrier?.[ctx.constructor.filter]
  if (typeof matches !== 'function') return
  let limits
  for (const runtime of ctx.registry.values()) {
    if (runtime.name !== 'tool-fs-search') continue
    for (const fiber of runtime.fibers) {
      if (fiber.state !== ACTIVE || !matches.call(carrier, fiber.ctx)
        || fiber.ctx.tools.ownLayer()?.tools.get(toolName) !== definition) continue
      const caps = fiber.effectiveConfig
      if (limits || ![caps?.rawOutputMaxBytes, caps?.stderrMaxBytes, caps?.graceMs].every(n => Number.isInteger(n) && n > 0)) return
      limits = caps
    }
  }
  return limits
}

// Anchor on the error suffix: the path itself may contain colons or look like an rg error.
const missing = /^(.+): (?:No such file or directory|The system cannot find the (?:file|path) specified\.?)(?: \(os error [23]\))?$/i
const denied = /^(.+): (?:Permission denied|Operation not permitted|Access is denied\.?)(?: \(os error \d+\))?$/i
const repeatedPath = /^(.+): IO error for operation on \1$/i
const invalidGlob = /^(?:rg: )?error parsing glob '/i
const invalidRegex = /^(?:rg: )?(?:regex parse error|the literal (?:'"\\n"'|"\\n") is not allowed in a regex(?:\r?\n|$))/i

function grepRecordError(detail) {
  return `grep received malformed ripgrep --json output (${detail})`
}

function parseGrepRecord(line) {
  let parsed
  try {
    parsed = JSON.parse(line)
  } catch {
    throw new Error(grepRecordError('a line is not JSON'))
  }
  if (!isRecord(parsed)) throw new Error(grepRecordError('a record is not an object'))
  if (parsed.type !== 'match') return undefined
  if (!isRecord(parsed.data)) throw new Error(grepRecordError('a match record has no data'))
  const data = parsed.data
  const path = isRecord(data.path) ? data.path.text : undefined
  if (typeof path !== 'string') throw new Error(grepRecordError('a match record has no path text'))
  if (typeof data.line_number !== 'number') throw new Error(grepRecordError('a match record has no line number'))
  if (!isRecord(data.lines)) throw new Error(grepRecordError('a match record has no line content'))
  if (typeof data.lines.text === 'string') {
    return { path, lineNumber: data.line_number, line: data.lines.text.replace(/\r?\n$/, '') }
  }
  if (typeof data.lines.bytes === 'string') {
    return { path, lineNumber: data.line_number, line: '(line is not valid UTF-8)' }
  }
  throw new Error(grepRecordError('a match record has neither line text nor bytes'))
}

export function parseGrepMatches(stdout) {
  const matches = []
  for (const line of stdout.split('\n')) {
    if (line.length === 0) continue
    const match = parseGrepRecord(line)
    if (match !== undefined) matches.push(match)
  }
  return matches
}

function classifySearch(toolName, input, workdir, exitCode, stdout, stderr) {
  const root = toWorkdirRelative(input.path ?? '.', workdir)
  let value
  if (toolName === 'grep') {
    try {
      const matches = parseGrepMatches(stdout)
      for (const match of matches) match.path = toWorkdirRelative(match.path, workdir)
      value = { matches }
    } catch (error) {
      return errorResult(error.message, 'SearchError', 'SEARCH_FAILED')
    }
  } else {
    const paths = []
    for (const line of stdout.split('\n')) {
      if (line) paths.push(toWorkdirRelative(line, workdir))
    }
    value = { root, paths }
  }
  if (exitCode === 0 || exitCode === 1) return successResult(value)
  const found = (value.matches ?? value.paths).length > 0
  const target = resolve(workdir, root)
  const diagnosticPath = (pattern, line) => {
    const label = pattern.exec(line)?.[1]
    if (!label) return
    // rg 13 may repeat a literal "rg: …" path without a program prefix.
    const unprefixed = label.replace(/^rg: /i, '')
    if (resolve(workdir, label) === target || resolve(workdir, unprefixed) === target) return target
    return resolve(workdir, repeatedPath.exec(label)?.[1] ?? repeatedPath.exec(unprefixed)?.[1] ?? unprefixed)
  }
  if (exitCode === 2 && !found && diagnosticPath(missing, stderr) === target) {
    return errorResult(`${toolName} path not found: ${input.path ?? '.'}`, 'FsError', 'FS_NOT_FOUND')
  }
  if (invalidGlob.test(stderr) || invalidRegex.test(stderr)) {
    return errorResult(`${toolName} pattern rejected by ripgrep: ${stderr}`, 'SearchError', 'SEARCH_INVALID_PATTERN')
  }
  const childDiagnostic = line => {
    const path = diagnosticPath(denied, line) ?? (toolName === 'grep' ? diagnosticPath(missing, line) : undefined)
    if (!path) return false
    const child = relative(target, path)
    return child !== '' && child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child)
  }
  if (exitCode === 2 && (found || stderr.split(/\r?\n/).every(childDiagnostic))) {
    return successResult({ ...value, incomplete: stderr })
  }
  return errorResult(`${toolName} search failed (exit ${exitCode})${stderr ? `: ${stderr}` : ''}`, 'SearchError', 'SEARCH_FAILED')
}

// Only isolated, empty-stdin probes can invalidate configuration. Caller diagnostics are untrusted.
async function checkExcludes(run, config, warn) {
  const valid = []
  for (const pattern of config.excludes) {
    const probe = await run([`--glob=${pattern}`, '-e', '', '--', '-'])
    if (probe.exitCode === 1) valid.push(pattern)
    else if (probe.exitCode === 2 && (probe.stderr.lossy || invalidGlob.test(probe.stderr.text))) {
      warn('config excludes', new TypeError('ripgrep rejected an exclusion'))
    } else throw new Error('unexpected exclusion probe outcome')
  }
  config.excludes = valid
  config.checked = true
}

async function runSearch(ctx, exec, config, resolveRg, limits, warn, toolName) {
  if (!limits) return DELEGATE
  const { input, error } = toolName === 'grep' ? parseGrepInput(exec.arguments) : parseInput(exec.arguments)
  if (error) return error
  const buildCommand = toolName === 'grep' ? buildGrepCommand : buildGlobCommand
  const { rawOutputMaxBytes, stderrMaxBytes, graceMs } = limits
  const timeoutMs = config.timeoutMs ?? exec.definition.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const deadline = new AbortController()
  const signal = AbortSignal.any([exec.signal, deadline.signal])
  const timer = setTimeout(() => deadline.abort(), Math.min(timeoutMs, MAX_TIMER_DELAY_MS))
  let stage = 'resolution'
  try {
    signal.throwIfAborted()
    const rg = await resolveRg(signal, toolName)
    signal.throwIfAborted()
    if (rg === undefined) return DELEGATE
    stage = 'working directory'
    const workdir = exec.agent === undefined ? process.cwd() : await ctx.workingDirectory.ensure(exec.agent, signal)
    const run = async args => {
      signal.throwIfAborted()
      stage = 'spawn'
      const handle = ctx.subprocess.spawn({
        argv: [rg, '--no-config', ...args],
        cwd: workdir,
        stdio: {
          stdin: 'ignore',
          stdout: { maxBytes: rawOutputMaxBytes },
          stderr: { maxBytes: stderrMaxBytes },
        },
        graceMs,
        signal,
      })
      stage = 'completion'
      const outcome = await handle.done
      signal.throwIfAborted()
      if (outcome.signal !== null || outcome.exitCode === null) {
        throw new Error('ripgrep terminated without an exit code')
      }
      stage = 'output'
      return { exitCode: outcome.exitCode, stdout: handle.collected.stdout.readFrom(0), stderr: handle.collected.stderr.readFrom(0) }
    }
    const excludes = config.excludes
    let result = await run(buildCommand(input, excludes))
    if (excludes.length && result.exitCode === 2 && !result.stdout.text && !result.stdout.lossy
      && (result.stderr.lossy || invalidGlob.test(result.stderr.text))) {
      if (!config.checked) await checkExcludes(run, config, warn)
      if (config.excludes.length !== excludes.length) result = await run(buildCommand(input, config.excludes))
    }
    const { exitCode, stdout, stderr } = result
    if (stdout.lossy || Buffer.byteLength(stdout.text) > rawOutputMaxBytes) {
      const hint = toolName === 'grep' ? 'narrow pattern, path, or include and retry' : 'narrow pattern or path and retry'
      return errorResult(`${toolName} exceeded the ${rawOutputMaxBytes}-byte cap; ${hint}`, 'SearchError', 'SEARCH_RAW_OUTPUT_OVERFLOW')
    }
    // DSH's bundled rg may support newer syntax, but cannot enforce our timeout or exclusions.
    if (toolName === 'grep' && config.timeoutMs === undefined && !excludes.length && exitCode === 2
      && !stdout.text && !stderr.lossy && /^(?:rg: )?regex parse error:\r?\n/.test(stderr.text)) return DELEGATE
    return classifySearch(toolName, input, workdir, exitCode, stdout.text, stderr.text.trimEnd() + (stderr.lossy ? ' [stderr truncated]' : ''))
  } catch (error) {
    if (signal.aborted) {
      return signal.reason === deadline.signal.reason ? timeoutResult(timeoutMs) : abortedResult(toolName)
    }
    warn(`${toolName} ripgrep ${stage}`, error)
    if (stage === 'working directory' || stage === 'resolution') throw error
    return errorResult(`${toolName} search command failed during ${stage}`, 'SearchError', 'SEARCH_FAILED')
  } finally {
    clearTimeout(timer)
  }
}

export async function runGlob(ctx, exec, config, resolveRg, limits, warn) {
  return runSearch(ctx, exec, config, resolveRg, limits, warn, 'glob')
}

export async function runGrep(ctx, exec, config, resolveRg, limits, warn) {
  return runSearch(ctx, exec, config, resolveRg, limits, warn, 'grep')
}

export function apply(ctx, config = {}) {
  const warn = warnOnce(ctx, name)
  const normalized = normalizeConfig(config, warn)
  const resolveRg = createRgResolver(ctx.subprocess, warn)
  // shortcut: local glob/grep calls bypass inner tools/execute wrappers (for example the session checkpoint flush); both are read-only, revisit if another wrapper must observe them.
  return ctx.on('tools/execute', async function (exec, next) {
    if (!isRecord(exec) || exec.host !== undefined || (exec.name !== 'glob' && exec.name !== 'grep')) return next()
    let limits
    try {
      limits = searchLimits(ctx, this, exec, exec.name, exec.name === 'glob' ? 'TOOL_GLOB' : 'TOOL_GREP')
    } catch (error) {
      warn(`${exec.name} search contract`, error)
    }
    const result = await runSearch(ctx, exec, normalized, resolveRg, limits, warn, exec.name)
    return result === DELEGATE ? next() : result
  }, { prepend: true })
}
