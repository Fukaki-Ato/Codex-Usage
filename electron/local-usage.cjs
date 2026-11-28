const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { Worker, isMainThread, parentPort } = require('node:worker_threads')
const { createRolloutParser } = require('./rollout-usage.cjs')
const { isCompressedRollout, readSessionFile } = require('./session-reader.cjs')
const { addAcceleratedUsage } = require('./speed-usage.cjs')

const HOUR_MS = 60 * 60 * 1000

function defaultCodexHome() {
  return process.env.CODEX_HOME || path.join(os.homedir(), '.codex')
}

const fileCache = new Map()

function rangeStart(range, now = new Date()) {
  if (range === 'today') {
    return new Date(localHourStart(now.getTime()) - 23 * HOUR_MS)
  }
  if (range === 'all') return null
  const days = range === '30d' ? 30 : 7
  const start = new Date(now)
  start.setHours(0, 0, 0, 0)
  start.setDate(start.getDate() - days + 1)
  return start
}

function asInt(value) {
  const number = Number(value)
  return Number.isFinite(number) ? Math.max(0, Math.trunc(number)) : 0
}

function emptyUsage() {
  return {
    requestCount: 0,
    uncachedInputTokens: 0,
    cacheHitTokens: 0,
    cacheWriteTokens: 0,
    totalOutputTokens: 0,
    reasoningTokens: 0,
  }
}

function addUsage(target, counts, serviceTier, timestampMs) {
  target.requestCount += 1
  target.uncachedInputTokens += counts.uncachedTokens
  target.cacheHitTokens += counts.cachedTokens
  target.cacheWriteTokens += counts.cacheWriteTokens
  target.totalOutputTokens += counts.outputTokens
  target.reasoningTokens += counts.reasoningTokens
  addAcceleratedUsage(target, serviceTier, timestampMs, counts)
}

function modelRow(model, values, date, hour) {
  const inputTokens = values.cacheHitTokens + values.uncachedInputTokens + values.cacheWriteTokens
  const outputTokens = values.totalOutputTokens
  const row = {
    model,
    requestCount: values.requestCount,
    cachedTokens: values.cacheHitTokens,
    uncachedTokens: values.uncachedInputTokens,
    cacheWriteTokens: values.cacheWriteTokens,
    outputTokens,
    totalInputTokens: inputTokens,
    reasoningTokens: values.reasoningTokens,
  }
  if (date) row.date = date
  if (hour) row.hour = hour
  if (values.acceleratedUsage) row.acceleratedUsage = values.acceleratedUsage
  return row
}

function localHourStart(timestamp) {
  const date = new Date(timestamp)
  return timestamp - (date.getMinutes() * 60 + date.getSeconds()) * 1000 - date.getMilliseconds()
}

function aggregateUsage(rollouts, range, now) {
  const cutoff = now.getTime()
  const start = rangeStart(range, now)?.getTime() ?? -Infinity
  const models = new Map()
  const daily = new Map()
  const hourly = new Map()
  const responsesByThread = new Map()
  const conflictingResponses = new Set()

  function count(groups, key, entry, date, hour, timestamp) {
    let group = groups.get(key)
    if (!group) {
      group = { model: entry.model, date, hour, timestamp, values: emptyUsage() }
      groups.set(key, group)
    }
    addUsage(group.values, entry.counts, entry.serviceTier, entry.timestampMs)
  }

  function countEntry(entry) {
    const { model, timestampMs } = entry
    if (timestampMs < start || timestampMs > cutoff) return

    const date = localBucketKey(timestampMs)
    const hourStart = range === 'today' ? start + Math.floor((timestampMs - start) / HOUR_MS) * HOUR_MS : localHourStart(timestampMs)
    const hour = String(new Date(hourStart).getHours()).padStart(2, '0') + ':00'
    count(models, model, entry)
    count(daily, date + '\u0000' + model, entry, date)
    count(hourly, hourStart + '\u0000' + model, entry, date, hour, hourStart)
  }

  for (const { entries } of rollouts) {
    for (const entry of entries) {
      const { threadId, responseId } = entry
      if (!threadId || !responseId) {
        countEntry(entry)
        continue
      }
      if (!responsesByThread.has(threadId)) responsesByThread.set(threadId, new Map())
      const responses = responsesByThread.get(threadId)
      const previous = responses.get(responseId)
      if (previous && (previous.model !== entry.model || Object.keys(entry.counts).some((key) => previous.counts[key] !== entry.counts[key]))) {
        conflictingResponses.add(threadId + '\u0000' + responseId)
      }
      // Copies in later rollout revisions can have a later envelope timestamp.
      if (!previous || entry.timestampMs < previous.timestampMs) responses.set(responseId, entry)
    }
  }
  for (const responses of responsesByThread.values()) {
    for (const entry of responses.values()) countEntry(entry)
  }

  const byModel = (left, right) => left.model.localeCompare(right.model)
  const toRow = ({ model, values, date, hour, timestamp }) => {
    const row = modelRow(model, values, date, hour)
    if (timestamp !== undefined) row.timestamp = timestamp
    return row
  }
  return {
    conflicts: conflictingResponses.size,
    models: [...models.values()].map(toRow).sort((left, right) => (
      right.totalInputTokens + right.outputTokens - left.totalInputTokens - left.outputTokens || byModel(left, right)
    )),
    modelDaily: [...daily.values()].sort((left, right) => left.date.localeCompare(right.date) || byModel(left, right)).map(toRow),
    modelHourly: [...hourly.values()].sort((left, right) => left.timestamp - right.timestamp || byModel(left, right)).map(toRow),
  }
}

