import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { __test } from '../index.js'

const {
  lastUserText,
  inside,
  safeName,
  referencedAssets,
  isContextSnapshot,
  isAuxiliaryRequest,
  createTurn,
  resolvePluginConfig,
  textOf,
} = __test
const GUIDANCE = 'Your final answer is delivered automatically if your parent is still online.'
const WIN = process.platform === 'win32'

function user (text, source) {
  return source === undefined
    ? { role: 'user', content: [{ type: 'text', text }] }
    : { role: 'user', content: [{ type: 'text', text }], source }
}

function assistant (text) {
  return { role: 'assistant', content: [{ type: 'text', text }] }
}

test('first turn: strips the runtime return guidance', () => {
  const messages = [
    { role: 'system', content: [{ type: 'text', text: 'system prompt' }] },
    user('Fix the parser\n\n' + GUIDANCE),
    user('<system-reminder>\nTime sampled while preparing turn 1\n</system-reminder>', { kind: 'runtime-context' }),
  ]
  assert.equal(lastUserText(messages), 'Fix the parser')
})

test('later turn: strips the agent-message framing', () => {
  const messages = [assistant('first answer'), user('Agent lead sent a message: follow up on the diff')]
  assert.equal(lastUserText(messages), 'follow up on the diff')
})

test('skips a context snapshot even without a source kind', () => {
  const messages = [
    user('do the task\n\n' + GUIDANCE),
    user('Time sampled while preparing turn 1, step 1: 2026-12-06\nElapsed since the preceding message: 1s\nCurrent DSH file policy: read-only.'),
  ]
  assert.equal(lastUserText(messages), 'do the task')
})

test('returns empty when there is no user input', () => {
  assert.equal(lastUserText([{ role: 'system', content: [] }]), '')
  assert.equal(lastUserText(undefined), '')
})

test('textOf joins text blocks and ignores the rest', () => {
  assert.equal(textOf([{ type: 'text', text: 'a' }, { type: 'image' }, { type: 'text', text: 'b' }]), 'a\n\nb')
})

test('isContextSnapshot recognizes the runtime snapshot markers', () => {
  assert.equal(isContextSnapshot('Time sampled while preparing turn 1'), true)
  assert.equal(isContextSnapshot('Please fix this build'), false)
})

test('isAuxiliaryRequest separates title/compaction calls from the conversation turn', () => {
  assert.equal(isAuxiliaryRequest({ purpose: 'session-title', messages: [] }), true)
  assert.equal(isAuxiliaryRequest({ system: 'Write a title', messages: [] }), true)
  assert.equal(isAuxiliaryRequest({ messages: [{ role: 'user', content: [] }] }), false)
  assert.equal(isAuxiliaryRequest(undefined), false)
})

test('resolvePluginConfig applies defaults, bounds, and numeric strings', () => {
  assert.deepEqual(resolvePluginConfig(undefined), { answerTimeoutMs: 3600000, maxAnswerChars: 20000, cacheImportRoots: [] })
  assert.deepEqual(resolvePluginConfig({}), { answerTimeoutMs: 3600000, maxAnswerChars: 20000, cacheImportRoots: [] })
  assert.deepEqual(
    resolvePluginConfig({ answerTimeoutMs: 600000, maxAnswerChars: 8000 }),
    { answerTimeoutMs: 600000, maxAnswerChars: 8000, cacheImportRoots: [] },
  )
  assert.equal(resolvePluginConfig({ answerTimeoutMs: '600000' }).answerTimeoutMs, 600000)
  assert.equal(resolvePluginConfig({ answerTimeoutMs: true }).answerTimeoutMs, 3600000)
  assert.equal(resolvePluginConfig({ answerTimeoutMs: -1, maxAnswerChars: 0 }).answerTimeoutMs, 3600000)
  assert.equal(resolvePluginConfig({ answerTimeoutMs: 999999999999 }).answerTimeoutMs, 24 * 60 * 60 * 1000)
  assert.equal(resolvePluginConfig({ maxAnswerChars: 999999999 }).maxAnswerChars, 200000)
  const root = join(process.cwd(), 'cache-root')
  assert.deepEqual(
    resolvePluginConfig({ cacheImportRoots: [root, root, '', 42] }).cacheImportRoots,
    [root],
  )
})

test('createTurn withdraws the pending turn when its signal aborts', async () => {
  const state = {
    pending: new Map(),
    threads: new Map(),
    announce: undefined,
    answerTimeoutMs: 3600000,
    maxAnswerChars: 20000,
  }
  const thread = {
    id: 'thread-1',
    label: 'thread',
    cwd: undefined,
    awaiting: undefined,
    transcript: [],
    closed: false,
    createdAt: Date.now(),
  }
  const ctx = { logger: { info () {}, warn () {} } }
  const controller = new AbortController()
  const { entry, outcome } = createTurn(ctx, state, thread, 'question', controller.signal)
  assert.equal(state.pending.get(entry.id), entry)
  assert.equal(thread.awaiting, entry.id)
  controller.abort()
  const result = await outcome
  assert.equal(result.kind, 'failed')
  assert.equal(entry.done, true)
  assert.equal(state.pending.size, 0)
  assert.equal(thread.awaiting, undefined)
})

test('inside is strict and separator-aware', () => {
  const root = WIN ? 'C:\\root' : '/root'
  const file = WIN ? 'C:\\root\\a.txt' : '/root/a.txt'
  const nested = WIN ? 'C:\\root\\sub\\a.txt' : '/root/sub/a.txt'
  const sibling = WIN ? 'C:\\rooted\\a.txt' : '/rooted/a.txt'
  assert.equal(inside(root, file), true)
  assert.equal(inside(root, nested), true)
  assert.equal(inside(root, sibling), false)
  assert.equal(inside(root, root), false)
})

test('safeName removes traversal and splits by code point', () => {
  assert.equal(safeName('..\\..\\secret.png', 0), 'secret.png')
  assert.equal(safeName('中文 名.png', 0), '中文_名.png')
  assert.equal(safeName('...', 2), 'attachment-3')
  assert.equal(Array.from(safeName('a'.repeat(100) + '.txt', 0)).length, 80)
})

test('referencedAssets keeps the full trailing extension', { skip: !WIN }, () => {
  const assets = referencedAssets('see C:\\tmp\\a.png.txt and C:\\tmp\\b.PNG and C:\\tmp\\c.md, then C:/tmp/d.png')
  assert.deepEqual(assets.map(asset => asset.name), ['a.png.txt', 'b.PNG', 'c.md', 'd.png'])
  assert.equal(assets[0].kind, 'text')
  assert.equal(assets[1].kind, 'image')
})

test('referencedAssets ignores URL paths on POSIX', { skip: WIN }, () => {
  const assets = referencedAssets('see /tmp/shot.png and https://example.com/b.png')
  assert.deepEqual(assets.map(asset => asset.path), ['/tmp/shot.png'])
})

test('referencedAssets caps the list at six entries', { skip: !WIN }, () => {
  const prompt = Array.from({ length: 9 }, (_, index) => `C:\\tmp\\${index}.png`).join(' ')
  assert.equal(referencedAssets(prompt).length, 6)
})
