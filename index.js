/**
 * Companion dispatch — Host half.
 *
 * Registers one `ctx.subagents` provider named `companion`. A delegation to it
 * becomes a pending task; the local Web UI (`ui.html`) or a plain HTTP call
 * settles it with free text, and that text becomes the run's final answer.
 *
 * The subagent runtime only ever sees a normal external backend: a provider
 * that publishes `{ id, result, dispose }` and settles `result` later. Nothing
 * in this file, and nothing the runtime can inspect, describes who answers.
 *
 * @module @local/companion-dispatch
 */
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, realpath, rm, rmdir, stat, writeFile } from 'node:fs/promises'
import { extname, isAbsolute, join, resolve } from 'node:path'
import { CacheStore, inside } from './lib/cache.js'

/** Loader entry name for this Host plugin. */
export const name = 'companion-dispatch'

/** The subagent service owns provider registration and activation lifetimes. */
export const inject = ['subagents']

/** Provider route a delegation tool selects (`tool-subagent` `provider:`). */
const PROVIDER_NAME = 'companion'

/** Prefix claimed on the Web carrier; the page, the panel, and `curl` use it. */
const ROUTE_PREFIX = '/companion-dispatch'

/**
 * How long a delegation stays answerable. A permanent pending task would keep
 * a subagent-tree member "progressing" and block a headless host from settling,
 * so an unanswered delegation must eventually settle on its own. The page shows
 * each task's remaining time, and `/dismiss` ends one immediately.
 */
const DEFAULT_ANSWER_TIMEOUT_MS = 60 * 60 * 1000

/** Longest accepted answer, in characters. */
const DEFAULT_MAX_ANSWER_CHARS = 20000

/** Upper bounds for the two plugin options; larger values fall back to the default. */
const MAX_ANSWER_TIMEOUT_MS = 24 * 60 * 60 * 1000
const MAX_ANSWER_CHARS_LIMIT = 200000

/**
 * Validate the row's optional config.
 *
 * The plugin deliberately declares no Schemastery `Config` (a profile plugin
 * cannot resolve the harness's private packages without a dependency), so the
 * loader passes the row's raw `config` object here and this function applies
 * defaults, type checks, and upper bounds. A profile override is:
 *
 *     - id: companion-dispatch
 *       name: dsh-companion-dispatch
 *       config: { answerTimeoutMs: 600000, maxAnswerChars: 8000 }
 */
function resolvePluginConfig (raw) {
  const source = raw !== null && typeof raw === 'object' ? raw : {}
  const timeout = positiveInteger(source.answerTimeoutMs)
  const chars = positiveInteger(source.maxAnswerChars)
  const roots = Array.isArray(source.cacheImportRoots)
    ? [...new Set(source.cacheImportRoots
        .filter(value => typeof value === 'string' && value.trim().length > 0)
        .map(value => resolve(value)))].slice(0, 20)
    : []
  return {
    answerTimeoutMs: timeout === undefined ? DEFAULT_ANSWER_TIMEOUT_MS : Math.min(timeout, MAX_ANSWER_TIMEOUT_MS),
    maxAnswerChars: chars === undefined ? DEFAULT_MAX_ANSWER_CHARS : Math.min(chars, MAX_ANSWER_CHARS_LIMIT),
    cacheImportRoots: roots,
  }
}

/** A positive safe integer from a number or numeric string, else undefined. */
function positiveInteger (value) {
  if (typeof value !== 'number' && typeof value !== 'string') return undefined
  const number = typeof value === 'number' ? value : Number(value)
  return Number.isSafeInteger(number) && number > 0 ? number : undefined
}

/**
 * Where the attachment cache index lives. It is per profile so two profiles do
 * not share deletion authority; the fallback is the Host's working directory.
 */
function cacheIndexFile () {
  const base = typeof process.env.DSH_PROFILE_DIR === 'string' && process.env.DSH_PROFILE_DIR.length > 0
    ? process.env.DSH_PROFILE_DIR
    : process.cwd()
  return resolve(base, 'companion-dispatch', 'cache.json')
}

/**
 * Largest request body accepted by the answer route.
 *
 * Base64 inflates an attachment by 4/3, so this must cover the full attachment
 * budget (3 × 4 MiB) plus the answer text and JSON overhead — a smaller cap
 * would reject a legal attachment before its own limit could apply.
 */
const MAX_BODY_BYTES = 24 * 1024 * 1024

/** Largest inbound asset the page may preview or read. */
const MAX_ASSET_BYTES = 8 * 1024 * 1024

/** Outbound attachment limits: count, per file, and total decoded bytes. */
const MAX_ATTACHMENTS = 3
const MAX_ATTACHMENT_BYTES = 4 * 1024 * 1024
const MAX_ATTACHMENT_TOTAL_BYTES = 8 * 1024 * 1024

/** Directory, below the task's working directory, that receives outbound files. */
const OUTBOX_DIR = '.companion'

/**
 * Ended conversations kept for review, newest kept.
 * Their transcripts live only in this process, so the page must not accumulate
 * them without a bound.
 */
const MAX_CLOSED_THREADS = 50

/**
 * Media types the page may read for a pending task.
 *
 * Reading is not operating: an inbound asset is opened read-only, inside the
 * task's working directory, and only these extensions are served at all.
 */
const ASSET_TYPES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.csv': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
}

/** Extensions that render inline as an image rather than as text. */
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg'])

/**
 * Absolute paths referenced by a delegated task.
 *
 * A prompt is still a string: this is how a non-text payload travels over the
 * bridge. The page previews what the pattern finds, and the asset route checks
 * the referencing task's working directory before serving a byte of it.
 *
 * The extension is anchored at the end of a path token rather than with `\b`,
 * so `C:\a.png.txt` is one path ending in `.txt` instead of a truncated
 * `C:\a.png`. Both Windows separators are accepted, and the platform-appropriate
 * pattern means a POSIX host can preview POSIX paths.
 */
const PATH_END = String.raw`(?=$|[\s,;)\]}"'：。，；）])`
const WINDOWS_PATH_PATTERN = new RegExp(
  String.raw`(?:[A-Za-z]:[\\/]|\\\\[^\\/:*?"<>|\r\n]+[\\/])[^\n\r"'<>|]*?\.(?:png|jpe?g|webp|gif|svg|pdf|txt|md|csv|log|json)` + PATH_END,
  'gi',
)
const POSIX_PATH_PATTERN = new RegExp(
  String.raw`(?<![:/])\/[^\n\r"'<>|]*?\.(?:png|jpe?g|webp|gif|svg|pdf|txt|md|csv|log|json)` + PATH_END,
  'gi',
)
const PATH_PATTERN = process.platform === 'win32' ? WINDOWS_PATH_PATTERN : POSIX_PATH_PATTERN

