const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { zstdCompressSync } = require('node:zlib')
const { fetchLocalCodexModelUsage, closeScanner, localRowsToModels, parseSessionText } = require('../electron/local-usage.cjs')

const rootId = '01990000-0000-7000-8000-000000000001'
const childId = '01990000-0000-7000-8000-000000000002'
const now = new Date('2026-08-30T12:30:00')
const timestamp = '2026-08-30T12:00:00'
const filename = (id) => 'rollout-2026-08-30T11-00-00-' + id + '.jsonl'
const jsonl = (rows) => rows.map((row) => JSON.stringify(row)).join('\n') + '\n'
const meta = (id, fields = {}) => ({ type: 'session_meta', payload: { id, ...fields } })
const context = (model = 'gpt-6.2-sol', turnId = 'turn') => ({ type: 'turn_context', payload: { model, turn_id: turnId } })
const usage = (input = 10, cached = 4, output = 3, reasoning = 1) => ({
  input_tokens: input, cached_input_tokens: cached, output_tokens: output, reasoning_output_tokens: reasoning, total_tokens: input + output,
})
const response = (threadId, responseId, counts = usage(), time = timestamp, turnId = 'turn') => ({
  type: 'token_usage_record', timestamp: time,
  payload: { thread_id: threadId, session_id: rootId, turn_id: turnId, response_id: responseId, usage: counts },
})
const snapshot = (last, total, time = timestamp) => ({
  type: 'event_msg', timestamp: time, payload: { type: 'token_count', info: { last_token_usage: last, total_token_usage: total } },
})
const read = (rows) => parseSessionText(jsonl(rows), { range: 'all', now })

async function temporaryHome(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'usage-accounting-test-'))
  t.after(async () => { await closeScanner(); await fs.rm(home, { recursive: true, force: true }) })
  return home
}

test('counts each recorded response, using legacy snapshots only where a response record is missing', () => {
  const first = usage(20, 12, 6, 2)
  const second = usage()
  const replayed = response(rootId, 'resp-2', second, '2026-08-30T12:00:01')
  const data = read([
    meta(rootId),
    context(),
    snapshot(first, first), // Older part of this rollout.
    response(rootId, 'resp-2', second, '2026-08-30T11:59:59'),
    { type: 'event_msg', payload: { type: 'item_completed' } },
    snapshot(second, usage(30, 16, 9, 3)),
    snapshot(second, usage(30, 16, 9, 3)), // A rate-limit update repeats the last snapshot.
    replayed,
    response(rootId, 'resp-3', second), // Identical counters, distinct API response, no legacy snapshot.
    response(rootId, 'resp-4', second),
    snapshot(second, usage(30, 16, 9, 3)), // A repeated snapshot can precede the new response's mirror.
    snapshot(second, usage(40, 20, 12, 4)),
    snapshot(usage(15, 4, 4, 2), usage(55, 24, 16, 6)),
  ])
  assert.deepEqual(data.models, [{
    model: 'gpt-6.2-sol', requestCount: 5, cachedTokens: 28, uncachedTokens: 37, cacheWriteTokens: 0,
    totalInputTokens: 65, outputTokens: 19, reasoningTokens: 7,
  }])
  const [model] = localRowsToModels(data, 'today', now)
  assert.equal(model.buckets.find((bucket) => new Date(bucket.timestamp).getHours() === 11).requestCount, 1)
  assert.equal(model.buckets.at(-1).requestCount, 4)
})

test('uses the recorded turn model and excludes history inherited by a subagent', () => {
  const beforeOwnHistory = [context('gpt-5'), snapshot(usage(80, 20), usage(80, 20)), response(rootId, 'inherited', usage(80, 20))]
  const data = read([
    meta(childId, { forked_from_id: rootId, subagent_history_start_ordinal: 4 }),
    ...beforeOwnHistory,
    context('gpt-6.2-sol'),
    meta(rootId), // A copied session_meta cannot change which thread owns the rollout.
    response(rootId, 'replayed', usage(80, 20)),
    snapshot(usage(80, 20), usage(160, 40, 6, 2)),
    response(childId, 'child-response'),
    context('gpt-6.2-astra', 'next-turn'),
    response(childId, 'completes-previous-turn'),
    response(childId, 'current-turn', usage(), timestamp, 'next-turn'),
  ].map((row, ordinal) => ({ ...row, ordinal })))
  assert.deepEqual(data.models.map((row) => [row.model, row.requestCount, row.totalInputTokens]), [
    ['gpt-6.2-sol', 2, 20], ['gpt-6.2-astra', 1, 10],
  ])
})

