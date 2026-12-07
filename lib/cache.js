/**
 * Companion attachment cache.
 *
 * Outbound attachments live beside the task that produced them, under
 * `<task cwd>/.companion/outbox/<entry id>`. That layout is kept for
 * compatibility with the paths the delegating agent already received, so a
 * small per-profile index records where those outboxes are and what they hold.
 * The index is the only thing this module trusts for listing and deletion;
 * every path is re-validated against its own `.companion/outbox` on use.
 *
 * @module dsh-companion-dispatch/cache
 */
import { mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'

const INDEX_VERSION = 1
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAX_FILE_BYTES = 8 * 1024 * 1024

const MEDIA_TYPES = {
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

/** Whether one resolved path sits strictly inside a directory. */
export function inside (root, target) {
  const base = resolve(root)
  const relation = relative(base, target)
  return relation.length > 0 && !relation.startsWith('..') && !isAbsolute(relation)
}

/**
 * Whether a directory is a plugin outbox root: `<...>/.companion/outbox`.
 * This is the root that holds one directory per entry.
 */
export function isOutboxDirectory (path) {
  const outbox = resolve(path)
  return basename(outbox) === 'outbox' && basename(dirname(outbox)) === '.companion'
}

/**
 * Whether a directory is one entry's outbox:
 * `<...>/.companion/outbox/<entry id>`.
 */
export function isOutboxEntryDirectory (path) {
  const entry = resolve(path)
  return basename(dirname(entry)) === 'outbox' && basename(dirname(dirname(entry))) === '.companion'
}

/** Media type used for a downloadable cache file. */
export function mediaTypeOf (name) {
  return MEDIA_TYPES[extname(name).toLowerCase()] ?? 'application/octet-stream'
}

/** A safe index entry name; file names come from `safeName` at write time. */
function safeIndexName (name) {
  return typeof name === 'string' && name.length > 0 && basename(name) === name && name !== '.' && name !== '..'
}

/**
 * One per-profile attachment index plus the file operations behind the cache
 * page. Construction starts loading asynchronously; every public method awaits
 * that load. Writes are serialized so concurrent answers cannot corrupt the
 * index.
 */
export class CacheStore {
  constructor ({ file, logger = console, root, roots, maxFileBytes = MAX_FILE_BYTES } = {}) {
    if (typeof file !== 'string' || file.length === 0) throw new TypeError('cache index file is required')
    this.file = resolve(file)
    this.logger = logger
    this.maxFileBytes = maxFileBytes
    this.entries = new Map()
    this.roots = [...new Set([
      ...(Array.isArray(roots) ? roots : []),
      ...(typeof root === 'string' && root.length > 0 ? [root] : []),
    ].filter(value => typeof value === 'string' && value.length > 0).map(value => resolve(value)))]
    this.importedRoots = new Set()
    this.queue = Promise.resolve()
    this.ready = this.initialize()
  }

  async initialize () {
    await this.load()
    for (const root of this.roots) {
      try {
        await this.importRoot(root)
      } catch (error) {
        this.logger.warn?.(`companion cache: import ${root} failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  async load () {
    try {
      const text = await readFile(this.file, 'utf8')
      const parsed = JSON.parse(text)
      if (parsed === null || typeof parsed !== 'object' || parsed.version !== INDEX_VERSION
        || parsed.entries === null || typeof parsed.entries !== 'object' || Array.isArray(parsed.entries)) {
        throw new Error('unsupported cache index shape')
      }
      for (const [id, value] of Object.entries(parsed.entries)) {
        if (!UUID.test(id) || value === null || typeof value !== 'object') continue
        if (typeof value.outbox !== 'string' || !Array.isArray(value.files)) continue
        const files = value.files.filter(file =>
          file !== null && typeof file === 'object'
          && safeIndexName(file.name)
          && Number.isSafeInteger(file.size) && file.size >= 0
          && Number.isFinite(file.mtime))
        this.entries.set(id, {
          id,
          kind: typeof value.kind === 'string' ? value.kind : 'task',
          label: typeof value.label === 'string' ? value.label : '',
          cwd: typeof value.cwd === 'string' ? value.cwd : '',
          outbox: value.outbox,
          createdAt: Number.isFinite(value.createdAt) ? value.createdAt : Date.now(),
          settledAt: Number.isFinite(value.settledAt) ? value.settledAt : Date.now(),
          ...(typeof value.threadId === 'string' ? { threadId: value.threadId } : {}),
          files: files.map(file => ({ name: file.name, size: file.size, mtime: file.mtime })),
        })
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        this.logger.warn?.(`companion cache: ignoring unreadable index: ${error instanceof Error ? error.message : String(error)}`)
        try {
          await rename(this.file, `${this.file}.corrupt-${Date.now()}`)
        } catch {
          // A missing or locked index still starts empty.
        }
      }
    }
  }

  async persist () {
    const write = async () => {
      await mkdir(dirname(this.file), { recursive: true })
      const temporary = `${this.file}.${process.pid}.${Date.now()}.tmp`
      const text = JSON.stringify({
        version: INDEX_VERSION,
        entries: Object.fromEntries(this.entries),
      }, null, 2)
      await writeFile(temporary, text, 'utf8')
      try {
        await rename(temporary, this.file)
      } catch (error) {
        // Windows can refuse a replace while another process holds the target.
        try {
          await rm(this.file, { force: true })
          await rename(temporary, this.file)
        } catch (fallbackError) {
          await rm(temporary, { force: true }).catch(() => {})
          throw fallbackError ?? error
        }
      }
    }
    this.queue = this.queue.then(write, write)
    return this.queue
  }

  /** Record one answered entry's files. Called after the answer settles. */
  async record (entry, written) {
    await this.ready
    if (written === undefined || !Array.isArray(written.paths) || written.paths.length === 0) return
    if (typeof written.directory !== 'string') return
    const outbox = resolve(written.directory)
    if (!isOutboxEntryDirectory(outbox)) {
      this.logger.warn?.(`companion cache: refusing non-outbox path ${outbox}`)
      return
    }
    const files = []
    for (const path of written.paths) {
      try {
        const info = await stat(path)
        if (!info.isFile()) continue
        files.push({ name: basename(path), size: info.size, mtime: info.mtimeMs })
      } catch {
        // A file that vanished before indexing simply is not listed.
      }
    }
    if (files.length === 0) return
    this.entries.set(entry.id, {
      id: entry.id,
      kind: entry.kind,
      label: typeof entry.label === 'string' ? entry.label : '',
      cwd: typeof entry.cwd === 'string' ? entry.cwd : '',
      outbox,
      createdAt: Number.isFinite(entry.createdAt) ? entry.createdAt : Date.now(),
      settledAt: Date.now(),
      ...(typeof entry.threadId === 'string' ? { threadId: entry.threadId } : {}),
      files,
    })
    await this.persist()
  }

  /** Read-only listing for the cache page. */
  async list () {
    await this.ready
    const entries = [...this.entries.values()]
      .sort((left, right) => (right.settledAt ?? right.createdAt) - (left.settledAt ?? left.createdAt))
      .map(entry => ({
        id: entry.id,
        kind: entry.kind,
        label: entry.label,
        cwd: entry.cwd,
        createdAt: entry.createdAt,
        settledAt: entry.settledAt,
        ...(entry.threadId === undefined ? {} : { threadId: entry.threadId }),
        files: entry.files.map(file => ({ ...file })),
        bytes: entry.files.reduce((sum, file) => sum + file.size, 0),
      }))
    return {
      entries,
      totalBytes: entries.reduce((sum, entry) => sum + entry.bytes, 0),
    }
  }

  /**
   * Validate one entry's outbox. Returns the real outbox path, or undefined
   * when the index points somewhere outside the plugin's namespace.
   */
  async safeOutbox (entry) {
    const lexical = resolve(entry.outbox)
    if (!isOutboxEntryDirectory(lexical)) return undefined
    try {
      const real = await realpath(lexical)
      if (!isOutboxEntryDirectory(real)) return undefined
      return real
    } catch {
      return undefined
    }
  }

  /** Validate one file inside an already-real outbox. */
  async safeFile (outbox, name) {
    if (!safeIndexName(name)) return undefined
    const target = join(outbox, name)
    try {
      const real = await realpath(target)
      if (!inside(outbox, real)) return undefined
      const info = await stat(real)
      if (!info.isFile()) return undefined
      return { path: real, name, size: info.size }
    } catch {
      return undefined
    }
  }

  /** Download metadata for one listed file. */
  async read (id, name) {
    await this.ready
    const entry = this.entries.get(id)
    if (entry === undefined) throw new Error('cache-entry-missing')
    if (!safeIndexName(name) || !entry.files.some(file => file.name === name)) {
      throw new Error('cache-file-missing')
    }
    const outbox = await this.safeOutbox(entry)
    if (outbox === undefined) throw new Error('cache-path-invalid')
    const file = await this.safeFile(outbox, name)
    if (file === undefined) throw new Error('cache-file-missing')
    if (file.size > this.maxFileBytes) throw new Error('cache-file-too-large')
    return { ...file, mediaType: mediaTypeOf(name) }
  }

  /**
   * Hard-delete one file or one whole entry.
   * @returns {{ removed: boolean, freedBytes: number }}
   */
  async remove (id, name) {
    await this.ready
    const entry = this.entries.get(id)
    if (entry === undefined) throw new Error('cache-entry-missing')
    const outbox = await this.safeOutbox(entry)
    if (outbox === undefined) {
      this.entries.delete(id)
      await this.persist()
      return { removed: true, freedBytes: 0 }
    }
    if (name !== undefined) {
      const file = entry.files.find(candidate => candidate.name === name)
      if (file === undefined) throw new Error('cache-file-missing')
      const target = await this.safeFile(outbox, name)
      if (target === undefined) throw new Error('cache-file-missing')
      await rm(target.path, { force: true })
      entry.files = entry.files.filter(candidate => candidate.name !== name)
      if (entry.files.length === 0) {
        this.entries.delete(id)
        await rm(outbox, { recursive: true, force: true }).catch(() => {})
      }
      await this.persist()
      return { removed: true, freedBytes: target.size }
    }
    const freedBytes = entry.files.reduce((sum, file) => sum + file.size, 0)
    await rm(outbox, { recursive: true, force: true })
    this.entries.delete(id)
    await this.persist()
    return { removed: true, freedBytes }
  }

  /**
   * Hard-delete every indexed entry except `skip` (active entry ids).
   * @returns {{ removed: number, skipped: number, freedBytes: number }}
   */
  async clear (skip = new Set()) {
    await this.ready
    let removed = 0
    let skipped = 0
    let freedBytes = 0
    for (const id of [...this.entries.keys()]) {
      if (skip.has(id)) {
        skipped += 1
        continue
      }
      try {
        const result = await this.remove(id)
        if (result.removed) {
          removed += 1
          freedBytes += result.freedBytes
        }
      } catch (error) {
        this.logger.warn?.(`companion cache: failed to remove ${id}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return { removed, skipped, freedBytes }
  }

  /**
   * Best-effort import of outbox directories that predate the index. Only the
   * plugin's own `<root>/.companion/outbox/<uuid>` shape is imported.
   */
  async importRoot (root) {
    const normalized = resolve(root)
    if (this.importedRoots.has(normalized)) return
    const outboxRoot = resolve(normalized, '.companion', 'outbox')
    let directories
    try {
      directories = await readdir(outboxRoot, { withFileTypes: true })
    } catch {
      return
    }
    this.importedRoots.add(normalized)
    let changed = false
    for (const directory of directories) {
      if (!directory.isDirectory() || !UUID.test(directory.name) || this.entries.has(directory.name)) continue
      const outbox = join(outboxRoot, directory.name)
      let files
      try {
        files = await readdir(outbox, { withFileTypes: true })
      } catch {
        continue
      }
      const indexed = []
      for (const file of files) {
        if (!file.isFile()) continue
        try {
          const info = await stat(join(outbox, file.name))
          if (info.isFile()) indexed.push({ name: file.name, size: info.size, mtime: info.mtimeMs })
        } catch {
          // Ignore a file that disappeared during import.
        }
      }
      if (indexed.length === 0) continue
      let info
      try {
        info = await stat(outbox)
      } catch {
        continue
      }
      this.entries.set(directory.name, {
        id: directory.name,
        kind: 'imported',
        label: '历史缓存（未索引）',
        cwd: resolve(root),
        outbox,
        createdAt: info.birthtimeMs || info.mtimeMs,
        settledAt: info.mtimeMs,
        files: indexed,
      })
      changed = true
    }
    if (changed) await this.persist()
  }
}
