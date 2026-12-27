import { isAbsolute, relative, resolve, sep } from 'node:path'
import { isRecord, warnOnce } from './stream-utils.js'

export const name = 'issue-fixes-glob-resilient'
export const inject = ['tools', 'subprocess', 'workingDirectory']

export const DEFAULT_TIMEOUT_MS = 30_000
const MAX_TIMER_DELAY_MS = 2_147_483_647
const ACTIVE = 2 // Cordis FiberState.ACTIVE (a const enum, not a runtime export).
const VCS_EXCLUDES = ['.git', '.svn', '.hg', '.bzr', '.jj', '.sl']
export const DELEGATE = Symbol('delegate to built-in glob')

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

function abortedResult() {
  return errorResult('glob was aborted before completion (tool timeout or caller cancellation)', 'SearchError', 'SEARCH_ABORTED')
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
  return async function resolve(signal) {
    if (unavailable) return undefined
    if (resolved !== undefined) return resolved
    try {
      resolved = await subprocess.resolveExecutable('rg', undefined, signal)
      return resolved
    } catch (error) {
      if (signal?.aborted) throw error
      unavailable = true
      warn('ripgrep resolution', error)
      return undefined
    }
  }
}

// DSH can mount search once per preset. Never borrow a sibling preset's limits.
function searchLimits(ctx, carrier, exec) {
  const { definition, agent } = exec
  if (definition?.name !== 'glob' || definition.host !== 'bound' || definition.guidance?.order !== 'TOOL_GLOB') return
  // PTC programs use registered bindings, not the root's directly callable entries.
  const current = exec.parent ? ctx.tools.registered('glob', agent) : ctx.tools.get('glob', agent)
  if (current !== definition) return
  const matches = carrier?.[ctx.constructor.filter]
  if (typeof matches !== 'function') return
  let limits
  for (const runtime of ctx.registry.values()) {
    if (runtime.name !== 'tool-fs-search') continue
    for (const fiber of runtime.fibers) {
      if (fiber.state !== ACTIVE || !matches.call(carrier, fiber.ctx)
        || fiber.ctx.tools.ownLayer()?.tools.get('glob') !== definition) continue
      const caps = fiber.effectiveConfig
      if (limits || ![caps?.rawOutputMaxBytes, caps?.stderrMaxBytes, caps?.graceMs].every(n => Number.isInteger(n) && n > 0)) return
      limits = caps
    }
  }
  return limits
}

// Anchor on the error suffix: the path itself may contain colons or look like an rg error.
const missing = /^(?:rg: )?(.+?)(?:: IO error for operation on \1)?: (?:No such file or directory|The system cannot find the (?:file|path) specified\.?)(?: \(os error [23]\))?$/i
const denied = /^(?:rg: )?(.+?)(?:: IO error for operation on \1)?: (?:Permission denied|Operation not permitted|Access is denied\.?)(?: \(os error \d+\))?$/i
const invalidGlob = /^(?:rg: )?(?:regex parse error|error parsing glob ')/i

function classifySearch(input, workdir, exitCode, stdout, stderr) {
  const root = toWorkdirRelative(input.path ?? '.', workdir)
  const paths = []
  for (const line of stdout.split('\n')) {
    if (line) paths.push(toWorkdirRelative(line, workdir))
  }
  if (exitCode === 0 || exitCode === 1) return successResult({ root, paths })
  const target = resolve(workdir, root)
  const absent = missing.exec(stderr)
  if (exitCode === 2 && !paths.length && absent && resolve(workdir, absent[1]) === target) {
    return errorResult(`glob path not found: ${input.path ?? '.'}`, 'FsError', 'FS_NOT_FOUND')
  }
  if (invalidGlob.test(stderr)) {
    return errorResult(`glob pattern rejected by ripgrep: ${stderr}`, 'SearchError', 'SEARCH_INVALID_PATTERN')
  }
  const deniedChild = line => {
    const match = denied.exec(line)
    if (!match) return false
    const child = relative(target, resolve(workdir, match[1]))
    return child !== '' && child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child)
  }
  if (exitCode === 2 && (paths.length || stderr.split(/\r?\n/).every(deniedChild))) {
    return successResult({ root, paths, incomplete: stderr })
  }
  return errorResult(`glob search failed (exit ${exitCode})${stderr ? `: ${stderr}` : ''}`, 'SearchError', 'SEARCH_FAILED')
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

export async function runGlob(ctx, exec, config, resolveRg, limits, warn) {
  if (!limits) return DELEGATE
  const parsed = parseInput(exec.arguments)
  if (parsed.error !== undefined) return parsed.error
  const { input } = parsed
  const { rawOutputMaxBytes, stderrMaxBytes, graceMs } = limits
  const timeoutMs = config.timeoutMs ?? exec.definition.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const deadline = new AbortController()
  const signal = AbortSignal.any([exec.signal, deadline.signal])
  const timer = setTimeout(() => deadline.abort(), Math.min(timeoutMs, MAX_TIMER_DELAY_MS))
  let stage
  try {
    signal.throwIfAborted()
    const rg = await resolveRg(signal)
    signal.throwIfAborted()
    if (rg === undefined) return DELEGATE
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
    let result = await run(buildGlobCommand(input, excludes))
    if (excludes.length && result.exitCode === 2 && !result.stdout.text && !result.stdout.lossy
      && (result.stderr.lossy || invalidGlob.test(result.stderr.text))) {
      if (!config.checked) await checkExcludes(run, config, warn)
      if (config.excludes.length !== excludes.length) result = await run(buildGlobCommand(input, config.excludes))
    }
    const { exitCode, stdout, stderr } = result
    if (stdout.lossy || Buffer.byteLength(stdout.text) > rawOutputMaxBytes) {
      return errorResult(`glob exceeded the ${rawOutputMaxBytes}-byte cap; narrow pattern or path and retry`, 'SearchError', 'SEARCH_RAW_OUTPUT_OVERFLOW')
    }
    return classifySearch(input, workdir, exitCode, stdout.text, stderr.text.trimEnd() + (stderr.lossy ? ' [stderr truncated]' : ''))
  } catch (error) {
    if (signal.aborted) return signal.reason === deadline.signal.reason ? timeoutResult(timeoutMs) : abortedResult()
    if (!stage) throw error
    warn(`ripgrep ${stage}`, error)
    return errorResult(`glob search command failed during ${stage}`, 'SearchError', 'SEARCH_FAILED')
  } finally {
    clearTimeout(timer)
  }
}

export function apply(ctx, config = {}) {
  const warn = warnOnce(ctx, name)
  const normalized = normalizeConfig(config, warn)
  const resolveRg = createRgResolver(ctx.subprocess, warn)
  // shortcut: a local glob call bypasses inner tools/execute wrappers (for example the session checkpoint flush); glob is read-only, revisit if another wrapper must observe it.
  return ctx.on('tools/execute', async function (exec, next) {
    if (!isRecord(exec) || exec.name !== 'glob' || exec.host !== undefined) return next()
    let limits
    try {
      limits = searchLimits(ctx, this, exec)
    } catch (error) {
      warn('search contract', error)
    }
    const result = await runGlob(ctx, exec, normalized, resolveRg, limits, warn)
    return result === DELEGATE ? next() : result
  }, { prepend: true })
}