function parseSessionText(text, { range = '7d', now = new Date() } = {}) {
  const parser = createRolloutParser()
  for (const line of String(text).split(/\r?\n/)) parser.consume(line)
  const rollout = parser.finish()
  return { available: true, ...aggregateUsage([rollout], range, now), malformed: rollout.malformed, unresolved: rollout.unresolved }
}

const ROLLOUT_FILENAME = /^rollout-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-[0-9a-f-]{36}(?:_[0-9a-f-]{36})?\.jsonl$/i

function rolloutKey(file) {
  const name = isCompressedRollout(file) ? file.slice(0, -4) : file
  const basename = path.basename(name)
  // A Codex rollout keeps its filename when it moves between the two directories.
  return ROLLOUT_FILENAME.test(basename) ? basename.toLowerCase() : name
}

async function listRollouts(roots) {
  const groups = new Map()
  const errors = []
  let available = false
  for (const root of roots) {
    const pending = [root]
    while (pending.length) {
      const directory = pending.pop()
      let entries
      try {
        entries = await fs.readdir(directory, { withFileTypes: true })
      } catch (error) {
        if (directory !== root || error.code !== 'ENOENT') errors.push(error)
        continue
      }
      available = true
      for (const entry of entries) {
        const file = path.join(directory, entry.name)
        if (entry.isDirectory()) pending.push(file)
        else if (entry.isFile() && /\.jsonl(?:\.zst)?$/i.test(entry.name)) {
          const key = rolloutKey(file)
          if (!groups.has(key)) groups.set(key, [])
          groups.get(key).push(file)
        }
      }
    }
  }
  return { available, groups, errors }
}

function fileSignature(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':')
}

async function readRollout(file, stat, force) {
  const signature = fileSignature(stat)
  const cached = fileCache.get(file)
  if (!force && cached?.signature === signature) return cached.data

  const parser = createRolloutParser()
  await readSessionFile(file, parser.consume, stat.size)
  const data = parser.finish()
  const after = await fs.stat(file).catch(() => null)
  if (after && fileSignature(after) === signature) fileCache.set(file, { signature, data })
  return data
}

function sameRolloutFiles(left, right) {
  if (left.available !== right.available || left.errors.length !== right.errors.length || left.groups.size !== right.groups.size) return false
  for (const [key, files] of left.groups) {
    const other = right.groups.get(key)
    if (!other || files.length !== other.length || files.some((file) => !other.includes(file))) return false
  }
  return true
}

async function readRollouts(scan, force) {
  if (!scan.available && scan.errors.length) throw scan.errors[0]
  const rollouts = []
  const listedFiles = new Set()
  let unreadable = 0
  let malformed = 0
  let unresolved = 0
  for (const files of scan.groups.values()) {
    const candidates = []
    for (const file of files) {
      listedFiles.add(file)
      const stat = await fs.stat(file).catch(() => null)
      if (stat?.isFile()) candidates.push({ file, stat, compressed: isCompressedRollout(file) })
    }
    // Codex prefers the writable JSONL when both representations are present.
    candidates.sort((left, right) => Number(left.compressed) - Number(right.compressed) || right.stat.mtimeMs - left.stat.mtimeMs)
    let data
    for (const { file, stat } of candidates) {
      try {
        data = await readRollout(file, stat, force)
        break
      } catch {
        // A copy may still be readable during an archive/compression transition.
      }
    }
    if (!data) {
      unreadable += 1
      continue
    }
    rollouts.push(data)
    malformed += data.malformed
    unresolved += data.unresolved
  }
  return { rollouts, listedFiles, unreadable, malformed, unresolved }
}

async function scanLocalUsage(range, { directory, codexHome, force = false, now = new Date() } = {}) {
  const home = path.resolve(codexHome || defaultCodexHome())
  const roots = directory ? [path.resolve(directory)] : ['sessions', 'archived_sessions'].map((name) => path.join(home, name))
  let scan = await listRollouts(roots)
  let parsed = await readRollouts(scan, force)
  let latest = await listRollouts(roots)
  if (!sameRolloutFiles(scan, latest)) {
    // Archiving and compression can move files while the worker is reading.
    scan = latest
    parsed = await readRollouts(scan, false)
    latest = await listRollouts(roots)
  }
  for (const file of fileCache.keys()) {
    if (!parsed.listedFiles.has(file) && roots.some((root) => file.startsWith(root + path.sep))) fileCache.delete(file)
  }

  const { rollouts, unreadable, malformed, unresolved } = parsed
  const { conflicts, ...usage } = aggregateUsage(rollouts, range, now)
  const warnings = []
  if (scan.errors.length) warnings.push(scan.errors.length + ' 个会话目录无法扫描。')
  if (unreadable) warnings.push(unreadable + ' 个会话日志无法读取。')
  if (malformed) warnings.push(malformed + ' 行日志格式不完整，已跳过。')
  if (unresolved) warnings.push(unresolved + ' 条用量记录缺少可核对的时间、模型或 Token 数据。')
  if (conflicts) warnings.push(conflicts + ' 条响应的重复用量记录不一致。')
  if (!sameRolloutFiles(scan, latest)) warnings.push('扫描期间会话日志持续变动，请刷新用量。')
  return { available: scan.available, ...usage, warning: warnings.join(' ') }
}

