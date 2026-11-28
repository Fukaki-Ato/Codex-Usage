const { isOpenAiModel } = require('./models.cjs')

const ZERO_USAGE = [0, 0, 0, 0, 0, 0]

function loggedUsage(value) {
  if (!value || typeof value !== 'object') return null
  const fields = [
    value.input_tokens, value.cached_input_tokens, value.cache_write_input_tokens ?? value.cache_write_tokens,
    value.output_tokens, value.reasoning_output_tokens, value.total_tokens,
  ]
  if (fields.every((field) => field == null)) return null
  const usage = fields.map((field) => {
    if (field == null) return 0
    if (typeof field === 'number' || (typeof field === 'string' && field.trim())) return Number(field)
    return NaN
  })
  if (!usage.every((number) => Number.isSafeInteger(number) && number >= 0)) return null
  if (fields[5] == null) usage[5] = usage[0] + usage[2] + usage[3]
  return usage
}

function sameUsage(left, right) {
  return left && right && left.every((value, index) => value === right[index])
}

function usageDelta(current, previous) {
  if (!current || !previous) return null
  const delta = current.map((value, index) => value - previous[index])
  return delta.every((value) => value >= 0) ? delta : null
}

function modelName(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function tierForModel(settings, model) {
  const settingsModel = modelName(settings?.model)
  return !settingsModel || settingsModel.toLowerCase() === model.toLowerCase() ? settings?.service_tier : undefined
}

function createRolloutParser() {
  const entries = []
  const turns = new Map()
  let threadId
  let ownHistoryStart
  let sessionModel
  let hasSessionMeta = false
  let threadSettings
  let activeTurn
  let currentModel
  let lastTurnContext
  let contextTokens
  let previousTotal = ZERO_USAGE
  let pendingRecord
  let hasResponseRecord = false
  let malformed = 0
  let unresolved = 0

  function startTurn(turnId, contextWindow) {
    activeTurn = { id: turnId, settings: threadSettings, contextWindow, previousContext: lastTurnContext, previousContextTokens: contextTokens }
    if (turnId) turns.set(turnId, activeTurn)
    pendingRecord = undefined
  }

  function applyPreviousModelForCompaction(turn, nextModel, compHash) {
    const previous = turn.previousContext
    const compaction = turn.earlyCompaction
    if (!compaction || !isOpenAiModel(previous?.model) || !nextModel || previous.model === nextModel) return
    // Codex can use the previous model for pre-turn compaction when its
    // compatibility hash changes or the context exceeds the smaller window.
    const hashChanged = previous.compHash && compHash && previous.compHash !== compHash
    const downshift = turn.contextWindow > 0 && previous.contextWindow > turn.contextWindow && turn.previousContextTokens >= turn.contextWindow
    if (!hashChanged && !downshift) return
    compaction.entry.model = previous.model
    compaction.entry.serviceTier = compaction.serviceTier ?? previous.serviceTier ?? tierForModel(previous.settings, previous.model)
  }

  function addEntry(event, usage, responseId, owner) {
    const payload = event.payload
    const turn = turns.get(payload.turn_id) ?? activeTurn
    const settings = turn ? turn.settings : threadSettings
    const settingsModel = modelName(settings?.model)
    const model = modelName(payload.model) ?? turn?.model ?? (turn ? settingsModel ?? currentModel : currentModel ?? settingsModel) ?? sessionModel
    if (model && !isOpenAiModel(model)) return
    const timestampMs = typeof event.timestamp === 'string' ? Date.parse(event.timestamp) : NaN
    if (!model || !Number.isFinite(timestampMs)) {
      unresolved += 1
      return
    }
    if (turn) turn.hasUsage = true
    const serviceTier = payload.service_tier ?? turn?.serviceTier ?? tierForModel(settings, model)
    const [inputTokens, cachedInputTokens, cacheWriteTokens, outputTokens, reasoningTokens] = usage
    const cachedTokens = Math.min(inputTokens, cachedInputTokens)
    const entry = {
      model, timestampMs, serviceTier, responseId, threadId: owner,
      counts: { cachedTokens, uncachedTokens: inputTokens - cachedTokens, cacheWriteTokens, outputTokens, reasoningTokens },
    }
    entries.push(entry)
    if (event.type === 'token_usage_record' && turn && turn === activeTurn && !turn.model && !modelName(payload.model)) {
      turn.earlyResponse = { entry, serviceTier: payload.service_tier }
    }
  }

  function consume(line) {
    if (!line.trim()) return
    let event
    try {
      event = JSON.parse(line)
    } catch {
      malformed += 1
      return
    }
    const payload = event?.payload ?? {}
    if (event?.type === 'session_meta') {
      if (!hasSessionMeta) {
        hasSessionMeta = true
        threadId = payload.id
        sessionModel = modelName(payload.model)
        ownHistoryStart = payload.subagent_history_start_ordinal
        if (payload.forked_from_id || payload.history_base || ownHistoryStart > 0) previousTotal = null
      }
      return
    }
    if (Number.isSafeInteger(ownHistoryStart) && Number.isSafeInteger(event?.ordinal) && event.ordinal < ownHistoryStart) return

    if (event?.type === 'token_usage_record') {
      const usage = loggedUsage(payload.usage)
      if (!usage) {
        unresolved += 1
        return
      }
      // The response record is persisted before its optional context/rate-limit snapshot.
      pendingRecord = usage
      hasResponseRecord = true
      if (threadId && payload.thread_id && payload.thread_id !== threadId) return
      addEntry(event, usage, typeof payload.response_id === 'string' ? payload.response_id : undefined, payload.thread_id ?? threadId)
      return
    }
    if (event?.type === 'compacted') {
      if (activeTurn?.earlyResponse && !activeTurn.model) {
        activeTurn.earlyCompaction = activeTurn.earlyResponse
        activeTurn.earlyResponse = undefined
        applyPreviousModelForCompaction(activeTurn, modelName(activeTurn.settings?.model))
      }
      contextTokens = undefined
      return
    }
    if (event?.type === 'world_state' || event?.type === 'turn_context') {
      const mode = payload.state?.collaboration_mode ?? payload.collaboration_mode
      const model = modelName(payload.model) ?? modelName(mode?.model) ?? modelName(mode?.settings?.model)
      if (event.type === 'turn_context' && (!activeTurn?.id || (payload.turn_id && payload.turn_id !== activeTurn.id))) startTurn(payload.turn_id)
      if (model) {
        currentModel = model
        if (activeTurn) activeTurn.model = model
      }
      if (activeTurn && payload.service_tier !== undefined) activeTurn.serviceTier = payload.service_tier
      if (activeTurn && event.type === 'turn_context') {
        activeTurn.compHash = payload.comp_hash
        applyPreviousModelForCompaction(activeTurn, model, payload.comp_hash)
        activeTurn.earlyCompaction = undefined
        activeTurn.earlyResponse = undefined
        if (activeTurn.model) lastTurnContext = activeTurn
      }
      return
    }
    if (event?.type !== 'event_msg') return
    if (payload.type === 'thread_settings_applied') {
      if (threadId && payload.thread_id && payload.thread_id !== threadId) return
      if (payload.thread_settings && typeof payload.thread_settings === 'object' && !Array.isArray(payload.thread_settings)) {
        // Codex can write the initial checkpoint after the first turn context.
        if (!threadSettings && activeTurn && !activeTurn.hasUsage) activeTurn.settings = payload.thread_settings
        threadSettings = payload.thread_settings
      }
    } else if (payload.type === 'task_started' || payload.type === 'turn_started') {
      if (!payload.turn_id || activeTurn?.id !== payload.turn_id) startTurn(payload.turn_id, payload.model_context_window)
    } else if (payload.type === 'task_complete' || payload.type === 'turn_complete' || payload.type === 'turn_aborted') {
      if (!payload.turn_id || !activeTurn?.id || activeTurn.id === payload.turn_id) {
        activeTurn = undefined
        pendingRecord = undefined
      }
    } else if (payload.type === 'token_count' && payload.info) {
      if (threadId && payload.thread_id && payload.thread_id !== threadId) return
      const total = loggedUsage(payload.info.total_token_usage)
      const last = loggedUsage(payload.info.last_token_usage)
      const delta = usageDelta(total, previousTotal)
      const repeated = sameUsage(total, previousTotal)
      if (total) previousTotal = total
      // Rate-limit-only updates can repeat the last response, including after a turn has ended.
      if (repeated) return
      if (last?.slice(0, 5).some((count) => count > 0)) contextTokens = last[5]
      if (sameUsage(pendingRecord, last ?? delta)) {
        pendingRecord = undefined
        return
      }
      pendingRecord = undefined
      const usage = last ?? (!hasResponseRecord ? delta : null)
      if (usage?.slice(0, 5).some((count) => count > 0)) {
        if (!total && previousTotal) previousTotal = previousTotal.map((value, index) => value + usage[index])
        addEntry(event, usage)
      } else if ((!usage && (payload.info.last_token_usage || payload.info.total_token_usage)) || (!last && usage?.[5] > 0)) {
        unresolved += 1
      }
    }
  }

  return { consume, finish: () => ({ entries, malformed, unresolved }) }
}

module.exports = { createRolloutParser }
