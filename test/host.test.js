import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { __test } from '../index.js'
import { CacheStore } from '../lib/cache.js'

const {
  createRoute,
  describeAsset,
  answerPending,
  dismissPending,
  streamThread,
} = __test

const ORIGIN = 'http://127.0.0.1:58800'
const logger = { info () {}, warn () {} }
const ctx = { logger, webServer: { getOrigin: () => ORIGIN } }
const hub = { open () {}, publish () {}, closeAll () {} }

function state (overrides = {}) {
  return {
    pending: new Map(),
    threads: new Map(),
    announce: undefined,
    answerTimeoutMs: 3600000,
    maxAnswerChars: 20000,
    cache: undefined,
    ...overrides,
  }
}

function request ({ method = 'GET', url = '/', headers = {}, body } = {}) {
  const req = { method, url, headers }
  if (body !== undefined) {
    req[Symbol.asyncIterator] = async function * () {
      yield Buffer.from(body)
    }
  }
  return req
}

function response () {
  const res = {
    status: 0,
    headers: {},
    chunks: [],
    headersSent: false,
    writeHead (status, headers) {
      this.status = status
      Object.assign(this.headers, headers)
      this.headersSent = true
    },
    write (chunk) {
      this.chunks.push(Buffer.from(chunk))
    },
    end (chunk) {
      if (chunk !== undefined) this.chunks.push(Buffer.from(chunk))
    },
    on () {},
    get body () {
      return Buffer.concat(this.chunks).toString('utf8')
    },
  }
  return res
}

async function call (route, options) {
  const res = response()
  await route(request(options), res)
  return res
}

function post (url, body, headers = {}) {
  return {
    method: 'POST',
    url,
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  }
}

test('route: state, page, redirect, and missing routes', async (t) => {
  const route = createRoute(ctx, state(), hub)
  const stateResponse = await call(route, { url: '/companion-dispatch/state' })
  assert.equal(stateResponse.status, 200)
  assert.equal(JSON.parse(stateResponse.body).ok, true)

  const page = await call(route, { url: '/companion-dispatch/' })
  assert.equal(page.status, 200)
  assert.match(page.body, /<!doctype html>/i)

  const redirect = await call(route, { url: '/companion-dispatch' })
  assert.equal(redirect.status, 308)
  assert.equal(redirect.headers.location, '/companion-dispatch/')

  assert.equal((await call(route, { url: '/companion-dispatch/nope' })).status, 404)
  assert.equal((await call(route, { url: '/companion-dispatch/thread?id=x' })).status, 404)
  assert.equal((await call(route, { url: '/companion-dispatch/asset?path=x' })).status, 404)
})

test('route: request policy for mutations', async (t) => {
  const route = createRoute(ctx, state(), hub)
  assert.equal((await call(route, { url: '/companion-dispatch/answer' })).status, 405)

  const noJson = await call(route, {
    method: 'POST',
    url: '/companion-dispatch/answer',
    headers: { 'content-type': 'text/plain' },
    body: '{}',
  })
  assert.equal(noJson.status, 415)
  assert.equal(JSON.parse(noJson.body).error, 'json-required')

  const foreign = await call(route, post('/companion-dispatch/answer', { id: 'x', text: 'y' }, {
    origin: 'http://evil.example:58800',
  }))
  assert.equal(foreign.status, 403)
  assert.equal(JSON.parse(foreign.body).error, 'foreign-origin')

  const localhost = await call(route, post('/companion-dispatch/answer', { id: 'x', text: 'y' }, {
    origin: 'http://localhost:58800',
  }))
  assert.equal(localhost.status, 400)
  assert.equal(JSON.parse(localhost.body).error, 'unknown-delegation')

  const forget = await call(route, post('/companion-dispatch/forget', { id: 'x' }))
  assert.equal(forget.status, 400)
  assert.equal(JSON.parse(forget.body).error, 'unknown-thread')
})

