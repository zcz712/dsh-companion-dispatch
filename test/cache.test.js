import test from 'node:test'
import assert from 'node:assert/strict'
import { access, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CacheStore, inside, isOutboxDirectory, mediaTypeOf } from '../lib/cache.js'

const logger = { warn () {} }

async function exists (path) {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

async function fixture (id = '11111111-1111-4111-8111-111111111111') {
  const base = await mkdtemp(join(tmpdir(), 'companion-cache-'))
  const root = join(base, 'root')
  const outbox = join(root, '.companion', 'outbox', id)
  await mkdir(outbox, { recursive: true })
  return { base, root, outbox, id, index: join(base, 'cache.json') }
}

function entry (id, root) {
  return { id, kind: 'task', label: `cache ${id}`, cwd: root, createdAt: Date.now() }
}

test('inside and outbox shape are strict', () => {
  const root = process.platform === 'win32' ? 'C:\\root' : '/root'
  const file = process.platform === 'win32' ? 'C:\\root\\a.txt' : '/root/a.txt'
  const sibling = process.platform === 'win32' ? 'C:\\rooted\\a.txt' : '/rooted/a.txt'
  assert.equal(inside(root, file), true)
  assert.equal(inside(root, sibling), false)
  const outbox = join(tmpdir(), 'x', '.companion', 'outbox')
  assert.equal(isOutboxDirectory(outbox), true)
  assert.equal(isOutboxDirectory(join(tmpdir(), 'x', 'outbox')), false)
  assert.equal(mediaTypeOf('a.TXT'), 'text/plain; charset=utf-8')
  assert.equal(mediaTypeOf('a.bin'), 'application/octet-stream')
})

test('record, list, read, and delete one file', async () => {
  const f = await fixture()
  try {
    const file = join(f.outbox, '1-note.txt')
    await writeFile(file, 'cache-note')
    const store = new CacheStore({ file: f.index, logger })
    await store.ready
    await store.record(entry(f.id, f.root), { paths: [file], directory: f.outbox })

    const listed = await store.list()
    assert.equal(listed.entries.length, 1)
    assert.equal(listed.entries[0].files[0].name, '1-note.txt')
    assert.equal(listed.totalBytes, 10)

    const read = await store.read(f.id, '1-note.txt')
    assert.equal(await readFile(read.path, 'utf8'), 'cache-note')
    assert.equal(read.mediaType, 'text/plain; charset=utf-8')

    assert.equal((await store.remove(f.id, '1-note.txt')).freedBytes, 10)
    assert.equal(await exists(file), false)
    assert.equal((await store.list()).entries.length, 0)
  } finally {
    await rm(f.base, { recursive: true, force: true })
  }
})

test('delete a whole entry and persist across store instances', async () => {
  const f = await fixture()
  try {
    const one = join(f.outbox, '1-a.txt')
    const two = join(f.outbox, '2-b.txt')
    await writeFile(one, 'a')
    await writeFile(two, 'bb')
    const store = new CacheStore({ file: f.index, logger })
    await store.ready
    await store.record(entry(f.id, f.root), { paths: [one, two], directory: f.outbox })

    const reopened = new CacheStore({ file: f.index, logger })
    await reopened.ready
    assert.equal((await reopened.list()).entries.length, 1)
    assert.equal((await reopened.remove(f.id)).freedBytes, 3)
    assert.equal(await exists(f.outbox), false)

    const empty = new CacheStore({ file: f.index, logger })
    await empty.ready
    assert.equal((await empty.list()).entries.length, 0)
  } finally {
    await rm(f.base, { recursive: true, force: true })
  }
})

test('clear skips active entries', async () => {
  const f = await fixture()
  try {
    const otherId = '22222222-2222-4222-8222-222222222222'
    const otherOutbox = join(f.root, '.companion', 'outbox', otherId)
    await mkdir(otherOutbox, { recursive: true })
    const activeFile = join(f.outbox, '1-active.txt')
    const idleFile = join(otherOutbox, '1-idle.txt')
    await writeFile(activeFile, 'active')
    await writeFile(idleFile, 'idle')

    const store = new CacheStore({ file: f.index, logger })
    await store.ready
    await store.record(entry(f.id, f.root), { paths: [activeFile], directory: f.outbox })
    await store.record(entry(otherId, f.root), { paths: [idleFile], directory: otherOutbox })

    const result = await store.clear(new Set([f.id]))
    assert.equal(result.removed, 1)
    assert.equal(result.skipped, 1)
    assert.equal(await exists(activeFile), true)
    assert.equal(await exists(idleFile), false)
    assert.equal((await store.list()).entries.length, 1)
  } finally {
    await rm(f.base, { recursive: true, force: true })
  }
})

test('imports known legacy outboxes once', async () => {
  const f = await fixture('33333333-3333-4333-8333-333333333333')
  try {
    await writeFile(join(f.outbox, '1-legacy.txt'), 'legacy')
    const store = new CacheStore({ file: f.index, logger, root: f.root })
    await store.ready
    const listed = await store.list()
    assert.equal(listed.entries.length, 1)
    assert.equal(listed.entries[0].kind, 'imported')
    assert.equal(listed.entries[0].files[0].name, '1-legacy.txt')
  } finally {
    await rm(f.base, { recursive: true, force: true })
  }
})

test('imports every configured root', async () => {
  const f = await fixture('44444444-4444-4444-8444-444444444444')
  const otherRoot = join(f.base, 'other-root')
  const otherId = '55555555-5555-4555-8555-555555555555'
  try {
    await writeFile(join(f.outbox, '1-a.txt'), 'a')
    const otherOutbox = join(otherRoot, '.companion', 'outbox', otherId)
    await mkdir(otherOutbox, { recursive: true })
    await writeFile(join(otherOutbox, '1-b.txt'), 'b')
    const store = new CacheStore({ file: f.index, logger, roots: [f.root, otherRoot] })
    await store.ready
    const listed = await store.list()
    assert.equal(listed.entries.length, 2)
    assert.deepEqual(
      listed.entries.map(entry => entry.files[0].name).sort(),
      ['1-a.txt', '1-b.txt'],
    )
  } finally {
    await rm(f.base, { recursive: true, force: true })
  }
})

test('refuses traversal and out-of-namespace index rows', async () => {
  const f = await fixture()
  try {
    const file = join(f.outbox, '1-note.txt')
    await writeFile(file, 'note')
    const store = new CacheStore({ file: f.index, logger })
    await store.ready
    await store.record(entry(f.id, f.root), { paths: [file], directory: f.outbox })

    await assert.rejects(() => store.read(f.id, '../outside.txt'), /cache-file-missing/)
    await assert.rejects(() => store.remove(f.id, '../outside.txt'), /cache-file-missing/)

    const outside = join(f.base, 'outside.txt')
    await writeFile(outside, 'outside')
    store.entries.set(f.id, {
      id: f.id,
      kind: 'task',
      label: 'tampered',
      cwd: f.root,
      outbox: f.base,
      createdAt: Date.now(),
      settledAt: Date.now(),
      files: [{ name: 'outside.txt', size: 7, mtime: Date.now() }],
    })
    const result = await store.remove(f.id)
    assert.equal(result.freedBytes, 0)
    assert.equal(await exists(outside), true)
    assert.equal((await store.list()).entries.length, 0)
  } finally {
    await rm(f.base, { recursive: true, force: true })
  }
})