function localTimeline(range, now = new Date(), rows = []) {
  const timeline = []
  const start = new Date(now)
  if (range === 'today') {
    const end = localHourStart(now.getTime())
    for (let timestamp = end - 23 * HOUR_MS; timestamp <= end; timestamp += HOUR_MS) timeline.push(timestamp)
    return timeline
  }
  if (range === '7d' || range === '30d') {
    const count = range === '7d' ? 7 : 30
    start.setHours(12, 0, 0, 0)
    start.setDate(start.getDate() - count + 1)
    for (let index = 0; index < count; index += 1) {
      timeline.push(start.getTime())
      start.setDate(start.getDate() + 1)
    }
    return timeline
  }
  const dates = rows.map((row) => row.date).filter(Boolean).sort()
  if (!dates.length) return []
  const first = new Date(`${dates[0]}T12:00:00`)
  const last = new Date(`${dates[dates.length - 1]}T12:00:00`)
  for (const date = first; date <= last; date.setDate(date.getDate() + 1)) timeline.push(date.getTime())
  return timeline
}

function localBucketKey(timestamp) {
  const date = new Date(timestamp)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

function localRowsToModels(localUsage, range, now = new Date()) {
  const hourly = range === 'today'
  const rows = hourly ? localUsage.modelHourly : localUsage.modelDaily
  const models = new Map()
  for (const row of rows || []) {
    const dateTime = hourly ? `${row.date}T${row.hour}:00` : `${row.date}T12:00:00`
    const timestamp = hourly && Number.isFinite(row.timestamp) ? row.timestamp : Date.parse(dateTime)
    if (!Number.isFinite(timestamp)) continue
    if (!models.has(row.model)) models.set(row.model, new Map())
    models.get(row.model).set(hourly ? timestamp : row.date, {
      timestamp,
      requestCount: asInt(row.requestCount),
      cachedTokens: asInt(row.cachedTokens),
      uncachedTokens: asInt(row.uncachedTokens),
      cacheWriteTokens: asInt(row.cacheWriteTokens),
      outputTokens: asInt(row.outputTokens),
      reasoningTokens: asInt(row.reasoningTokens),
      ...(row.acceleratedUsage ? { acceleratedUsage: row.acceleratedUsage } : {}),
    })
  }
  const timeline = localTimeline(range, now, rows)
  return [...models.entries()].map(([model, buckets]) => ({
    model,
    buckets: timeline.map((timestamp) => buckets.get(hourly ? timestamp : localBucketKey(timestamp)) || {
      timestamp,
      requestCount: 0,
      cachedTokens: 0,
      uncachedTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
    }),
  }))
}

let scannerWorker
let requestId = 0
const pendingScans = new Map()
function closeScanner() {
  const worker = scannerWorker
  scannerWorker = undefined
  for (const pending of pendingScans.values()) pending.reject(new Error('日志读取已停止。'))
  pendingScans.clear()
  return worker?.terminate()
}

function fetchLocalCodexModelUsage(range, options = {}) {
  if (!isMainThread) return scanLocalUsage(range, options)
  if (!scannerWorker) {
    const worker = scannerWorker = new Worker(__filename)
    worker.on('message', ({ id, result, error }) => {
      const pending = pendingScans.get(id)
      pendingScans.delete(id)
      if (error) pending?.reject(new Error(error)); else pending?.resolve(result)
      if (!pendingScans.size) worker.unref()
    })
    const failed = (error) => {
      if (scannerWorker !== worker) return
      scannerWorker = undefined
      for (const pending of pendingScans.values()) pending.reject(error)
      pendingScans.clear()
    }
    worker.on('error', failed)
    worker.on('exit', () => failed(new Error('本机日志读取进程已退出。')))
  }
  scannerWorker.ref()
  const id = ++requestId
  return new Promise((resolve, reject) => { pendingScans.set(id, { resolve, reject }); scannerWorker.postMessage({ id, range, options }) })
}
if (!isMainThread) {
  let queue = Promise.resolve()
  parentPort.on('message', ({ id, range, options }) => {
    queue = queue.then(() => scanLocalUsage(range, options)).then(
      (result) => parentPort.postMessage({ id, result }),
      (error) => parentPort.postMessage({ id, error: error.message }),
    )
  })
}
module.exports = { defaultCodexHome, fetchLocalCodexModelUsage, closeScanner, localRowsToModels, parseSessionText, rangeStart }