test('uses the newly selected model for an early response logged before the turn context', () => {
  const data = read([
    meta(rootId),
    context('gpt-6.2-sol'),
    response(rootId, 'before-switch'),
    { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn' } },
    { type: 'event_msg', payload: { type: 'thread_settings_applied', thread_id: rootId, thread_settings: { model: 'gpt-6.2-astra' } } },
    { type: 'event_msg', payload: { type: 'task_started', turn_id: 'next-turn' } },
    response(rootId, 'before-context', usage(25, 0, 6, 0), timestamp, 'next-turn'),
    context('gpt-6.2-astra', 'next-turn'),
    snapshot(usage(0, 0, 0, 0), usage(10, 4, 3, 1)),
  ])
  assert.deepEqual(data.models.map((row) => [row.model, row.requestCount, row.totalInputTokens, row.outputTokens]), [
    ['gpt-6.2-astra', 1, 25, 6], ['gpt-6.2-sol', 1, 10, 3],
  ])
})

test('attributes pre-turn compaction to the previous model on a smaller window or incompatible context', () => {
  const start = (turn_id, model_context_window) => ({ type: 'event_msg', payload: { type: 'task_started', turn_id, model_context_window } })
  const withHash = (model, turnId, comp_hash) => {
    const row = context(model, turnId)
    row.payload.comp_hash = comp_hash
    return row
  }
  const before = usage(320, 200, 4, 2)
  for (const [window, hash] of [[250, 'same'], [500, 'different']]) {
    const data = read([
      meta(rootId),
      start('turn', 500),
      withHash('gpt-6.2-sol', 'turn', 'same'),
      response(rootId, 'before-switch', before),
      snapshot(before, before),
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn' } },
      { type: 'event_msg', payload: { type: 'thread_settings_applied', thread_id: rootId, thread_settings: { model: 'gpt-6.2-astra' } } },
      start('next-turn', window),
      response(rootId, 'compaction', usage(321, 0, 6, 0), timestamp, 'next-turn'),
      { type: 'compacted' },
      withHash('gpt-6.2-astra', 'next-turn', hash),
      snapshot(usage(0, 0, 0, 0), before),
      response(rootId, 'new-model', usage(), timestamp, 'next-turn'),
    ])
    assert.deepEqual(data.models.map((row) => [row.model, row.requestCount, row.totalInputTokens, row.outputTokens]), [
      ['gpt-6.2-sol', 2, 641, 10], ['gpt-6.2-astra', 1, 10, 3],
    ])
  }
})

test('recovers legacy cumulative-only usage from an unambiguous baseline', () => {
  const data = read([
    meta(rootId), context(),
    snapshot(undefined, usage()),
    snapshot(undefined, usage(25, 8, 7, 2)),
    snapshot(undefined, usage(25, 8, 7, 2)),
    snapshot(usage(12, 6), usage(12, 6)), // A resumed counter can reset while still reporting the last response.
    snapshot(undefined, usage(20, 9, 6, 2)),
  ])
  assert.deepEqual(data.models.map((row) => [row.requestCount, row.totalInputTokens, row.cachedTokens, row.outputTokens]), [
    [4, 45, 17, 13],
  ])
})

test('scans archived and active rollouts, including compressed copies and deeply nested logs', async (t) => {
  const codexHome = await temporaryHome(t)
  const deep = path.join(codexHome, 'sessions', ...Array(34).fill('d'))
  const archive = path.join(codexHome, 'archived_sessions')
  await fs.mkdir(deep, { recursive: true })
  await fs.mkdir(archive)
  const activeFile = path.join(deep, filename(rootId))
  const archivedCopy = path.join(archive, filename(rootId) + '.zst')
  const activeRows = [meta(rootId), context(), response(rootId, 'active')]
  await fs.writeFile(archivedCopy, zstdCompressSync(jsonl(activeRows)))
  await fs.writeFile(activeFile, jsonl([...activeRows, response(rootId, 'appended')]))
  // Ordinal, usage, thread identity and model must all survive the large-line projection.
  const pad = '😀'.repeat(150_000)
  const archivedRows = [
    { payload: { pad, id: childId, subagent_history_start_ordinal: 3 }, type: 'session_meta', ordinal: 0 },
    { ...context(), ordinal: 1 },
    { ...response(rootId, 'active'), ordinal: 2 },
    { payload: { pad, model: 'gpt-6.2-sol', turn_id: 'turn' }, type: 'turn_context', ordinal: 3 },
    { payload: { pad, ...response(childId, 'archived', usage(50, 20)).payload }, timestamp, ordinal: 4, type: 'token_usage_record' },
    { ...snapshot(usage(50, 20), usage(50, 20)), ordinal: 5 },
  ]
  await fs.writeFile(path.join(archive, filename(childId) + '.zst'), zstdCompressSync(jsonl(archivedRows)))
  const options = { codexHome, now }
  let data = await fetchLocalCodexModelUsage('all', options)
  assert.equal(data.warning, '')
  assert.equal(data.models[0].requestCount, 3)
  assert.equal(data.models[0].totalInputTokens, 70)

  await fs.rename(activeFile, path.join(archive, filename(rootId)))
  data = await fetchLocalCodexModelUsage('all', options)
  assert.equal(data.warning, '')
  assert.equal(data.models[0].requestCount, 3)
  assert.equal(data.models[0].totalInputTokens, 70)
})

test('includes archive-only homes and surfaces unreadable or unattributed usage without discarding readable records', async (t) => {
  const codexHome = await temporaryHome(t)
  const archive = path.join(codexHome, 'archived_sessions')
  await fs.mkdir(archive)
  await fs.writeFile(path.join(archive, filename(rootId) + '.zst'), zstdCompressSync(jsonl([
    meta(rootId), response(rootId, 'missing-model'), context(), response(rootId, 'readable'),
  ])))
  const compressed = zstdCompressSync(jsonl([meta(childId), context(), response(childId, 'unreadable')]))
  // Corrupt the frame magic so supported Node versions all report a decode error.
  compressed[0] = 0
  await fs.writeFile(path.join(archive, filename(childId) + '.zst'), compressed)

  const data = await fetchLocalCodexModelUsage('all', { codexHome, now })
  assert.equal(data.available, true)
  assert.equal(data.models[0].requestCount, 1)
  assert.match(data.warning, /1 个会话日志无法读取/)
  assert.match(data.warning, /1 条用量记录/)
})

test('keeps distinct responses across revisions and retains the original time of a copied response', async (t) => {
  const codexHome = await temporaryHome(t)
  const active = path.join(codexHome, 'sessions')
  const archive = path.join(codexHome, 'archived_sessions')
  await fs.mkdir(active)
  await fs.mkdir(archive)
  const revision = filename(rootId).replace('.jsonl', '_' + childId + '.jsonl')
  await fs.writeFile(path.join(active, revision), jsonl([
    meta(rootId), context(), response(rootId, 'copied'), response(rootId, 'new', usage(15, 5)),
  ]))
  await fs.writeFile(path.join(archive, filename(rootId)), jsonl([
    meta(rootId), context(), response(rootId, 'copied', usage(), '2026-08-30T11:00:00'),
    response(rootId, 'before-revert', usage(20, 6), '2026-08-30T11:15:00'),
  ]))
  const data = await fetchLocalCodexModelUsage('all', { codexHome, now })
  assert.equal(data.warning, '')
  assert.equal(data.models[0].requestCount, 3)
  assert.equal(data.models[0].totalInputTokens, 45)
  assert.equal(data.modelHourly.find((row) => row.hour === '11:00').requestCount, 2)
  assert.equal(data.modelHourly.find((row) => row.hour === '12:00').requestCount, 1)
})

test('applies the current scan cutoff even when the log file is reused from cache', async (t) => {
  const directory = await temporaryHome(t)
  await fs.writeFile(path.join(directory, filename(rootId)), jsonl([
    meta(rootId), context(), response(rootId, 'first'), response(rootId, 'second', usage(), '2026-08-30T12:29:00'),
  ]))
  let data = await fetchLocalCodexModelUsage('all', { directory, now: new Date('2026-08-30T12:10:00') })
  assert.equal(data.models[0].requestCount, 1)
  data = await fetchLocalCodexModelUsage('today', { directory, now })
  assert.equal(data.models[0].requestCount, 2)
  assert.equal(localRowsToModels(data, 'today', now)[0].buckets.at(-1).requestCount, 2)
})