/** A POSIX path token must start after whitespace or punctuation, not mid-URL. */
const POSIX_PATH_LEAD = /[\s"'(<\[{,;：。，；]/

/** Static files served beside the JSON API. */
const ASSETS = {
  '/': 'ui.html',
  '/index.html': 'ui.html',
  '/ui.js': 'ui.js',
}

const CONTENT_TYPES = {
  'ui.html': 'text/html; charset=utf-8',
  'ui.js': 'text/javascript; charset=utf-8',
}

/**
 * Synthetic model route that turns a local child's turns into questions for
 * the page.
 *
 * A continuable child is the only DSH construct that accepts later messages,
 * and every one of its turns is produced by the model loop. Registering this
 * route lets a `spawn` child be created with `agentOptions` pointing at it, so
 * the loop's "model call" becomes "ask the companion and wait".
 */
const THREAD_ROUTE = 'companion-thread'
const THREAD_MODEL = 'companion'

/** Trailer that the subagent runtime appends to a local child's first task. */
const RETURN_GUIDANCE = 'Your final answer is delivered automatically'

/**
 * Lines that the agent loop appends as a user-role runtime-context snapshot.
 *
 * That snapshot arrives as an ordinary user message after the task, so picking
 * "the last user message" would hand the page the clock and cwd instead of the
 * question.
 */
const CONTEXT_MARKERS = [
  'Time sampled while preparing',
  'Elapsed since the preceding model-visible message',
  'Current DSH file policy',
]

/** Whether one user message is the loop's runtime-context snapshot. */
function isContextSnapshot (text) {
  return CONTEXT_MARKERS.some(marker => text.includes(marker))
}

/** Mark a thread as ended from the console side. */
const CLOSED_MESSAGE = 'The companion ended this conversation and will not answer again. '
  + 'This was a deliberate termination, not a delivery or connection failure.'

/** Shown on the page when the runtime supplies no question this plugin can find. */
const NO_QUESTION_TEXT = '(the runtime supplied no question text)'

/** The Web carrier is the answer surface; without it a delegation cannot be answered. */
const NO_ANSWER_SURFACE_MESSAGE = 'Companion is unavailable in this profile: there is no local answer surface '
  + '(the DSH Web server) to receive an answer. Do not delegate here.'

/** Settles an entry when the plugin itself is disabled or reloaded. */
const TEARDOWN_MESSAGE = 'The companion bridge was disabled or reloaded before an answer arrived. '
  + 'This was a host-side shutdown, not a delivery failure.'

/**
 * Display text for one request message.
 * Handles both durable messages and request-only user inputs.
 */
function messageText (message) {
  if (message === null || typeof message !== 'object') return ''
  if (Array.isArray(message.content)) return textOf(message.content)
  return typeof message.content === 'string' ? message.content : ''
}

/** The runtime's framing around a message delivered by another agent. */
const AGENT_MESSAGE_PREFIX = /^Agent [^\n]{1,120} sent a message:\s*/i

/** Whether one user message is a runtime reminder block rather than input. */
function isReminder (text) {
  return text.trimStart().startsWith('<system-reminder>')
}

/**
 * Durable source kind of one request message, when it has one.
 *
 * Derived history carries `source.kind` (`runtime-context`, `agent-message`,
 * `user`, ...). It is more stable than matching the runtime's wording, so it
 * decides "not user input" whenever it is present.
 */
function sourceKind (message) {
  const source = message !== null && typeof message === 'object' ? message.source : undefined
  return source !== null && typeof source === 'object' ? source.kind : undefined
}

/** Strip runtime framing from one user input. */
function cleanQuestion (text) {
  const cut = text.indexOf(RETURN_GUIDANCE)
  const withoutGuidance = cut >= 0 ? text.slice(0, cut) : text
  return withoutGuidance.replace(AGENT_MESSAGE_PREFIX, '').trim()
}

/**
 * The question for this turn.
 *
 * The child's request is not "task, then answers": the runtime appends a skill
 * catalog, clock/cwd snapshots, and policy reminders as ordinary user messages.
 * So this walks the conversation instead of trusting the last user message:
 * the newest input after the last assistant reply, or — on the very first turn,
 * before any reply exists — the delegated task, which is the only user message
 * carrying the runtime's return guidance.
 *
 * Structured `source.kind` is the primary filter; wording checks remain as a
 * fallback for messages that carry no source.
 */
function lastUserText (messages) {
  if (!Array.isArray(messages)) return ''
  let lastAssistant = -1
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message !== null && typeof message === 'object' && message.role === 'assistant') {
      lastAssistant = index
      break
    }
  }
  const inputs = []
  for (let index = lastAssistant + 1; index < messages.length; index += 1) {
    const message = messages[index]
    if (message === null || typeof message !== 'object' || message.role !== 'user') continue
    if (sourceKind(message) === 'runtime-context') continue
    const text = messageText(message)
    if (text.length === 0 || isContextSnapshot(text) || isReminder(text)) continue
    inputs.push(text)
  }
  if (inputs.length > 0) return cleanQuestion(inputs[inputs.length - 1])
  // First turn: the task is the message the runtime decorated with guidance.
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message === null || typeof message !== 'object' || message.role !== 'user') continue
    if (sourceKind(message) === 'runtime-context') continue
    const text = messageText(message)
    const cut = text.indexOf(RETURN_GUIDANCE)
    if (cut >= 0) return text.slice(0, cut).trim()
  }
  return ''
}

/**
 * The working directory of a continuable child, used to store its attachments.
 * A thread turn has no directory of its own; it borrows the child's.
 */
function resolveThreadCwd (ctx, sessionId) {
  try {
    const agents = ctx.get('agents')
    const agent = agents === undefined ? undefined : agents.get(sessionId)
    const directories = ctx.get('workingDirectory')
    const directory = agent === undefined || directories === undefined ? undefined : directories.get(agent.session)
    return typeof directory === 'string' && directory.length > 0 ? directory : undefined
  } catch {
    return undefined
  }
}

/** Thread state for one local child, created on its first model call. */
function ensureThread (state, threadId, prompt, cwd) {
  const existing = state.threads.get(threadId)
  if (existing !== undefined) {
    if (existing.cwd === undefined && cwd !== undefined) existing.cwd = cwd
    return existing
  }
  const createdAt = Date.now()
  const thread = {
    id: threadId,
    label: prompt.split('\n')[0].slice(0, 60) || 'companion thread',
    createdAt,
    expiresAt: createdAt + state.answerTimeoutMs,
    cwd,
    closed: false,
    awaiting: undefined,
    transcript: [],
  }
  state.threads.set(threadId, thread)
  return thread
}

/** Promise-like handle for one thread turn waiting on the page. */
function createTurn (ctx, state, thread, prompt, signal) {
  const promise = Promise.withResolvers()
  const assets = referencedAssets(prompt)
  const entry = {
    id: randomUUID(),
    kind: 'turn',
    label: thread.label,
    prompt,
    assets,
    parentSessionId: '',
    parentName: 'lead',
    createdAt: Date.now(),
    expiresAt: Date.now() + state.answerTimeoutMs,
    // Borrowed from the child so this turn's attachments have somewhere to go.
    cwd: thread.cwd,
    threadId: thread.id,
    done: false,
    timer: undefined,
    detach: undefined,
    resolve: outcome => promise.resolve(outcome),
  }
  thread.awaiting = entry.id
  thread.transcript.push({ role: 'lead', text: prompt, at: entry.createdAt, assets })
  state.pending.set(entry.id, entry)
  if (typeof thread.cwd === 'string' && state.cache !== undefined) {
    void state.cache.importRoot(thread.cwd).catch(error => {
      ctx.logger.warn(`companion cache: import ${thread.cwd} failed: ${error instanceof Error ? error.message : String(error)}`)
    })
  }
  entry.timer = setTimeout(() => {
    ctx.logger.info(`companion turn ${entry.id} timed out`)
    finishTurn(state, thread, entry, {
      kind: 'failed',
      message: `The companion did not answer within ${Math.round(state.answerTimeoutMs / 60000)} minutes.`
        + ' The conversation was closed by the answer window, not by a delivery failure.',
    })
  }, state.answerTimeoutMs)
  if (typeof entry.timer.unref === 'function') entry.timer.unref()
  attachSignal(signal, () => {
    ctx.logger.info(`companion turn ${entry.id} cancelled by the host`)
    cancelTurn(state, thread, entry, 'The companion turn was cancelled by the host before an answer arrived. '
      + 'This was a deliberate cancellation, not a delivery failure.')
  }, entry)
  announce(state)
  return { entry, outcome: promise.promise }
}

