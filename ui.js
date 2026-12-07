/**
 * Companion inbox — local page behavior.
 *
 * The Host pushes the complete pending list over Server-Sent Events; this
 * script only renders it. A polling fallback keeps the page usable when the
 * stream cannot be established or silently stalls.
 */
(function () {
  'use strict'

  var BASE = '/companion-dispatch'
  var DRAFTS_KEY = 'companion-dispatch.drafts.v1'
  /** Bumped whenever this file changes, so a stale tab is obvious at a glance. */
  var BUILD = '1207a'
  var POLL_MS = 1500
  var STALL_MS = 30000
  var HEARTBEAT_CHECK_MS = 5000
  var MAX_FILES = 3
  var MAX_FILE_BYTES = 4 * 1024 * 1024
  var MAX_TOTAL_BYTES = 8 * 1024 * 1024
  var ERROR_TEXT = {
    'empty-answer': '答复不能为空',
    'answer-too-long': '答复超过 20000 字符',
    'too-many-attachments': '最多 3 个附件',
    'attachment-too-large': '单个附件超过 4 MB',
    'attachments-too-large': '附件合计超过 8 MB',
    'no-working-directory': '这个任务没有可写目录',
    'settled-already': '这条委派已经结束，请刷新页面',
    'answer-in-progress': '另一个页面正在提交这条答复',
    'bad-attachments': '附件数据格式不对',
    'bad-attachment': '附件数据格式不对',
    'unknown-delegation': '找不到这条委派，可能已经结束',
    'unknown-thread': '找不到这条对话',
    'thread-still-open': '对话还没有结束，先结束再移除',
    'json-required': '请求格式不对（需要 application/json）',
    'foreign-origin': '请求来源不被接受，请用 127.0.0.1 或 localhost 打开页面',
    'asset-not-available': '文件不存在或不在可读范围内',
    'asset-too-large': '文件超过 8 MB',
    'method-not-allowed': '请求方法不被允许',
    'cache-unavailable': '缓存索引不可用',
    'cache-entry-active': '这条委派还在进行，暂不能删除',
    'cache-entry-missing': '缓存条目不存在，可能已被删除',
    'cache-file-missing': '附件不存在，可能已被删除',
    'cache-file-too-large': '附件超过 8 MB',
    'cache-path-invalid': '缓存路径校验失败，已拒绝',
    'confirm-required': '需要确认后才能删除',
  }

  function errorText (code) {
    return ERROR_TEXT[code] || code
  }

  var els = {
    list: document.getElementById('list'),
    empty: document.getElementById('empty'),
    count: document.getElementById('count'),
    conn: document.getElementById('conn'),
    connText: document.getElementById('connText'),
    build: document.getElementById('build'),
    cacheToggle: document.getElementById('cacheToggle'),
    cachePanel: document.getElementById('cachePanel'),
    cacheList: document.getElementById('cacheList'),
    cacheTotal: document.getElementById('cacheTotal'),
    cacheRefresh: document.getElementById('cacheRefresh'),
    cacheClear: document.getElementById('cacheClear'),
    cacheClose: document.getElementById('cacheClose'),
  }

  var items = []
  var threads = []
  var drafts = loadDrafts()
  var expandedClosed = loadFlags()
  var transcripts = Object.create(null)
  var groupOpen = false
  try {
    groupOpen = window.localStorage.getItem('companion.closed-open.v1') === '1'
  } catch (error) {
    groupOpen = false
  }
  var attachments = Object.create(null)
  var busy = Object.create(null)
  var cacheData = { entries: [], totalBytes: 0 }
  var cacheLoading = false
  var cacheError = ''
  var signature = ''
  var connState = ''
  var forceRender = true
  var lastMessageAt = 0
  var source = null
  var pollTimer = null

  function loadDrafts () {
    try {
      var raw = window.localStorage.getItem(DRAFTS_KEY)
      if (!raw) return Object.create(null)
      var parsed = JSON.parse(raw)
      return parsed !== null && typeof parsed === 'object' ? parsed : Object.create(null)
    } catch (error) {
      return Object.create(null)
    }
  }

  function saveDrafts () {
    try {
      window.localStorage.setItem(DRAFTS_KEY, JSON.stringify(drafts))
    } catch (error) {
      // A full or disabled storage area costs draft persistence, not delivery.
    }
  }

  /** Which ended conversations are expanded, persisted across reloads. */
  function loadFlags () {
    try {
      var parsed = JSON.parse(window.localStorage.getItem('companion.closed-expanded.v1') || '{}')
      return parsed !== null && typeof parsed === 'object' ? parsed : Object.create(null)
    } catch (error) {
      return Object.create(null)
    }
  }

  function saveFlags () {
    try {
      window.localStorage.setItem('companion.closed-expanded.v1', JSON.stringify(expandedClosed))
      window.localStorage.setItem('companion.closed-open.v1', groupOpen ? '1' : '0')
    } catch (error) {
      // Expansion state is cosmetic.
    }
  }

  function setConn (kind) {
    if (connState === kind) return
    connState = kind
    if (els.conn.className !== 'conn ' + kind) els.conn.className = 'conn ' + kind
    els.connText.textContent = kind === 'live'
      ? '实时连接'
      : kind === 'poll'
        ? '轮询中'
        : '已断开，重试中'
  }

  /**
   * A frame this build cannot read means the plugin changed shape and the page
   * is out of date — exactly the case where silently freezing looks like "the
   * server stopped updating".
   */
  function showStale () {
    connState = 'down'
    els.conn.className = 'conn down'
    els.connText.textContent = '页面版本过旧，请刷新'
  }

  function setStatus (id, text, isError) {
    var node = document.querySelector('[data-status="' + id + '"]')
    if (node === null) return
    node.textContent = text
    node.className = isError ? 'status err' : 'status'
  }

  function ageText (createdAt) {
    var seconds = Math.max(0, Math.round((Date.now() - Number(createdAt || 0)) / 1000))
    if (seconds < 60) return seconds + ' 秒前'
    var minutes = Math.round(seconds / 60)
    if (minutes < 60) return minutes + ' 分钟前'
    return Math.round(minutes / 60) + ' 小时前'
  }

  function remainingText (expiresAt) {
    var left = Number(expiresAt || 0) - Date.now()
    if (left <= 0) return '已超时'
    var total = Math.floor(left / 1000)
    var hours = Math.floor(total / 3600)
    var minutes = Math.floor((total % 3600) / 60)
    var seconds = total % 60
    var pad = function (value) { return value < 10 ? '0' + value : String(value) }
    return hours > 0
      ? hours + ':' + pad(minutes) + ':' + pad(seconds)
      : minutes + ':' + pad(seconds)
  }

  function updateCounters () {
    var ages = els.list.querySelectorAll('[data-created]')
    for (var ageIndex = 0; ageIndex < ages.length; ageIndex += 1) {
      ages[ageIndex].textContent = ageText(ages[ageIndex].getAttribute('data-created'))
    }
    var timers = els.list.querySelectorAll('[data-expires]')
    for (var timerIndex = 0; timerIndex < timers.length; timerIndex += 1) {
      var expiresAt = timers[timerIndex].getAttribute('data-expires')
      var left = Number(expiresAt) - Date.now()
      timers[timerIndex].textContent = '剩余 ' + remainingText(expiresAt)
      timers[timerIndex].className = 'timer' + (left <= 60000 ? ' urgent' : left <= 300000 ? ' warn' : '')
    }
  }

  function updateCount () {
    var waiting = 0
    for (var index = 0; index < threads.length; index += 1) {
      if (threads[index].awaiting) waiting += 1
    }
    var total = items.length + waiting
    els.count.textContent = total === 0 ? '' : total + ' 项待答复'
    document.title = (total === 0 ? '' : '(' + total + ') ') + '同伴收件箱'
  }

  function formatBytes (bytes) {
    if (bytes < 1024) return bytes + ' B'
    if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + ' KB'
    return (bytes / (1024 * 1024)).toFixed(1) + ' MB'
  }

  function assetUrl (path) {
    return BASE + '/asset?path=' + encodeURIComponent(path)
  }

  /** Inline previews for the paths a delegated task references. */
  function buildAssets (item) {
    var assets = Array.isArray(item.assets) ? item.assets : []
    if (assets.length === 0) return null
    var wrap = document.createElement('div')
    wrap.className = 'assets'
    assets.forEach(function (asset) {
      if (asset.kind === 'image') {
        var box = document.createElement('div')
        box.className = 'asset'
        var image = document.createElement('img')
        image.className = 'asset-image'
        image.loading = 'lazy'
        image.alt = asset.name
        image.src = assetUrl(asset.path)
        var caption = document.createElement('div')
        caption.className = 'asset-caption'
        caption.textContent = asset.name
        caption.title = asset.path
        image.addEventListener('error', function () {
          box.classList.add('missing')
          image.remove()
          // Reuse the caption instead of stacking a second one under it.
          caption.textContent = '无法预览：' + asset.name
        })
        box.appendChild(image)
        box.appendChild(caption)
        wrap.appendChild(box)
        return
      }
      if (asset.kind === 'pdf') {
        var link = document.createElement('a')
        link.className = 'asset-link'
        link.href = assetUrl(asset.path)
        link.target = '_blank'
        link.rel = 'noreferrer'
        link.textContent = '打开 ' + asset.name
        wrap.appendChild(link)
        return
      }
      var pre = document.createElement('pre')
      pre.className = 'asset-text'
      pre.hidden = true
      var button = document.createElement('button')
      button.type = 'button'
      button.className = 'ghost small'
      button.textContent = '查看 ' + asset.name
      button.addEventListener('click', function () {
        if (pre.dataset.loaded === '1') {
          pre.hidden = !pre.hidden
          return
        }
        pre.hidden = false
        pre.textContent = '读取中…'
        window.fetch(assetUrl(asset.path), { headers: { accept: 'text/plain' } })
          .then(function (response) {
            if (!response.ok) throw new Error('HTTP ' + response.status)
            return response.text()
          })
          .then(function (text) {
            pre.textContent = text.slice(0, 20000)
            pre.dataset.loaded = '1'
          })
          .catch(function (failure) {
            pre.textContent = '读取失败：' + failure.message
          })
      })
      var holder = document.createElement('div')
      holder.className = 'asset'
      holder.appendChild(button)
      holder.appendChild(pre)
      wrap.appendChild(holder)
    })
    return wrap
  }

  function fillChips (box, id) {
    box.textContent = ''
    var list = attachments[id] || []
    list.forEach(function (file) {
      var chip = document.createElement('span')
      chip.className = 'chip'
      chip.appendChild(document.createTextNode(file.name + ' · ' + formatBytes(file.size)))
      var remove = document.createElement('button')
      remove.type = 'button'
      remove.className = 'chip-x'
      remove.textContent = '×'
      remove.title = '移除附件'
      remove.addEventListener('click', function () {
        var index = list.indexOf(file)
        if (index >= 0) list.splice(index, 1)
        fillChips(box, id)
      })
      chip.appendChild(remove)
      box.appendChild(chip)
    })
  }

  function renderChips (id) {
    var box = document.querySelector('[data-chips="' + id + '"]')
    if (box !== null) fillChips(box, id)
  }

  var pendingFiles = Object.create(null)
  var pendingBytes = Object.create(null)

  function releasePending (id, file) {
    var left = Math.max(0, (pendingFiles[id] || 0) - 1)
    if (left === 0) {
      delete pendingFiles[id]
      delete pendingBytes[id]
      return
    }
    pendingFiles[id] = left
    pendingBytes[id] = Math.max(0, (pendingBytes[id] || 0) - file.size)
  }

  function addFiles (id, fileList) {
    var list = attachments[id] || (attachments[id] = [])
    Array.prototype.slice.call(fileList || []).forEach(function (file) {
      // Reads are asynchronous, so count admitted-but-unread files and bytes
      // too; otherwise selecting six files at once silently bypassed the caps.
      if (list.length + (pendingFiles[id] || 0) >= MAX_FILES) {
        setStatus(id, '最多 ' + MAX_FILES + ' 个附件', true)
        return
      }
      if (file.size > MAX_FILE_BYTES) {
        setStatus(id, file.name + ' 超过 ' + formatBytes(MAX_FILE_BYTES), true)
        return
      }
      var total = pendingBytes[id] || 0
      for (var index = 0; index < list.length; index += 1) total += list[index].size
      if (total + file.size > MAX_TOTAL_BYTES) {
        setStatus(id, '附件合计不能超过 ' + formatBytes(MAX_TOTAL_BYTES), true)
        return
      }
      pendingFiles[id] = (pendingFiles[id] || 0) + 1
      pendingBytes[id] = total + file.size
      var reader = new window.FileReader()
      reader.onload = function () {
        var result = String(reader.result || '')
        var comma = result.indexOf(',')
        list.push({
          name: file.name,
          size: file.size,
          data: comma >= 0 ? result.slice(comma + 1) : '',
        })
        releasePending(id, file)
        renderChips(id)
        setStatus(id, '已添加 ' + list.length + ' 个附件', false)
      }
      reader.onerror = function () {
        releasePending(id, file)
        setStatus(id, '读取失败：' + file.name, true)
      }
      reader.readAsDataURL(file)
    })
  }

  function buildCard (item) {
    var card = document.createElement('div')
    card.className = 'card'

    var meta = document.createElement('div')
    meta.className = 'meta'
    var from = document.createElement('span')
    from.textContent = '来自 ' + (item.parentName || 'lead')
    var age = document.createElement('span')
    age.setAttribute('data-created', String(item.createdAt || 0))
    age.textContent = ageText(item.createdAt)
    var timer = document.createElement('span')
    timer.className = 'timer'
    timer.setAttribute('data-expires', String(item.expiresAt || 0))
    timer.textContent = '剩余 ' + remainingText(item.expiresAt)
    meta.appendChild(from)
    meta.appendChild(age)
    meta.appendChild(timer)
    if (item.cwd) {
      var cwd = document.createElement('span')
      cwd.className = 'cwd'
      cwd.textContent = 'cwd ' + item.cwd
      cwd.title = item.cwd
      meta.appendChild(cwd)
    }
    card.appendChild(meta)

    if (item.label) {
      var label = document.createElement('div')
      label.className = 'label'
      label.textContent = item.label
      card.appendChild(label)
    }

    // A conversation turn reuses this card without repeating the question: the
    // transcript above already shows it, so an empty prompt renders nothing
    // instead of an empty bordered box.
    if (item.prompt) {
      var prompt = document.createElement('div')
      prompt.className = 'prompt'
      prompt.textContent = item.prompt
      card.appendChild(prompt)
    }

    var assets = buildAssets(item)
    if (assets !== null) card.appendChild(assets)

    var field = document.createElement('textarea')
    field.setAttribute('data-id', item.id)
    field.placeholder = '写下你的答复…'
    field.value = drafts[item.id] || ''
    field.rows = 3
    field.addEventListener('input', function () {
      drafts[item.id] = field.value
      saveDrafts()
    })
    field.addEventListener('keydown', function (event) {
      if (event.isComposing) return
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
        event.preventDefault()
        submit(item.id)
      }
    })
    card.appendChild(field)

    var picker = document.createElement('input')
    picker.type = 'file'
    picker.multiple = true
    picker.hidden = true
    picker.addEventListener('change', function () {
      addFiles(item.id, picker.files)
      picker.value = ''
    })
    var pickButton = document.createElement('button')
    pickButton.type = 'button'
    pickButton.className = 'ghost small'
    pickButton.textContent = '添加附件'
    pickButton.title = '最多 3 个，每个不超过 4 MB；会存到本任务目录下'
    pickButton.addEventListener('click', function () { picker.click() })
    // The chip list is its own node: filling it must never clear the picker or
    // the button that sit beside it in the same row.
    var attachRow = document.createElement('div')
    attachRow.className = 'attach'
    var chipList = document.createElement('span')
    chipList.className = 'chips'
    chipList.setAttribute('data-chips', item.id)
    attachRow.appendChild(picker)
    attachRow.appendChild(pickButton)
    // Attachments are stored beside a one-shot task's working directory. A
    // thread turn has no recorded directory of its own, so it offers text only
    // rather than an affordance that would fail on submit.
    if (item.cwd !== null) {
      attachRow.appendChild(chipList)
      card.appendChild(attachRow)
      fillChips(chipList, item.id)
    }

    var row = document.createElement('div')
    row.className = 'row'
    var status = document.createElement('span')
    status.className = 'status'
    status.setAttribute('data-status', item.id)
    status.textContent = 'Ctrl+Enter 发送'
    var send = document.createElement('button')
    send.type = 'button'
    send.textContent = '发送回答'
    send.addEventListener('click', function () { submit(item.id) })
    var dismissButton = document.createElement('button')
    dismissButton.type = 'button'
    dismissButton.className = 'ghost'
    dismissButton.textContent = '放弃'
    dismissButton.title = '立刻以未答复结束这次委派'
    dismissButton.addEventListener('click', function () { dismiss(item.id, item.kind) })
    var actions = document.createElement('div')
    actions.className = 'actions'
    actions.appendChild(dismissButton)
    actions.appendChild(send)
    row.appendChild(status)
    row.appendChild(actions)
    card.appendChild(row)

    return card
  }

  /** One transcript bubble, shared by live and reviewed conversations. */
  function buildBubble (turn) {
    var bubble = document.createElement('div')
    bubble.className = 'bubble ' + (turn.role === 'companion' ? 'mine' : 'theirs')
    var who = document.createElement('span')
    who.className = 'who'
    who.textContent = turn.role === 'companion' ? '你' : 'lead'
    var said = document.createElement('div')
    said.className = 'said'
    said.textContent = turn.text || ''
    bubble.appendChild(who)
    bubble.appendChild(said)
    // Inbound assets belong to the message that referenced them, so history and
    // the current question both show them once.
    if (Array.isArray(turn.assets) && turn.assets.length > 0) {
      bubble.appendChild(buildAssets({ assets: turn.assets }))
    }
    return bubble
  }

  function buildThread (thread) {
    var card = document.createElement('div')
    card.className = 'card thread'

    var meta = document.createElement('div')
    meta.className = 'meta'
    var kind = document.createElement('span')
    kind.textContent = '对话'
    var label = document.createElement('span')
    label.textContent = thread.label || ''
    meta.appendChild(kind)
    meta.appendChild(label)
    card.appendChild(meta)

    ;(thread.transcript || []).forEach(function (turn) {
      card.appendChild(buildBubble(turn))
    })

    if (thread.awaiting) {
      var turns = thread.transcript || []
      var rounds = turns.filter(function (turn) { return turn.role === 'lead' }).length
      var last = turns.length > 0 ? turns[turns.length - 1] : undefined
      card.appendChild(buildCard({
        id: thread.awaiting,
        kind: 'turn',
        label: '第 ' + rounds + ' 轮 · 等待你的答复',
        prompt: '',
        assets: [],
        parentName: 'lead',
        createdAt: last === undefined ? thread.createdAt : last.at,
        expiresAt: thread.expiresAt,
        // The composer borrows the child's directory, so a turn accepts
        // attachments exactly like a one-shot task does.
        cwd: thread.cwd || null,
      }))
    } else if (!thread.closed) {
      var idleRow = document.createElement('div')
      idleRow.className = 'row'
      var idle = document.createElement('span')
      idle.className = 'idle'
      idle.textContent = '空闲：下一轮提问出现时，这里会再给出答复框。'
      var endButton = document.createElement('button')
      endButton.type = 'button'
      endButton.className = 'ghost small'
      endButton.textContent = '结束对话'
      endButton.title = '之后这个子 agent 再发消息会被拒绝'
      endButton.addEventListener('click', function () { dismiss(thread.id, 'thread') })
      idleRow.appendChild(idle)
      idleRow.appendChild(endButton)
      card.appendChild(idleRow)
    }
    return card
  }

  /** POST helper for the page's own mutations. */
  function postJson (path, body) {
    return window.fetch(BASE + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body),
    }).then(function (response) {
      return response.json().catch(function () { return {} }).then(function (payload) {
        if (!response.ok) throw new Error(payload.error || ('HTTP ' + response.status))
        return payload
      })
    })
  }

  /** Re-read the whole state; used after a removal so the list is exact. */
  function refreshState () {
    return window.fetch(BASE + '/state', { cache: 'no-store', headers: { accept: 'application/json' } })
      .then(function (response) { return response.json() })
      .then(function (payload) { apply(payload.pending, payload.threads) })
      .catch(function () { /* the stream will catch up */ })
  }

  function cacheDownloadUrl (id, file) {
    return BASE + '/cache/file?id=' + encodeURIComponent(id) + '&file=' + encodeURIComponent(file)
  }

  function cacheKind (kind) {
    if (kind === 'turn') return '对话轮'
    if (kind === 'imported') return '历史'
    return '一次性'
  }

  function loadCache () {
    if (els.cacheList === null) return
    cacheLoading = true
    cacheError = ''
    renderCache()
    window.fetch(BASE + '/cache', { cache: 'no-store', headers: { accept: 'application/json' } })
      .then(function (response) {
        return response.json().then(function (body) { return { ok: response.ok, body: body } })
      })
      .then(function (result) {
        if (result.ok !== true || result.body.ok !== true) throw new Error(result.body.error || 'cache-unavailable')
        cacheData = {
          entries: Array.isArray(result.body.entries) ? result.body.entries : [],
          totalBytes: Number(result.body.totalBytes) || 0,
        }
      })
      .catch(function (failure) {
        cacheError = errorText(failure.message)
        cacheData = { entries: [], totalBytes: 0 }
      })
      .then(function () {
        cacheLoading = false
        renderCache()
      })
  }

  function renderCache () {
    if (els.cacheList === null) return
    els.cacheList.textContent = ''
    els.cacheTotal.textContent = cacheLoading
      ? '读取中…'
      : cacheData.entries.length + ' 条 · ' + formatBytes(cacheData.totalBytes)
    if (cacheLoading) {
      var loading = document.createElement('div')
      loading.className = 'cache-empty'
      loading.textContent = '读取中…'
      els.cacheList.appendChild(loading)
      return
    }
    if (cacheError.length > 0) {
      var failed = document.createElement('div')
      failed.className = 'cache-error'
      failed.textContent = '读取失败：' + cacheError
      els.cacheList.appendChild(failed)
      els.cacheClear.disabled = true
      return
    }
    if (cacheData.entries.length === 0) {
      var empty = document.createElement('div')
      empty.className = 'cache-empty'
      empty.textContent = '没有缓存附件。'
      els.cacheList.appendChild(empty)
      els.cacheClear.disabled = true
      return
    }

    cacheData.entries.forEach(function (entry) {
      var card = document.createElement('div')
      card.className = 'cache-entry'

      var head = document.createElement('div')
      head.className = 'cache-entry-head'
      var label = document.createElement('span')
      label.className = 'cache-label'
      label.textContent = entry.label || entry.id
      head.appendChild(label)
      var meta = document.createElement('span')
      meta.className = 'cache-meta'
      meta.textContent = cacheKind(entry.kind) + ' · ' + ageText(entry.settledAt || entry.createdAt)
        + ' · ' + formatBytes(entry.bytes)
      head.appendChild(meta)
      if (entry.active) {
        var badge = document.createElement('span')
        badge.className = 'cache-badge'
        badge.textContent = '进行中'
        head.appendChild(badge)
      }
      var actions = document.createElement('span')
      actions.className = 'cache-entry-actions'
      var removeEntry = document.createElement('button')
      removeEntry.type = 'button'
      removeEntry.className = 'ghost small cache-delete'
      removeEntry.textContent = '删除整条'
      removeEntry.disabled = entry.active === true
      removeEntry.title = entry.active ? '进行中的委派不能删除缓存' : '硬删除这条记录的全部附件'
      removeEntry.addEventListener('click', function () { deleteCache(entry.id) })
      actions.appendChild(removeEntry)
      head.appendChild(actions)
      card.appendChild(head)

      var files = Array.isArray(entry.files) ? entry.files : []
      files.forEach(function (file) {
        var row = document.createElement('div')
        row.className = 'cache-file'
        var name = document.createElement('span')
        name.className = 'cache-name'
        name.textContent = file.name
        name.title = file.name
        row.appendChild(name)
        var size = document.createElement('span')
        size.className = 'cache-size'
        size.textContent = formatBytes(file.size)
        row.appendChild(size)
        var download = document.createElement('a')
        download.className = 'cache-download'
        download.href = cacheDownloadUrl(entry.id, file.name)
        download.download = file.name
        download.textContent = '下载'
        row.appendChild(download)
        var removeFile = document.createElement('button')
        removeFile.type = 'button'
        removeFile.className = 'ghost small cache-delete'
        removeFile.textContent = '删除'
        removeFile.disabled = entry.active === true
        removeFile.addEventListener('click', function () { deleteCache(entry.id, file.name) })
        row.appendChild(removeFile)
        card.appendChild(row)
      })
      els.cacheList.appendChild(card)
    })
    els.cacheClear.disabled = cacheData.entries.every(function (entry) { return entry.active === true })
  }

  function deleteCache (id, file) {
    if (busy[id] === true) return
    var what = file === undefined ? '这条缓存的全部附件' : file
    var confirmed = window.confirm(
      '硬删除 ' + what + '？\n\n删除后无法恢复，父 agent 已收到的附件路径会失效。'
    )
    if (confirmed === false) return
    busy[id] = true
    var payload = { id: id, confirm: 'delete' }
    if (file !== undefined) payload.file = file
    postJson('/cache/delete', payload)
      .then(function () { return loadCache() })
      .catch(function (failure) { window.alert('删除失败：' + errorText(failure.message)) })
      .then(function () { busy[id] = false })
  }

  function clearCache () {
    var answer = window.prompt(
      '将硬删除所有已结束会话的附件，无法恢复；父 agent 已收到的附件路径会失效。\n进行中的委派会跳过。\n\n输入「清空」确认：'
    )
    if (answer !== '清空') return
    postJson('/cache/clear', { confirm: 'clear-all' })
      .then(function (result) {
        window.alert('已删除 ' + (result.removed || 0) + ' 条，跳过 ' + (result.skipped || 0)
          + ' 条进行中，释放 ' + formatBytes(result.freedBytes || 0) + '。')
        return loadCache()
      })
      .catch(function (failure) { window.alert('清空失败：' + errorText(failure.message)) })
  }

  function toggleCache () {
    if (els.cachePanel === null) return
    els.cachePanel.hidden = !els.cachePanel.hidden
    if (els.cachePanel.hidden !== true) loadCache()
  }

  function toggleClosed (id) {
    if (expandedClosed[id] === true) {
      delete expandedClosed[id]
      saveFlags()
      forceRender = true
      render()
      return
    }
    expandedClosed[id] = true
    saveFlags()
    forceRender = true
    render()
    if (transcripts[id] !== undefined) return
    window.fetch(BASE + '/thread?id=' + encodeURIComponent(id), { cache: 'no-store', headers: { accept: 'application/json' } })
      .then(function (response) { return response.json() })
      .then(function (payload) {
        transcripts[id] = payload.ok === true && Array.isArray(payload.thread.transcript) ? payload.thread.transcript : []
      })
      .catch(function () { transcripts[id] = [] })
      .then(function () {
        forceRender = true
        render()
      })
  }

  function forget (id) {
    if (window.confirm('从列表移除这条已结束的对话？记录不可恢复。') === false) return
    postJson('/forget', { id: id })
      .then(function () {
        delete transcripts[id]
        delete expandedClosed[id]
        saveFlags()
        return refreshState()
      })
      .catch(function (failure) { window.alert('移除失败：' + errorText(failure.message)) })
  }

  function forgetAll () {
    if (window.confirm('清空所有已结束的对话？记录不可恢复。') === false) return
    postJson('/forget-all', {})
      .then(function () {
        transcripts = Object.create(null)
        expandedClosed = Object.create(null)
        saveFlags()
        return refreshState()
      })
      .catch(function (failure) { window.alert('清空失败：' + errorText(failure.message)) })
  }

  /** The collapsed group of ended conversations. */
  function buildClosedGroup (closed) {
    var wrap = document.createElement('div')
    wrap.className = 'closed-group'

    var head = document.createElement('div')
    head.className = 'closed-head'
    var toggle = document.createElement('button')
    toggle.type = 'button'
    toggle.className = 'ghost small'
    toggle.textContent = (groupOpen ? '▾ 已结束 (' + closed.length + ')' : '▸ 已结束 (' + closed.length + ')')
    toggle.addEventListener('click', function () {
      groupOpen = !groupOpen
      saveFlags()
      forceRender = true
      render()
    })
    head.appendChild(toggle)
    var clear = document.createElement('button')
    clear.type = 'button'
    clear.className = 'ghost small'
    clear.textContent = '全部清空'
    clear.addEventListener('click', forgetAll)
    head.appendChild(clear)
    wrap.appendChild(head)

    if (groupOpen) {
      closed.forEach(function (thread) { wrap.appendChild(buildClosedRow(thread)) })
    }
    return wrap
  }

  /** One ended conversation: a single line, expandable on demand. */
  function buildClosedRow (thread) {
    var row = document.createElement('div')
    row.className = 'closed-row'
    var line = document.createElement('div')
    line.className = 'closed-line'

    var tick = document.createElement('span')
    tick.className = 'tick'
    tick.textContent = '✓'
    var label = document.createElement('span')
    label.className = 'closed-label'
    label.textContent = thread.label || ''
    var meta = document.createElement('span')
    meta.className = 'closed-meta'
    meta.textContent = thread.turns + ' 条消息 · ' + ageText(thread.closedAt || thread.createdAt)

    var expanded = expandedClosed[thread.id] === true
    var view = document.createElement('button')
    view.type = 'button'
    view.className = 'ghost small'
    view.textContent = expanded ? '收起' : '查看'
    view.addEventListener('click', function () { toggleClosed(thread.id) })

    var remove = document.createElement('button')
    remove.type = 'button'
    remove.className = 'ghost small'
    remove.textContent = '移除'
    remove.addEventListener('click', function () { forget(thread.id) })

    line.appendChild(tick)
    line.appendChild(label)
    line.appendChild(meta)
    line.appendChild(view)
    line.appendChild(remove)
    row.appendChild(line)

    if (expanded) {
      var body = document.createElement('div')
      body.className = 'closed-body'
      var list = transcripts[thread.id]
      if (list === undefined) {
        body.textContent = '读取中…'
      } else if (list.length === 0) {
        body.textContent = '这条对话没有内容。'
      } else {
        list.forEach(function (turn) { body.appendChild(buildBubble(turn)) })
      }
      row.appendChild(body)
    }
    return row
  }

  function render () {
    updateCount()
    var next = items.map(function (item) {
      return item.id + '|' + (item.label || '') + '|' + (item.prompt || '').length + '|' + (item.cwd || '')
    }).join('~')
      + '#' + threads.map(function (thread) {
        return thread.id + '|' + (thread.awaiting || '') + '|' + thread.turns + '|' + (thread.closed ? 'closed' : 'open')
          + '|' + (expandedClosed[thread.id] === true ? 'expanded' : '')
      }).join('~')
      + '#' + (groupOpen ? 'group-open' : 'group-closed')
    // A local removal must repaint even when the resulting signature matches
    // the last one — answering the final card yields zero items and therefore
    // the empty signature, so equality alone cannot decide this.
    if (forceRender !== true && next === signature) {
      updateCounters()
      return
    }
    forceRender = false
    signature = next

    var active = document.activeElement
    var activeId = active !== null && typeof active.getAttribute === 'function' ? active.getAttribute('data-id') : null
    var caret = active !== null && typeof active.selectionStart === 'number' ? active.selectionStart : null

    els.list.textContent = ''
    for (var index = 0; index < items.length; index += 1) els.list.appendChild(buildCard(items[index]))
    var closed = []
    var open = []
    for (var threadIndex = 0; threadIndex < threads.length; threadIndex += 1) {
      var thread = threads[threadIndex]
      if (thread.closed) closed.push(thread)
      else open.push(thread)
    }
    // Match the documented order: waiting conversations first, then idle ones,
    // then the collapsed history group.
    open.sort(function (left, right) {
      var leftWaiting = left.awaiting ? 1 : 0
      var rightWaiting = right.awaiting ? 1 : 0
      if (leftWaiting !== rightWaiting) return rightWaiting - leftWaiting
      return left.createdAt - right.createdAt
    })
    for (var openIndex = 0; openIndex < open.length; openIndex += 1) {
      els.list.appendChild(buildThread(open[openIndex]))
    }
    if (closed.length > 0) els.list.appendChild(buildClosedGroup(closed))
    els.empty.hidden = items.length > 0 || threads.length > 0

    if (activeId !== null) {
      var restored = els.list.querySelector('textarea[data-id="' + activeId + '"]')
      if (restored !== null) {
        restored.focus()
        if (caret !== null) {
          try { restored.setSelectionRange(caret, caret) } catch (error) { /* selection is cosmetic */ }
        }
      }
    }
    updateCounters()
  }

  function apply (pending, nextThreads) {
    items = Array.isArray(pending) ? pending : []
    threads = Array.isArray(nextThreads) ? nextThreads : []
    var live = Object.create(null)
    for (var index = 0; index < items.length; index += 1) live[items[index].id] = true
    for (var threadIndex = 0; threadIndex < threads.length; threadIndex += 1) {
      if (threads[threadIndex].awaiting) live[threads[threadIndex].awaiting] = true
    }
    for (var key in drafts) {
      if (live[key] !== true) delete drafts[key]
    }
    for (var kept in attachments) {
      if (live[kept] !== true) delete attachments[kept]
    }
    // Drop cached transcripts and expansion flags for conversations that no
    // longer exist (removed here, or pruned by the retention cap).
    var known = Object.create(null)
    for (var threadIndex2 = 0; threadIndex2 < threads.length; threadIndex2 += 1) {
      known[threads[threadIndex2].id] = true
    }
    for (var cached in transcripts) {
      if (known[cached] !== true) delete transcripts[cached]
    }
    for (var flagged in expandedClosed) {
      if (known[flagged] !== true) delete expandedClosed[flagged]
    }
    saveDrafts()
    render()
  }

  function submit (id) {
    if (busy[id] === true) return
    var text = (drafts[id] || '').trim()
    var files = attachments[id] || []
    if (text.length === 0 && files.length === 0) {
      setStatus(id, '请先写下回答或添加附件', true)
      return
    }
    busy[id] = true
    var field = document.querySelector('textarea[data-id="' + id + '"]')
    if (field !== null) field.disabled = true
    setStatus(id, files.length > 0 ? '正在上传 ' + files.length + ' 个附件…' : '发送中…', false)

    var payload = { id: id, text: text }
    if (files.length > 0) {
      payload.attachments = files.map(function (file) { return { name: file.name, data: file.data } })
    }

    window.fetch(BASE + '/answer', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(payload),
    }).then(function (response) {
      return response.json().catch(function () { return {} }).then(function (body) {
        return { ok: response.ok && body.ok === true, error: body.error || ('HTTP ' + response.status) }
      })
    }).then(function (result) {
      if (!result.ok) throw new Error(result.error)
      delete drafts[id]
      delete attachments[id]
      delete busy[id]
      saveDrafts()
      items = items.filter(function (item) { return item.id !== id })
      forceRender = true
      render()
    }).catch(function (failure) {
      busy[id] = false
      if (field !== null) field.disabled = false
      setStatus(id, '发送失败：' + errorText(failure.message), true)
    })
  }

  function dismiss (id, kind) {
    if (busy[id] === true) return
    var ended = kind === 'turn' || kind === 'thread'
    var confirmed = window.confirm(kind === 'thread'
      ? '结束这个对话？之后它再发消息都会被拒绝。'
      : ended
        ? '结束这个对话？对方会收到"对话已终止"，之后不能再续聊。'
        : '放弃这道委派？它会立刻以"未答复"结束，agent 会收到结束通知。')
    if (confirmed === false) return
    busy[id] = true
    setStatus(id, '结束中…', false)
    window.fetch(BASE + '/dismiss', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ id: id }),
    }).then(function (response) {
      return response.json().catch(function () { return {} }).then(function (body) {
        return { ok: response.ok && body.ok === true, error: body.error || ('HTTP ' + response.status) }
      })
    }).then(function (result) {
      if (!result.ok) throw new Error(result.error)
      delete drafts[id]
      delete attachments[id]
      delete busy[id]
      saveDrafts()
      items = items.filter(function (item) { return item.id !== id })
      forceRender = true
      render()
    }).catch(function (failure) {
      busy[id] = false
      setStatus(id, '取消失败：' + errorText(failure.message), true)
    })
  }

  function stopPolling () {
    if (pollTimer !== null) {
      window.clearInterval(pollTimer)
      pollTimer = null
    }
  }

  function startPolling () {
    if (pollTimer !== null) return
    setConn('poll')
    var tick = function () {
      window.fetch(BASE + '/state', { cache: 'no-store', headers: { accept: 'application/json' } })
        .then(function (response) { return response.json() })
        .then(function (body) { apply(body.pending, body.threads) })
        .catch(showStale)
    }
    tick()
    pollTimer = window.setInterval(tick, POLL_MS)
  }

  function startLive () {
    if (typeof window.EventSource !== 'function') {
      startPolling()
      return
    }
    try {
      source = new window.EventSource(BASE + '/events')
    } catch (error) {
      startPolling()
      return
    }
    source.onopen = function () {
      lastMessageAt = Date.now()
      stopPolling()
      setConn('live')
    }
    source.onmessage = function (event) {
      lastMessageAt = Date.now()
      setConn('live')
      // A recovered stream and the polling fallback must not both run.
      stopPolling()
      try {
        var body = JSON.parse(event.data)
        apply(body.pending, body.threads)
      } catch (error) {
        showStale()
      }
    }
    source.onerror = function () {
      setConn('down')
      if (source !== null && source.readyState === 2) {
        source = null
        lastMessageAt = Date.now()
        startPolling()
      }
    }
  }

  window.setInterval(function () {
    var waiting = items.length > 0
    for (var index = 0; index < threads.length; index += 1) {
      if (threads[index].awaiting) {
        waiting = true
        break
      }
    }
    if (waiting) updateCounters()
  }, 1000)

  window.setInterval(function () {
    if (connState === 'live' && Date.now() - lastMessageAt > STALL_MS) {
      stopPolling()
      startPolling()
    }
  }, HEARTBEAT_CHECK_MS)

  window.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible' && connState !== 'live' && pollTimer === null) startPolling()
  })

  if (els.cacheToggle !== null) els.cacheToggle.addEventListener('click', toggleCache)
  if (els.cacheClose !== null) els.cacheClose.addEventListener('click', toggleCache)
  if (els.cacheRefresh !== null) els.cacheRefresh.addEventListener('click', loadCache)
  if (els.cacheClear !== null) els.cacheClear.addEventListener('click', clearCache)

  if (els.build !== null) els.build.textContent = 'build ' + BUILD
  render()
  startLive()
})()