test('cache routes: list, download, confirm, active protection, delete', async () => {
  const base = await mkdtemp(join(tmpdir(), 'companion-cache-routes-'))
  try {
    const id = '44444444-4444-4444-8444-444444444444'
    const outbox = join(base, '.companion', 'outbox', id)
    await mkdir(outbox, { recursive: true })
    const file = join(outbox, '1-note.txt')
    await writeFile(file, 'cache-body')
    const cache = new CacheStore({ file: join(base, 'cache.json'), logger })
    await cache.ready
    await cache.record(
      { id, kind: 'task', label: 'cache route test', cwd: base, createdAt: Date.now() },
      { paths: [file], directory: outbox },
    )

    const s = state({ cache })
    const route = createRoute(ctx, s, hub)

    const listed = await call(route, { url: '/companion-dispatch/cache' })
    assert.equal(listed.status, 200)
    const listBody = JSON.parse(listed.body)
    assert.equal(listBody.entries.length, 1)
    assert.equal(listBody.entries[0].files[0].name, '1-note.txt')

    const download = await call(route, { url: `/companion-dispatch/cache/file?id=${id}&file=1-note.txt` })
    assert.equal(download.status, 200)
    assert.equal(download.body, 'cache-body')
    assert.match(download.headers['content-disposition'], /^attachment;/)

    const noConfirm = await call(route, post('/companion-dispatch/cache/delete', { id }))
    assert.equal(noConfirm.status, 400)
    assert.equal(JSON.parse(noConfirm.body).error, 'confirm-required')

    s.pending.set(id, { kind: 'task' })
    const active = await call(route, post('/companion-dispatch/cache/delete', { id, confirm: 'delete' }))
    assert.equal(active.status, 409)
    assert.equal(JSON.parse(active.body).error, 'cache-entry-active')

    s.pending.delete(id)
    const removed = await call(route, post('/companion-dispatch/cache/delete', { id, confirm: 'delete' }))
    assert.equal(removed.status, 200)
    assert.equal(JSON.parse(removed.body).removed, true)
    await assert.rejects(() => readFile(file))
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('cache clear skips active entries', async () => {
  const base = await mkdtemp(join(tmpdir(), 'companion-cache-clear-'))
  try {
    const activeId = '55555555-5555-4555-8555-555555555555'
    const idleId = '66666666-6666-4666-8666-666666666666'
    const cache = new CacheStore({ file: join(base, 'cache.json'), logger })
    await cache.ready
    for (const id of [activeId, idleId]) {
      const outbox = join(base, '.companion', 'outbox', id)
      await mkdir(outbox, { recursive: true })
      const file = join(outbox, '1-a.txt')
      await writeFile(file, id)
      await cache.record(
        { id, kind: 'task', label: id, cwd: base, createdAt: Date.now() },
        { paths: [file], directory: outbox },
      )
    }
    const s = state({ cache })
    s.pending.set(activeId, { kind: 'task' })
    const route = createRoute(ctx, s, hub)
    const response = await call(route, post('/companion-dispatch/cache/clear', { confirm: 'clear-all' }))
    assert.equal(response.status, 200)
    const body = JSON.parse(response.body)
    assert.equal(body.removed, 1)
    assert.equal(body.skipped, 1)
    await assert.rejects(() => readFile(join(base, '.companion', 'outbox', idleId, '1-a.txt')))
    assert.equal(await readFile(join(base, '.companion', 'outbox', activeId, '1-a.txt'), 'utf8'), activeId)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('describeAsset: referenced file inside the owning cwd only', async () => {
  const base = await mkdtemp(join(tmpdir(), 'companion-asset-'))
  try {
    const root = join(base, 'root')
    await mkdir(root)
    const inside = join(root, 'inside.txt')
    const other = join(root, 'other.txt')
    const outside = join(base, 'outside.txt')
    await writeFile(inside, 'inside')
    await writeFile(other, 'other')
    await writeFile(outside, 'outside')

    const s = state()
    s.pending.set('entry-1', {
      kind: 'task',
      cwd: root,
      assets: [{ path: inside }],
    })

    const good = await describeAsset(s, inside)
    assert.ok(good !== undefined)
    assert.equal(good.mediaType, 'text/plain; charset=utf-8')
    assert.equal(await describeAsset(s, other), undefined)
    assert.equal(await describeAsset(s, outside), undefined)
    assert.equal(await describeAsset(s, 'relative.txt'), undefined)
    assert.equal(await describeAsset(s, join(root, 'missing.txt')), undefined)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('answerPending: writes attachments and settles a task once', async () => {
  const base = await mkdtemp(join(tmpdir(), 'companion-answer-'))
  try {
    let settled
    const entry = {
      id: 'task-1',
      kind: 'task',
      cwd: base,
      assets: [],
      done: false,
      timer: undefined,
      answering: false,
      parentSessionId: 'parent-1',
      resolve: result => { settled = result },
    }
    const s = state()
    s.pending.set(entry.id, entry)
    const data = Buffer.from('attachment-ok').toString('base64')
    const result = await answerPending(ctx, s, entry.id, 'hello', [{ name: 'note.txt', data }])
    assert.equal(result.ok, true)
    assert.equal(entry.done, true)
    assert.equal(s.pending.size, 0)
    assert.equal(settled.stopReason, 'completed')
    assert.match(settled.output[0].text, /hello/)
    assert.match(settled.output[0].text, /附件：/)

    const outbox = join(base, '.companion', 'outbox', entry.id)
    assert.deepEqual(await readdir(outbox), ['1-note.txt'])
    assert.equal(await readFile(join(outbox, '1-note.txt'), 'utf8'), 'attachment-ok')
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('answerPending: rejects over-length, concurrent, and settled answers', async () => {
  const base = await mkdtemp(join(tmpdir(), 'companion-answer-'))
  try {
    const make = (overrides) => ({
      id: 'task-2',
      kind: 'task',
      cwd: base,
      assets: [],
      done: false,
      timer: undefined,
      answering: false,
      parentSessionId: 'parent-1',
      resolve () {},
      ...overrides,
    })
    const s = state({ maxAnswerChars: 4 })
    const entry = make({})
    s.pending.set(entry.id, entry)

    assert.equal((await answerPending(ctx, s, entry.id, '12345', undefined)).error, 'answer-too-long')
    assert.equal(entry.done, false)
    entry.answering = true
    assert.equal((await answerPending(ctx, s, entry.id, 'ok', undefined)).error, 'answer-in-progress')
    entry.answering = false
    entry.done = true
    assert.equal((await answerPending(ctx, s, entry.id, 'ok', undefined)).error, 'settled-already')
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('answerPending records attachments in the cache index', async () => {
  const base = await mkdtemp(join(tmpdir(), 'companion-answer-cache-'))
  try {
    const id = '77777777-7777-4777-8777-777777777777'
    const cache = new CacheStore({ file: join(base, 'cache.json'), logger })
    await cache.ready
    const entry = {
      id,
      kind: 'task',
      label: 'cache answer test',
      cwd: base,
      createdAt: Date.now(),
      done: false,
      timer: undefined,
      answering: false,
      parentSessionId: 'parent-1',
      resolve () {},
    }
    const s = state({ cache })
    s.pending.set(id, entry)
    const data = Buffer.from('cache-file').toString('base64')
    const result = await answerPending(ctx, s, id, 'hello', [{ name: 'a.txt', data }])
    assert.equal(result.ok, true)
    const listed = await cache.list()
    assert.equal(listed.entries.length, 1)
    assert.equal(listed.entries[0].files[0].name, '1-a.txt')
    assert.equal(listed.entries[0].files[0].size, 10)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('dismissPending: closes idle threads and ends a waiting turn', () => {
  const idleState = state()
  const idle = {
    id: 'thread-idle',
    label: 'idle',
    createdAt: 1,
    cwd: undefined,
    closed: false,
    awaiting: undefined,
    transcript: [],
  }
  idleState.threads.set(idle.id, idle)
  assert.equal(dismissPending(idleState, idle.id).ok, true)
  assert.equal(idle.closed, true)

  const turnState = state()
  let settled
  const turn = {
    id: 'turn-1',
    kind: 'turn',
    threadId: 'thread-busy',
    done: false,
    timer: undefined,
    resolve: result => { settled = result },
  }
  const busy = {
    id: 'thread-busy',
    label: 'busy',
    createdAt: 2,
    cwd: undefined,
    closed: false,
    awaiting: turn.id,
    transcript: [],
  }
  turnState.threads.set(busy.id, busy)
  turnState.pending.set(turn.id, turn)
  assert.equal(dismissPending(turnState, turn.id).ok, true)
  assert.equal(turn.done, true)
  assert.equal(turnState.pending.size, 0)
  assert.equal(busy.closed, true)
  assert.equal(settled.kind, 'closed')
})

test('streamThread: fails fast when there is no answer surface', async () => {
  const chunks = []
  for await (const chunk of streamThread(ctx, state(), { messages: [] })) chunks.push(chunk)
  const finish = chunks.at(-1)
  assert.equal(finish.type, 'finish')
  assert.equal(finish.reason.kind, 'error')
  assert.equal(finish.reason.failure.code, 'COMPANION_NO_SURFACE')
})