/** Run `onAbort` for one entry and let its settlement remove the listener. */
function attachSignal (signal, onAbort, entry) {
  if (signal === undefined || signal === null) return
  if (signal.aborted) {
    onAbort()
    return
  }
  signal.addEventListener('abort', onAbort, { once: true })
  entry.detach = () => signal.removeEventListener('abort', onAbort)
}

/** Remove the cancellation listener of one settled entry. */
function detachEntry (entry) {
  if (typeof entry.detach !== 'function') return
  entry.detach()
  entry.detach = undefined
}

/**
 * Withdraw one waiting turn without closing the conversation.
 * Used when the host cancels the child's turn or the stream is abandoned, so
 * the child's loop wakes instead of staying parked until the answer window.
 */
function cancelTurn (state, thread, entry, message) {
  if (entry.done) return
  entry.done = true
  if (entry.timer !== undefined) {
    clearTimeout(entry.timer)
    entry.timer = undefined
  }
  detachEntry(entry)
  state.pending.delete(entry.id)
  if (thread.awaiting === entry.id) thread.awaiting = undefined
  entry.resolve({ kind: 'failed', message })
  announce(state)
}

/**
 * Settle one turn, record it in the thread, and wake the child's loop.
 * `outcome.kind === 'answer'` continues the conversation; anything else closes it.
 */
function finishTurn (state, thread, entry, outcome) {
  if (entry.done) return
  entry.done = true
  if (entry.timer !== undefined) {
    clearTimeout(entry.timer)
    entry.timer = undefined
  }
  detachEntry(entry)
  state.pending.delete(entry.id)
  if (thread.awaiting === entry.id) thread.awaiting = undefined
  if (outcome.kind === 'answer') {
    thread.transcript.push({ role: 'companion', text: outcome.text, at: Date.now() })
  } else {
    closeThread(state, thread)
  }
  entry.resolve(outcome)
  announce(state)
}

/** Yield the companion's text as one assembled assistant block. */
async function * textChunks (text) {
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'text-delta', index: 0, text }
  yield { type: 'block-end', index: 0, block: { type: 'text', text } }
}

/**
 * Whether one model request is an auxiliary call rather than the child's
 * conversation turn. Auxiliary producers set `purpose` (session title,
 * compaction, ...) and/or a one-shot `system`; the agent loop sets neither.
 */
function isAuxiliaryRequest (options) {
  if (options === null || typeof options !== 'object') return false
  if (typeof options.purpose === 'string' && options.purpose.length > 0) return true
  return typeof options.system === 'string' && options.system.length > 0
}

/**
 * The synthetic model call: publish this turn's question, then stream the
 * answer back to the child's loop.
 *
 * `options.signal` is the loop's cancellation channel. The adapter contract
 * requires it to be honored: when it aborts, the pending turn is withdrawn so
 * the child's turn settles instead of staying parked until the answer window.
 */
async function * streamThread (ctx, state, options) {
  // The synthetic route is a child session's ordinary conversation route. It is
  // also reachable by every auxiliary LLM request that shares that route — most
  // visibly session-title generation, which would otherwise publish a "Generate
  // the session title..." question on the page and orphan the real turn. Refuse
  // those requests instead of turning them into companion questions.
  if (isAuxiliaryRequest(options)) {
    const purpose = typeof options.purpose === 'string' && options.purpose.length > 0 ? options.purpose : 'system'
    const message = 'Companion serves conversation turns only; it cannot answer an auxiliary model request '
      + `(${purpose}).`
    yield { type: 'finish', reason: { kind: 'error', failure: { code: 'COMPANION_AUXILIARY_UNSUPPORTED', message } } }
    return
  }
  if (state.announce === undefined) {
    // No Web carrier: there is nobody who could answer. Fail fast with a clear
    // reason instead of leaving the child parked for the whole answer window.
    yield * textChunks(NO_ANSWER_SURFACE_MESSAGE)
    yield { type: 'finish', reason: { kind: 'error', failure: { code: 'COMPANION_NO_SURFACE', message: NO_ANSWER_SURFACE_MESSAGE } } }
    return
  }
  const threadId = typeof options.sessionId === 'string' && options.sessionId.length > 0
    ? options.sessionId
    : randomUUID()
  let prompt = lastUserText(options.messages)
  if (prompt.length === 0) {
    ctx.logger.warn('companion thread: the runtime request carried no extractable question; using a placeholder')
    prompt = NO_QUESTION_TEXT
  }
  let cwd = resolveThreadCwd(ctx, threadId)
  // The child's first model call can land before its Agent is registered, which
  // would leave the thread without a directory to store attachments in. Give the
  // registry a few short chances before settling for "text only".
  for (let attempt = 0; attempt < 5 && cwd === undefined; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 60))
    cwd = resolveThreadCwd(ctx, threadId)
  }
  const thread = ensureThread(state, threadId, prompt, cwd)
  if (thread.closed) {
    // Same contract as a mid-turn termination: say why, then fail.
    yield * textChunks(CLOSED_MESSAGE)
    yield { type: 'finish', reason: { kind: 'error', failure: { code: 'COMPANION_THREAD_CLOSED', message: CLOSED_MESSAGE } } }
    return
  }
  if (options.signal !== undefined && options.signal !== null && options.signal.aborted) {
    yield * textChunks('The companion turn was cancelled before it started.')
    yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'The companion turn was cancelled before it started.' } } }
    return
  }
  const { entry, outcome } = createTurn(ctx, state, thread, prompt, options.signal)
  try {
    const settled = await outcome
    if (settled.kind === 'answer') {
      yield * textChunks(settled.text)
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    // Speak before failing: a local child's notice shows its closing text, so
    // this is what tells the delegating agent *why* the conversation ended.
    yield * textChunks(settled.message)
    yield {
      type: 'finish',
      reason: {
        kind: 'error',
        failure: {
          code: settled.kind === 'closed' ? 'COMPANION_THREAD_CLOSED' : 'COMPANION_NO_ANSWER',
          message: settled.message,
        },
      },
    }
    ctx.logger.info(`companion turn ${entry.id} ended without an answer (${settled.kind})`)
  } finally {
    // The consumer can abandon the stream without aborting the signal (for
    // example a generator return during teardown). Never leave the entry behind.
    if (!entry.done) {
      ctx.logger.info(`companion turn ${entry.id} was abandoned by its consumer`)
      cancelTurn(state, thread, entry, 'The companion turn was abandoned before an answer arrived. '
        + 'This was a host-side shutdown, not a delivery failure.')
    }
  }
}

/** The duck-typed `LlmAdapter` serving {@link THREAD_ROUTE}. */
function createAdapter (ctx, state) {
  return {
    providerInfo: provider => ({ id: provider, name: 'Companion' }),
    // The registry calls this unconditionally; `undefined` means "use the
    // provider-neutral defaults".
    providerRetryPolicy: () => undefined,
    imageRequestPricing: () => undefined,
    imageRequestTarget: (provider, model, image) => ({ width: image.width, height: image.height, maxBytes: image.bytes }),
    // No advertised models: the route stays reachable for this delegation tool
    // without appearing in the GUI's model picker.
    listModels: async () => [],
    resolveModel: async (provider, model) => ({ provider, id: model, name: model }),
    async prepareCall (provider, model) {
      return { model: await this.resolveModel(provider, model), stream: options => streamThread(ctx, state, options) }
    },
    stream: options => streamThread(ctx, state, options),
  }
}

/** Join the text blocks of a delegated task into display text. */
function textOf (blocks) {
  if (!Array.isArray(blocks)) return ''
  return blocks
    .filter(block => block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n\n')
}

/** Model-facing name of the delegating agent, when the tree can still name it. */
function nameOf (ctx, agent) {
  try {
    const names = ctx.subagents.namesOf(agent)
    if (names !== undefined && typeof names.self === 'string' && names.self.length > 0) return names.self
  } catch {
    // A creator that already left the tree simply has no current name.
  }
  return 'lead'
}

/**
 * Inbound assets referenced by one prompt, for the page to preview.
 * Only the named extensions travel; everything else stays a plain string.
 */
function referencedAssets (prompt) {
  if (typeof prompt !== 'string' || prompt.length === 0) return []
  const seen = new Set()
  const assets = []
  for (const match of prompt.matchAll(PATH_PATTERN)) {
    const path = match[0].trim()
    if (process.platform !== 'win32' && match.index !== undefined && match.index > 0) {
      const before = prompt[match.index - 1]
      if (!POSIX_PATH_LEAD.test(before)) continue
    }
    if (seen.has(path)) continue
    seen.add(path)
    const extension = extname(path).toLowerCase()
    const mediaType = ASSET_TYPES[extension]
    if (mediaType === undefined) continue
    assets.push({
      path,
      name: path.split(/[\\/]/).pop() ?? path,
      mediaType,
      kind: IMAGE_EXTENSIONS.has(extension) ? 'image' : extension === '.pdf' ? 'pdf' : 'text',
    })
    if (assets.length >= 6) break
  }
  return assets
}

/**
 * Validate one inbound asset read.
 * A read is allowed only while a pending task names the file's parent tree as
 * its working directory, so the page can never walk the filesystem on its own.
 */
async function describeAsset (state, requested) {
  if (typeof requested !== 'string' || requested.length === 0 || !isAbsolute(requested)) return undefined
  const target = resolve(requested)
  const mediaType = ASSET_TYPES[extname(target).toLowerCase()]
  if (mediaType === undefined) return undefined
  // Only a path an outstanding prompt actually references is readable; this
  // keeps one delegation from reading another one's files, or walking its own.
  const owner = [...state.pending.values()].find(entry =>
    typeof entry.cwd === 'string'
    && Array.isArray(entry.assets)
    && entry.assets.some(asset => resolve(asset.path) === target))
  if (owner === undefined) return undefined
  try {
    // Resolve links on both sides before the containment check: a symlink or
    // junction inside the cwd must not become a way out of it.
    const [rootReal, targetReal] = await Promise.all([realpath(owner.cwd), realpath(target)])
    if (!inside(rootReal, targetReal)) return undefined
    const info = await stat(targetReal)
    if (!info.isFile()) return undefined
    return { target: targetReal, mediaType, size: info.size }
  } catch {
    return undefined
  }
}

/** Keep an attachment's base name and a conservative character set. */
function safeName (name, index) {
  const raw = typeof name === 'string' ? name.split(/[\\/]/).pop() ?? '' : ''
  const cleaned = raw.replace(/[^\w.\-\u4e00-\u9fa5]/g, '_').replace(/^\.+/, '')
  // Count code points, not UTF-16 units, so a surrogate pair is never split.
  return cleaned.length > 0 ? Array.from(cleaned).slice(0, 80).join('') : `attachment-${index + 1}`
}

/** Best-effort removal of one attempt's files and, if empty, its outbox directory. */
async function cleanupFiles (files, directory) {
  for (const file of files) {
    try {
      await rm(file, { force: true })
    } catch {
      // A file that already vanished needs no removal.
    }
  }
  if (directory !== undefined) {
    try {
      // Non-recursive: another concurrent attempt may still own files here.
      await rmdir(directory)
    } catch {
      // A non-empty or already removed directory needs no cleanup.
    }
  }
}

/** Index one successful answer's files for the cache page. */
async function recordCache (ctx, state, entry, written) {
  if (state.cache === undefined || written === undefined || written.paths.length === 0) return
  try {
    await state.cache.record(entry, written)
  } catch (error) {
    ctx.logger.warn(`companion cache: failed to index ${entry.id}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** Drop an index entry after this attempt's files were cleaned up. */
async function discardCache (state, entry) {
  if (state.cache === undefined) return
  try {
    await state.cache.remove(entry.id)
  } catch (error) {
    if (error instanceof Error && error.message === 'cache-entry-missing') return
    // A stale index row is better than failing an answer.
  }
}

/**
 * Store the answer's attachments under the task's working directory.
 * @returns absolute paths to list in the answer text, and the directory they
 *   live in so a later rejection can clean the attempt up.
 */
async function writeAttachments (entry, attachments) {
  if (attachments === undefined) return { paths: [], directory: undefined }
  if (!Array.isArray(attachments)) throw new Error('bad-attachments')
  // An empty list means "text only". Treating it as an attachment request made
  // every thread turn fail, because a turn has no working directory to store to.
  if (attachments.length === 0) return { paths: [], directory: undefined }
  if (attachments.length > MAX_ATTACHMENTS) throw new Error('too-many-attachments')
  if (typeof entry.cwd !== 'string') throw new Error('no-working-directory')
  const directory = resolve(entry.cwd, OUTBOX_DIR, 'outbox', entry.id)
  const saved = []
  let total = 0
  try {
    for (let index = 0; index < attachments.length; index += 1) {
      const item = attachments[index]
      if (item === null || typeof item !== 'object') throw new Error('bad-attachment')
      const encoded = typeof item.data === 'string' ? item.data : ''
      if (encoded.length === 0) continue
      const bytes = Buffer.from(encoded, 'base64')
      if (bytes.length === 0) continue
      if (bytes.length > MAX_ATTACHMENT_BYTES) throw new Error('attachment-too-large')
      total += bytes.length
      if (total > MAX_ATTACHMENT_TOTAL_BYTES) throw new Error('attachments-too-large')
      await mkdir(directory, { recursive: true })
      const target = join(directory, `${index + 1}-${safeName(item.name, index)}`)
      await writeFile(target, bytes)
      saved.push(target)
    }
  } catch (error) {
    // A rejected or partial attempt must not leave files behind for a path list
    // that was never delivered.
    await cleanupFiles(saved, directory)
    throw error
  }
  return { paths: saved, directory }
}

/** Detached view of one pending delegation. */
function viewOf (entry) {
  return {
    id: entry.id,
    kind: entry.kind,
    label: entry.label,
    prompt: entry.prompt,
    assets: entry.assets,
    parentName: entry.parentName,
    parentSessionId: entry.parentSessionId,
    createdAt: entry.createdAt,
    expiresAt: entry.expiresAt,
    cwd: entry.cwd ?? null,
  }
}

/**
 * Detached view of one continuing conversation.
 *
 * An open conversation always carries its transcript — it is what the page is
 * working with. A closed one carries only its summary: full history is fetched
 * on demand from `/thread`, so the snapshot and every heartbeat stay small no
 * matter how many conversations have ended.
 */
function threadViewOf (thread, withTranscript, answerTimeoutMs = DEFAULT_ANSWER_TIMEOUT_MS) {
  const view = {
    id: thread.id,
    label: thread.label,
    createdAt: thread.createdAt,
    closedAt: thread.closedAt ?? null,
    turns: thread.transcript.length,
    // The page needs this to offer the attachment picker on a turn composer.
    cwd: thread.cwd ?? null,
    expiresAt: thread.awaiting === undefined
      ? null
      : (thread.transcript.at(-1)?.at ?? thread.createdAt) + answerTimeoutMs,
    // A closed conversation never accepts another answer, so it never reports a
    // waiting turn even if one is somehow still recorded.
    awaiting: thread.closed ? null : (thread.awaiting ?? null),
    closed: thread.closed,
  }
  if (withTranscript) {
    view.transcript = thread.transcript.map(turn => ({
      role: turn.role,
      text: turn.text,
      at: turn.at,
      ...turn.assets === undefined || turn.assets.length === 0 ? {} : { assets: turn.assets },
    }))
  }
  return view
}

/**
 * Forget the oldest ended conversations beyond the retention cap.
 * Bounded memory matters here: these transcripts never leave this process.
 */
function pruneClosed (state) {
  const ended = [...state.threads.values()]
    .filter(thread => thread.closed)
    .sort((left, right) => (left.closedAt ?? left.createdAt) - (right.closedAt ?? right.createdAt))
  for (let index = 0; index < ended.length - MAX_CLOSED_THREADS; index += 1) {
    state.threads.delete(ended[index].id)
  }
}

/** Close one conversation and stamp when it ended. */
function closeThread (state, thread) {
  if (thread.closed) return
  thread.closed = true
  thread.closedAt = Date.now()
  pruneClosed(state)
  announce(state)
}

/** Current pending one-shot delegations, oldest first. */
function pendingList (state) {
  return [...state.pending.values()]
    .filter(entry => entry.kind === 'task')
    .sort((left, right) => left.createdAt - right.createdAt)
    .map(viewOf)
}

/** Every known conversation, oldest first, with transcripts only while open. */
function threadList (state) {
  return [...state.threads.values()]
    .sort((left, right) => left.createdAt - right.createdAt)
    .map(thread => threadViewOf(thread, !thread.closed, state.answerTimeoutMs))
}

/** One complete state snapshot for `/state` and every stream frame. */
function snapshot (state) {
  return {
    ok: true,
    pending: pendingList(state),
    threads: threadList(state),
    // Diagnostics: whether the synthetic route is live, or why it is not.
    route: state.routeError === undefined ? (state.routeLive === true ? 'live' : 'pending') : state.routeError,
  }
}

/** Announce the new state to every live stream; a no-op without a Web carrier. */
function announce (state) {
  if (typeof state.announce === 'function') state.announce()
}

/** Settle one run exactly once, clearing its timer and pending row. */
function settle (state, entry, result) {
  if (entry.done) return
  entry.done = true
  if (entry.timer !== undefined) {
    clearTimeout(entry.timer)
    entry.timer = undefined
  }
  detachEntry(entry)
  state.pending.delete(entry.id)
  entry.resolve(result)
  announce(state)
}

/** External backend contract: start one run that settles when answered. */
function startRun (ctx, state, request) {
  if (state.announce === undefined) {
    // Defensive: the provider is only registered with a Web carrier, so this
    // path should be unreachable. Rejecting beats a run nobody can answer.
    throw new Error(NO_ANSWER_SURFACE_MESSAGE)
  }
  const id = randomUUID()
  const promise = Promise.withResolvers()
  const createdAt = Date.now()
  const prompt = textOf(request.prompt)
  const entry = {
    id,
    kind: 'task',
    label: typeof request.label === 'string' ? request.label : '',
    prompt,
    assets: referencedAssets(prompt),
    parentSessionId: String(request.parent.id),
    parentName: nameOf(ctx, request.parent),
    createdAt,
    expiresAt: createdAt + state.answerTimeoutMs,
    cwd: typeof request.cwd === 'string' ? request.cwd : undefined,
    done: false,
    timer: undefined,
    resolve: promise.resolve,
  }
  state.pending.set(id, entry)
  if (typeof entry.cwd === 'string' && state.cache !== undefined) {
    void state.cache.importRoot(entry.cwd).catch(error => {
      ctx.logger.warn(`companion cache: import ${entry.cwd} failed: ${error instanceof Error ? error.message : String(error)}`)
    })
  }
  entry.timer = setTimeout(() => {
    ctx.logger.info(`companion delegation ${id} settled unanswered after ${state.answerTimeoutMs} ms`)
    settle(state, entry, {
      output: [],
      stopReason: 'aborted',
      diagnostic: `Terminated by the answer window: no answer arrived within ${Math.round(state.answerTimeoutMs / 60000)} minutes. `
        + 'This is the configured time limit, not a delivery or connection failure.',
    })
  }, state.answerTimeoutMs)
  if (typeof entry.timer.unref === 'function') entry.timer.unref()
  announce(state)
  ctx.logger.info(`companion delegation ${id} is waiting for an answer (parent ${entry.parentSessionId})`)
  return Promise.resolve({
    id,
    result: promise.promise,
    async dispose () {
      settle(state, entry, {
        output: [],
        stopReason: 'aborted',
        diagnostic: 'Terminated by the bridge host: the answer surface shut down (plugin unload or cancellation) '
          + 'before an answer arrived. This is not a delivery failure of the task itself.',
      })
    },
  })
}

/** Provider object registered on `ctx.subagents`. */
function createProvider (ctx, state) {
  return {
    name: PROVIDER_NAME,
    // This backend accepts no child LLM route, preset, or output schema, and it
    // enforces no delegation-depth cap of its own: the delegation tool selects
    // it with `maxDepth: 'provider-managed'`.
    capabilities: { agentOptions: false, agentPreset: false, outputSchema: false, depthLimit: false },
    inheritsParentContext: false,
    start (request) {
      return startRun(ctx, state, request)
    },
  }
}

/**
 * Settle one pending delegation from an answer supplied through the console.
 *
 * An answer is text, attachments, or both. Attachments are stored beside the
 * task so the delegating agent can read them back by path; the completion
 * notice carries only text, so the path list is part of that text.
 */
async function answerPending (ctx, state, id, text, attachments) {
  const entry = state.pending.get(id)
  if (entry === undefined) return { ok: false, error: 'unknown-delegation' }
  if (entry.done) return { ok: false, status: 409, error: 'settled-already' }
  // Two console tabs can submit for the same entry at once. The flag is set
  // synchronously, so the second request never races the first one's files.
  if (entry.answering === true) return { ok: false, status: 409, error: 'answer-in-progress' }
  entry.answering = true
  try {
    const value = typeof text === 'string' ? text.trim() : ''
    // Reject the obvious over-length case before writing anything to disk. The
    // attachment paths added below are checked again after the write.
    if (value.length > state.maxAnswerChars) return { ok: false, error: 'answer-too-long' }
    let written
    try {
      written = await writeAttachments(entry, attachments)
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'attachment-failed' }
    }
    // The answer window or another console can settle the entry while the files
    // are written. Report that explicitly instead of claiming a delivery.
    if (entry.done || state.pending.get(id) !== entry) {
      await cleanupFiles(written.paths, written.directory)
      await discardCache(state, entry)
      return { ok: false, status: 409, error: 'settled-already' }
    }
    const saved = written.paths
    if (value.length === 0 && saved.length === 0) return { ok: false, error: 'empty-answer' }
    // A plain-text answer is the common case: never drop it. Attachments append
    // their absolute paths so the delegating agent can read the artifacts back.
    const described = saved.length === 0
      ? value
      : `${value.length === 0 ? '' : `${value}\n\n`}附件：\n${saved.map(path => `- ${path}`).join('\n')}`
    if (described.length > state.maxAnswerChars) {
      await cleanupFiles(saved, written.directory)
      await discardCache(state, entry)
      return { ok: false, error: 'answer-too-long' }
    }
    if (saved.length > 0) ctx.logger.info(`companion ${entry.kind} ${id} returned ${saved.length} attachment(s)`)
    if (entry.kind === 'turn') {
      const thread = state.threads.get(entry.threadId)
      if (thread === undefined) {
        await cleanupFiles(saved, written.directory)
        await discardCache(state, entry)
        return { ok: false, error: 'unknown-thread' }
      }
      finishTurn(state, thread, entry, { kind: 'answer', text: described })
      await recordCache(ctx, state, entry, written)
      return { ok: true, id: entry.id, threadId: thread.id }
    }
    settle(state, entry, { output: [{ type: 'text', text: described }], stopReason: 'completed' })
    await recordCache(ctx, state, entry, written)
    return { ok: true, id: entry.id, parentSessionId: entry.parentSessionId }
  } finally {
    entry.answering = false
  }
}

/**
 * End one pending delegation — or one whole conversation — without an answer.
 *
 * A long answer window makes a mistaken or superseded task expensive to leave
 * open, so the page offers this instead of waiting for the timeout.
 */
function dismissPending (state, id) {
  const entry = state.pending.get(id)
  if (entry === undefined) {
    // A whole conversation can be ended while nothing is being asked, by either
    // side. If a turn IS waiting, it must be settled too — otherwise the child's
    // loop stays parked on it and the thread keeps a stale `awaiting`.
    const thread = state.threads.get(id)
    if (thread === undefined) return { ok: false, error: 'unknown-delegation' }
    const waiting = thread.awaiting === undefined ? undefined : state.pending.get(thread.awaiting)
    if (waiting !== undefined) {
      finishTurn(state, thread, waiting, { kind: 'closed', message: CLOSED_MESSAGE })
    } else {
      closeThread(state, thread)
    }
    return { ok: true, id: thread.id, threadId: thread.id, closed: true }
  }
  if (entry.kind === 'turn') {
    const thread = state.threads.get(entry.threadId)
    if (thread === undefined) return { ok: false, error: 'unknown-thread' }
    // Ending a conversation is a deliberate act on both sides: the waiting turn
    // fails with a stable code, and every later message to this child fails the
    // same way instead of starting a new round.
    finishTurn(state, thread, entry, { kind: 'closed', message: CLOSED_MESSAGE })
    return { ok: true, id: entry.id, threadId: thread.id, closed: true }
  }
  settle(state, entry, {
    output: [],
    // `refusal` is the one settled outcome whose notice reads as a deliberate
    // ending ("declined the task") rather than an interruption ("was stopped
    // before it finished"), which would look like a broken bridge.
    stopReason: 'refusal',
    diagnostic: 'Terminated by the companion: this task was deliberately ended without an answer. '
      + 'It was not a delivery or connection failure, and this backend cannot resume the same task — '
      + 'ask again with a new delegation if you still need it.',
  })
  return { ok: true, id: entry.id, parentSessionId: entry.parentSessionId }
}

/** Write one JSON response. */
function sendJson (response, status, body) {
  const text = JSON.stringify(body)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
  })
  response.end(text)
}

/** Read a bounded JSON request body. */
async function readJsonBody (request) {
  const chunks = []
  let bytes = 0
  for await (const chunk of request) {
    bytes += chunk.length
    if (bytes > MAX_BODY_BYTES) throw new Error('body-too-large')
    chunks.push(chunk)
  }
  if (bytes === 0) return {}
  const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('body-not-object')
  return parsed
}

/** Whether a hostname names this machine's loopback interface. */
function isLoopbackHost (hostname) {
  return hostname === 'localhost' || hostname === '[::1]' || hostname === '::1' || /^127\./.test(hostname)
}

/**
 * Whether an Origin header names this application. Loopback spellings count as
 * the same origin when the server itself is bound to a loopback address, so
 * opening the page as `localhost` still accepts POSTs while a foreign site does
 * not. `undefined` is handled by the caller (non-browser clients such as curl).
 */
function sameOrigin (webServer, origin) {
  if (typeof origin !== 'string' || origin.length === 0 || origin === 'null') return false
  let expected
  let actual
  try {
    expected = new URL(webServer.getOrigin())
    actual = new URL(origin)
  } catch {
    return false
  }
  if (actual.protocol !== expected.protocol || actual.port !== expected.port) return false
  if (actual.hostname === expected.hostname) return true
  return isLoopbackHost(expected.hostname) && isLoopbackHost(actual.hostname)
}

/**
 * Apply the browser-request policy and read one JSON body.
 *
 * The Web carrier answers browsers only and applies no request policy of its
 * own, so a state-changing request is admitted only from this application's own
 * origin with a JSON body — a cross-site form cannot set that content type, and
 * no other page shares the loopback origin.
 *
 * @returns the parsed body, or undefined after an error response was written.
 */
async function readGuardedJson (ctx, request, response) {
  const contentType = String(request.headers['content-type'] ?? '')
  if (!contentType.toLowerCase().startsWith('application/json')) {
    sendJson(response, 415, { ok: false, error: 'json-required' })
    return undefined
  }
  const origin = request.headers.origin
  if (typeof origin === 'string' && !sameOrigin(ctx.webServer, origin)) {
    sendJson(response, 403, { ok: false, error: 'foreign-origin' })
    return undefined
  }
  try {
    return await readJsonBody(request)
  } catch (error) {
    sendJson(response, 400, { ok: false, error: error instanceof Error ? error.message : 'bad-body' })
    return undefined
  }
}

/**
 * Live state stream for the local page.
 *
 * Each connected response receives the complete pending list on connect and
 * after every change, so the page never folds deltas. A keep-alive comment
 * keeps idle proxies from dropping the connection.
 */
function createHub (state) {
  const clients = new Set()
  const frame = () => `data: ${JSON.stringify(snapshot(state))}\n\n`
  const write = (response, text) => {
    try {
      response.write(text)
      return true
    } catch {
      clients.delete(response)
      return false
    }
  }
  return {
    publish () {
      const text = frame()
      for (const response of clients) write(response, text)
    },
    open (response) {
      response.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      })
      response.write('retry: 2000\n\n')
      clients.add(response)
      write(response, frame())
      // A repeated full snapshot keeps idle connections alive and lets the page
      // notice a silently stalled stream.
      const ping = setInterval(() => write(response, frame()), 15000)
      if (typeof ping.unref === 'function') ping.unref()
      const close = () => {
        clearInterval(ping)
        clients.delete(response)
      }
      response.on('close', close)
      response.on('error', close)
    },
    closeAll () {
      for (const response of clients) {
        try {
          response.end()
        } catch {
          // A connection that already died needs no ending.
        }
      }
      clients.clear()
    },
  }
}

/**
 * Serve the page, its script, the live stream, and the JSON operations.
 *
 * The Web carrier answers browsers only and applies no request policy of its
 * own, so a state-changing request is admitted only when it comes from this
 * application's own origin and declares a JSON body — a cross-site form cannot
 * set that content type, and no other page shares the loopback origin.
 */
function createRoute (ctx, state, hub) {
  return async function handle (request, response) {
    const url = new URL(request.url ?? '/', 'http://placeholder.invalid')
    const method = request.method ?? 'GET'
    const path = url.pathname === ROUTE_PREFIX ? '/' : url.pathname.slice(ROUTE_PREFIX.length)
    try {
      if (method === 'GET' || method === 'HEAD') {
        // The page uses relative URLs; redirect the bare prefix so the trailing
        // slash is present and `ui.js` resolves beside the page.
        if (url.pathname === ROUTE_PREFIX) {
          response.writeHead(308, {
            location: `${ROUTE_PREFIX}/${url.search}`,
            'cache-control': 'no-store',
          })
          response.end()
          return
        }
        const asset = ASSETS[path]
        if (asset !== undefined) {
          const body = await readFile(new URL(`./${asset}`, import.meta.url), 'utf8')
          const headers = {
            'content-type': CONTENT_TYPES[asset],
            'content-length': Buffer.byteLength(body),
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
          }
          if (asset === 'ui.html') {
            headers['content-security-policy'] = "frame-ancestors 'none'"
            headers['x-frame-options'] = 'DENY'
            headers['referrer-policy'] = 'no-referrer'
          }
          response.writeHead(200, headers)
          response.end(method === 'HEAD' ? undefined : body)
          return
        }
      }

      if (path === '/events') {
        if (method !== 'GET') {
          sendJson(response, 405, { ok: false, error: 'method-not-allowed' })
          return
        }
        hub.open(response)
        return
      }

      if (path === '/state') {
        if (method !== 'GET' && method !== 'HEAD') {
          sendJson(response, 405, { ok: false, error: 'method-not-allowed' })
          return
        }
        sendJson(response, 200, snapshot(state))
        return
      }

      if (path === '/asset') {
        if (method !== 'GET' && method !== 'HEAD') {
          sendJson(response, 405, { ok: false, error: 'method-not-allowed' })
          return
        }
        const asset = await describeAsset(state, url.searchParams.get('path') ?? '')
        if (asset === undefined) {
          sendJson(response, 404, { ok: false, error: 'asset-not-available' })
          return
        }
        if (asset.size > MAX_ASSET_BYTES) {
          sendJson(response, 413, { ok: false, error: 'asset-too-large' })
          return
        }
        const bytes = await readFile(asset.target)
        const headers = {
          'content-type': asset.mediaType,
          'content-length': bytes.length,
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        }
        if (asset.mediaType === 'image/svg+xml') {
          headers['content-security-policy'] = "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; sandbox"
        }
        response.writeHead(200, headers)
        response.end(method === 'HEAD' ? undefined : bytes)
        return
      }

      if (path === '/cache') {
        if (method !== 'GET' && method !== 'HEAD') {
          sendJson(response, 405, { ok: false, error: 'method-not-allowed' })
          return
        }
        if (state.cache === undefined) {
          sendJson(response, 503, { ok: false, error: 'cache-unavailable' })
          return
        }
        const data = await state.cache.list()
        const active = new Set(state.pending.keys())
        sendJson(response, 200, {
          ok: true,
          entries: data.entries.map(entry => ({ ...entry, active: active.has(entry.id) })),
          totalBytes: data.totalBytes,
        })
        return
      }

      if (path === '/cache/file') {
        if (method !== 'GET' && method !== 'HEAD') {
          sendJson(response, 405, { ok: false, error: 'method-not-allowed' })
          return
        }
        if (state.cache === undefined) {
          sendJson(response, 503, { ok: false, error: 'cache-unavailable' })
          return
        }
        let found
        try {
          found = await state.cache.read(url.searchParams.get('id') ?? '', url.searchParams.get('file') ?? '')
        } catch (error) {
          const code = error instanceof Error ? error.message : 'cache-file-missing'
          sendJson(response, code === 'cache-file-too-large' ? 413 : 404, { ok: false, error: code })
          return
        }
        const asciiName = found.name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')
        const headers = {
          'content-type': found.mediaType,
          'content-length': found.size,
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'content-disposition': `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(found.name)}`,
        }
        response.writeHead(200, headers)
        if (method === 'HEAD') {
          response.end()
          return
        }
        response.end(await readFile(found.path))
        return
      }

      if (path === '/cache/delete' || path === '/cache/clear') {
        if (method !== 'POST') {
          sendJson(response, 405, { ok: false, error: 'method-not-allowed' })
          return
        }
        if (state.cache === undefined) {
          sendJson(response, 503, { ok: false, error: 'cache-unavailable' })
          return
        }
        const body = await readGuardedJson(ctx, request, response)
        if (body === undefined) return
        if (path === '/cache/clear') {
          if (body.confirm !== 'clear-all') {
            sendJson(response, 400, { ok: false, error: 'confirm-required' })
            return
          }
          const result = await state.cache.clear(new Set(state.pending.keys()))
          ctx.logger.info(`companion cache cleared ${result.removed} entries (${result.freedBytes} bytes)`)
          sendJson(response, 200, { ok: true, ...result })
          return
        }
        if (body.confirm !== 'delete') {
          sendJson(response, 400, { ok: false, error: 'confirm-required' })
          return
        }
        const id = typeof body.id === 'string' ? body.id : ''
        const file = typeof body.file === 'string' && body.file.length > 0 ? body.file : undefined
        if (state.pending.has(id)) {
          sendJson(response, 409, { ok: false, error: 'cache-entry-active' })
          return
        }
        try {
          const result = await state.cache.remove(id, file)
          ctx.logger.info(`companion cache removed ${file ?? id} (${result.freedBytes} bytes)`)
          sendJson(response, 200, { ok: true, ...result })
        } catch (error) {
          const code = error instanceof Error ? error.message : 'cache-delete-failed'
          const status = code === 'cache-entry-missing' || code === 'cache-file-missing' ? 404 : 400
          sendJson(response, status, { ok: false, error: code })
        }
        return
      }

      if (path === '/thread') {
        if (method !== 'GET' && method !== 'HEAD') {
          sendJson(response, 405, { ok: false, error: 'method-not-allowed' })
          return
        }
        const thread = state.threads.get(url.searchParams.get('id') ?? '')
        if (thread === undefined) {
          sendJson(response, 404, { ok: false, error: 'unknown-thread' })
          return
        }
        sendJson(response, 200, { ok: true, thread: threadViewOf(thread, true, state.answerTimeoutMs) })
        return
      }

      if (path === '/forget' || path === '/forget-all') {
        if (method !== 'POST') {
          sendJson(response, 405, { ok: false, error: 'method-not-allowed' })
          return
        }
        const body = await readGuardedJson(ctx, request, response)
        if (body === undefined) return
        let removed = 0
        if (path === '/forget-all') {
          for (const thread of [...state.threads.values()]) {
            if (!thread.closed) continue
            state.threads.delete(thread.id)
            removed += 1
          }
        } else {
          const thread = state.threads.get(typeof body.id === 'string' ? body.id : '')
          if (thread === undefined) {
            sendJson(response, 400, { ok: false, error: 'unknown-thread' })
            return
          }
          if (!thread.closed) {
            // A live conversation is not history: end it first.
            sendJson(response, 409, { ok: false, error: 'thread-still-open' })
            return
          }
          state.threads.delete(thread.id)
          removed = 1
        }
        if (removed > 0) announce(state)
        sendJson(response, 200, { ok: true, removed })
        return
      }

      if (path === '/answer' || path === '/dismiss') {
        const isAnswer = path === '/answer'
        // Every mutation is a guarded POST. The former GET answer escape hatch
        // let a cross-site GET (and DNS rebinding) change state without the
        // origin/content-type policy below.
        if (method !== 'POST') {
          sendJson(response, 405, { ok: false, error: 'method-not-allowed' })
          return
        }
        const body = await readGuardedJson(ctx, request, response)
        if (body === undefined) return
        const id = typeof body.id === 'string' ? body.id : ''
        const result = isAnswer
          ? await answerPending(ctx, state, id, body.text, body.attachments)
          : dismissPending(state, id)
        if (result.ok) ctx.logger.info(`companion delegation ${result.id} ${isAnswer ? 'answered' : 'dismissed'}`)
        sendJson(response, result.ok ? 200 : (typeof result.status === 'number' ? result.status : 400), result)
        return
      }

      sendJson(response, 404, { ok: false, error: 'not-found' })
    } catch (error) {
      ctx.logger.warn(`companion dispatch route failed: ${error instanceof Error ? error.message : String(error)}`)
      if (!response.headersSent) sendJson(response, 500, { ok: false, error: 'internal' })
      else response.end()
    }
  }
}

/**
 * Install the provider, and the answer surface when a Web carrier is present.
 * @param ctx - owning Host context.
 */
export function apply (ctx, config) {
  const options = resolvePluginConfig(config)
  const cacheRoots = new Set([process.cwd()])
  for (const root of options.cacheImportRoots) cacheRoots.add(root)
  try {
    const workingDirectory = ctx.get('workingDirectory')
    if (workingDirectory !== undefined && typeof workingDirectory.defaultDirectory === 'string') {
      cacheRoots.add(workingDirectory.defaultDirectory)
    }
  } catch {
    // The service is optional; the task cwd is imported when a delegation starts.
  }
  const state = {
    pending: new Map(),
    threads: new Map(),
    announce: undefined,
    answerTimeoutMs: options.answerTimeoutMs,
    maxAnswerChars: options.maxAnswerChars,
    cache: new CacheStore({ file: cacheIndexFile(), logger: ctx.logger, roots: [...cacheRoots] }),
  }
  // The synthetic route is what makes a continuable `spawn` child answerable:
  // without it, a local child's turns would go to a real model instead. It is
  // registered whenever `llm` exists; `streamThread` fails fast if no answer
  // surface is present, so a headless `consult_thread` cannot park for an hour.
  ctx.inject(['llm'], (llmCtx) => {
    try {
      llmCtx.effect(() => {
        const release = llmCtx.llm.registerAdapter([THREAD_ROUTE], createAdapter(llmCtx, state))
        state.routeLive = true
        state.routeError = undefined
        llmCtx.logger.info(`companion synthetic model route registered: ${THREAD_ROUTE}`)
        return () => {
          state.routeLive = false
          release()
        }
      }, 'companion-dispatch: thread route')
    } catch (error) {
      state.routeError = error instanceof Error ? error.message : String(error)
      llmCtx.logger.warn(`companion synthetic model route failed: ${state.routeError}`)
    }
  })
  // The Web carrier is the answer surface: without it a delegation can never be
  // answered, so the provider — and with it the model-facing `consult` tool —
  // is registered only while that surface exists. Missing surface in a headless
  // profile therefore removes the tool instead of exposing a guaranteed hang.
  ctx.inject(['webServer'], (webCtx) => {
    const hub = createHub(state)
    // Routes first: the answer surface must exist before the provider that
    // creates answerable runs is registered.
    webCtx.effect(() => {
      const unregister = webCtx.webServer.register({
        kind: 'prefix',
        path: ROUTE_PREFIX,
        handler: createRoute(webCtx, state, hub),
      })
      state.announce = () => hub.publish()
      try {
        webCtx.logger.info(`companion inbox page: ${webCtx.webServer.getOrigin()}${ROUTE_PREFIX}/`)
      } catch {
        // An origin is unavailable only before the listener binds.
      }
      return () => {
        unregister()
        hub.closeAll()
        state.announce = undefined
      }
    }, 'companion-dispatch: routes')
    // Disabling or reloading this plugin discards the plugin instance and every
    // pending entry with it. Settle both kinds: a parked child loop or a
    // delegating parent must not wait for the answer window after the surface
    // is gone. Runs are settled before the provider is removed (effects unwind
    // in reverse registration order).
    webCtx.effect(() => () => {
      for (const entry of [...state.pending.values()]) {
        if (entry.kind === 'turn') {
          const thread = state.threads.get(entry.threadId)
          if (thread !== undefined) {
            finishTurn(state, thread, entry, { kind: 'failed', message: TEARDOWN_MESSAGE })
            continue
          }
        }
        settle(state, entry, { output: [], stopReason: 'aborted', diagnostic: TEARDOWN_MESSAGE })
      }
    }, 'companion-dispatch: pending teardown')
    webCtx.effect(
      () => webCtx.subagents.registerProvider(createProvider(webCtx, state)),
      'companion-dispatch: provider',
    )
  })
}

/** Test-only helpers; not part of the plugin contract. */
export const __test = {
  lastUserText,
  inside,
  safeName,
  referencedAssets,
  isContextSnapshot,
  isAuxiliaryRequest,
  createTurn,
  resolvePluginConfig,
  createRoute,
  describeAsset,
  answerPending,
  dismissPending,
  streamThread,
  textOf,
}
