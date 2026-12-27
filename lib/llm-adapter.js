// DSH LlmAdapter wrapper over the Codex app-server driver: exposes the real
// Codex model catalog (with reasoning efforts) and maps each DSH model call to
// one Codex turn.

const DESCRIPTION = 'Local Codex Agent via codex app-server'

function positiveInt(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

function textOf(message) {
  if (!message || !Array.isArray(message.content)) return ''
  return message.content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

/**
 * Extract the pending user prompt from a DSH model request. Codex keeps its own
 * thread history, so only user messages after the last non-user message are sent.
 */
export function extractUserPrompt(messages) {
  if (!Array.isArray(messages)) return ''
  let index = messages.length - 1
  const trailing = []
  while (index >= 0 && messages[index]?.role === 'user') {
    trailing.unshift(messages[index])
    index--
  }
  const joined = trailing.map(textOf).filter((text) => text.trim()).join('\n\n').trim()
  if (joined) return joined
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role !== 'user') continue
    const text = textOf(messages[i]).trim()
    if (text) return text
  }
  return ''
}

/** Extract the DSH system prompt from the leading system message or one-shot system slot. */
export function extractSystemPrompt(messages, system) {
  const parts = []
  const push = (text) => {
    const value = typeof text === 'string' ? text.trim() : ''
    if (value && !parts.includes(value)) parts.push(value)
  }
  push(system)
  if (Array.isArray(messages)) {
    for (const message of messages) {
      if (message?.role === 'system') push(textOf(message))
    }
  }
  return parts.join('\n\n')
}

function codexToolName(name) {
  let cleaned = String(name || '').trim().replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 60) || 'dsh_tool'
  // Codex reserves `mcp` and the `mcp__*` namespace for its own MCP tools.
  if (cleaned === 'mcp') cleaned = 'dsh_mcp'
  else if (cleaned.startsWith('mcp__')) cleaned = `dsh_${cleaned}`
  return cleaned.slice(0, 60)
}

/**
 * Project DSH tool declarations into Codex app-server dynamicTools and keep the
 * reverse name mapping used when Codex asks the client to execute a tool.
 */
export function collectDshTools(options) {
  let source = []
  if (Array.isArray(options?.tools)) {
    source = options.tools
  } else if (options?.toolHistory && typeof options.toolHistory === 'object') {
    const byName = new Map()
    for (const tool of Array.isArray(options.toolHistory.tools) ? options.toolHistory.tools : []) {
      if (tool?.name) byName.set(tool.name, tool)
    }
    for (const update of Array.isArray(options.toolHistory.updates) ? options.toolHistory.updates : []) {
      for (const tool of Array.isArray(update?.additions) ? update.additions : []) {
        if (tool?.name) byName.set(tool.name, tool)
      }
    }
    source = [...byName.values()]
  }
  const specs = []
  const nameMap = {}
  const used = new Set()
  for (const tool of source) {
    if (!tool || typeof tool !== 'object' || typeof tool.name !== 'string' || !tool.name.trim()) continue
    const original = tool.name.trim()
    let name = codexToolName(original)
    if (used.has(name)) {
      let index = 2
      while (used.has(`${name}_${index}`)) index++
      name = `${name}_${index}`
    }
    used.add(name)
    nameMap[name] = original
    const inputSchema = tool.parameters && typeof tool.parameters === 'object' && !Array.isArray(tool.parameters)
      ? tool.parameters
      : { type: 'object', properties: {} }
    specs.push({
      type: 'function',
      name,
      description: typeof tool.description === 'string' ? tool.description : '',
      inputSchema,
    })
  }
  return { tools: specs, nameMap }
}

/** Map Codex thread token usage (`last` turn breakdown) to DSH TokenUsage. */
export function mapCodexUsage(raw) {
  if (!raw || typeof raw !== 'object') return undefined
  const breakdown = raw.last && typeof raw.last === 'object'
    ? raw.last
    : raw.total && typeof raw.total === 'object' && (raw.total.inputTokens !== undefined || raw.total.outputTokens !== undefined)
      ? raw.total
      : undefined
  if (!breakdown) return undefined
  const cached = Math.max(0, Number(breakdown.cachedInputTokens) || 0)
  const cacheWrite = Math.max(0, Number(breakdown.cacheWriteInputTokens) || 0)
  const rawInput = Math.max(0, Number(breakdown.inputTokens) || 0)
  const inputTokens = Math.max(0, rawInput - cached - cacheWrite)
  const outputTokens = Math.max(0, Number(breakdown.outputTokens) || 0)
  const reasoningTokens = Math.max(0, Number(breakdown.reasoningOutputTokens) || 0)
  const totalTokens = Number(breakdown.totalTokens)
  return {
    inputTokens,
    outputTokens,
    ...Number.isFinite(totalTokens) ? { totalTokens } : {},
    ...cached > 0 ? { cacheReadTokens: cached } : {},
    ...cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {},
    ...reasoningTokens > 0 ? { reasoningTokens } : {},
  }
}

export function failureCodeFor(message, fallback = 'SERVER') {
  const text = String(message ?? '')
  if (/timed? ?out|timeout/i.test(text)) return 'TIMEOUT'
  if (/\blogin\b|\blog in\b|not logged in|unauthori[sz]ed|\bauth\b|authentication|credential/i.test(text)) return 'AUTH'
  return fallback
}

/** Translate Codex `model/list` reasoning metadata into DSH reasoning info. */
function reasoningFor(item, config) {
  const raw = Array.isArray(item?.supportedReasoningEfforts) ? item.supportedReasoningEfforts : []
  const efforts = []
  const seen = new Set()
  for (const option of raw) {
    const id = typeof option === 'string'
      ? option.trim()
      : typeof option?.reasoningEffort === 'string'
        ? option.reasoningEffort.trim()
        : ''
    if (!id || seen.has(id)) continue
    seen.add(id)
    const description = typeof option?.description === 'string' && option.description.trim()
      ? option.description.trim()
      : undefined
    efforts.push({ id, name: id, ...(description ? { description } : {}) })
  }
  if (efforts.length === 0) return undefined
  const configured = String(config.defaultReasoningEffort || '').trim()
  const defaultEffort = configured && seen.has(configured) ? configured : undefined
  return { efforts, ...(defaultEffort ? { defaultEffort } : {}) }
}

export function createCodexLlmAdapter({
  LlmAdapter,
  LlmError,
  driver,
  ctx,
  config = {},
  provider = 'codex',
  logger,
} = {}) {
  if (typeof LlmAdapter !== 'function') throw new Error('LlmAdapter is required')
  if (typeof LlmError !== 'function') throw new Error('LlmError is required')
  if (!driver || typeof driver.runTurn !== 'function') throw new Error('codex driver is required')
  const modelId = String(config.modelId || 'codex').trim() || 'codex'
  const displayName = String(config.displayName || 'Codex').trim() || 'Codex'
  const modelName = String(config.modelName || 'Codex').trim() || 'Codex'
  const contextWindow = positiveInt(config.contextWindow, 200_000)
  let catalogWarned = false

  const service = (name) => {
    try {
      const value = typeof ctx?.get === 'function' ? ctx.get(name) : undefined
      if (value !== undefined && value !== null) return value
    } catch {}
    try {
      return ctx?.[name]
    } catch {
      return undefined
    }
  }

  const resolveCwd = (sessionId) => {
    if (sessionId) {
      let session
      try { session = service('sessions')?.get?.(sessionId) } catch {}
      if (session) {
        try {
          const cwd = service('workingDirectory')?.get?.(session)
          if (typeof cwd === 'string' && cwd) return cwd
        } catch {}
        const headerCwd = session?.header?.cwd ?? session?.cwd
        if (typeof headerCwd === 'string' && headerCwd) return headerCwd
      }
    }
    return String(config.cwd || '').trim() || process.cwd()
  }

  const resolveAgent = (sessionId) => {
    if (!sessionId) return undefined
    try {
      return service('agents')?.get?.(sessionId) ?? undefined
    } catch {
      return undefined
    }
  }

  const warnCatalog = (error) => {
    if (catalogWarned) return
    catalogWarned = true
    logger?.warn?.(`codex-agent: failed to read Codex model catalog; falling back to "${modelId}": ${error?.message ?? error}`)
  }

  const loadCatalog = async (signal) => {
    if (typeof driver.listCodexModels !== 'function') return []
    return driver.listCodexModels({ signal })
  }

  const genericEntry = (route, id, name, description = DESCRIPTION) => ({
    provider: route,
    id,
    name,
    description,
    inputModalities: ['text'],
  })

  const entryFromItem = (route, item, withReasoning) => {
    const reasoning = withReasoning ? reasoningFor(item, config) : undefined
    const description = typeof item.description === 'string' && item.description.trim()
      ? item.description.trim()
      : DESCRIPTION
    return {
      ...genericEntry(route, item.id, String(item.displayName || item.model || item.id), description),
      ...(reasoning ? { reasoning } : {}),
    }
  }

  class CodexLlmAdapter extends LlmAdapter {
    providerInfo(route) {
      return { id: route, name: displayName }
    }

    async listModels(route) {
      let items
      try {
        items = await loadCatalog()
      } catch (error) {
        warnCatalog(error)
        return [genericEntry(route, modelId, modelName)]
      }
      if (!Array.isArray(items) || items.length === 0) {
        return [genericEntry(route, modelId, modelName)]
      }
      return items.map((item) => entryFromItem(route, item, false))
    }

    async resolveModel(route, model, signal) {
      let items = []
      try {
        items = await loadCatalog(signal)
      } catch (error) {
        warnCatalog(error)
      }
      const item = Array.isArray(items) ? items.find((candidate) => candidate.id === model) : undefined
      const entry = item
        ? entryFromItem(route, item, true)
        : genericEntry(route, model, model === modelId ? modelName : model)
      return { ...entry, context: { contextWindow } }
    }

    async *stream(options) {
      const signal = options?.signal
      if (signal?.aborted) throw new LlmError('Codex request aborted', 'ABORTED')
      const text = extractUserPrompt(options?.messages)
      if (!text) throw new LlmError('Codex adapter received no user text', 'INVALID_REQUEST')
      const sessionId = options?.sessionId !== undefined && options.sessionId !== null
        ? String(options.sessionId)
        : undefined
      const auxiliary = options?.purpose !== undefined || !sessionId
      const cwd = resolveCwd(sessionId)
      const agent = auxiliary ? undefined : resolveAgent(sessionId)
      const requestedModel = typeof options?.model === 'string' ? options.model.trim() : ''
      const model = requestedModel && requestedModel !== modelId ? requestedModel : undefined
      const requestedEffort = typeof options?.reasoningEffort === 'string'
        ? options.reasoningEffort.trim()
        : ''
      const effort = requestedEffort || undefined
      const instructions = extractSystemPrompt(options?.messages, options?.system)
      const projectedTools = auxiliary ? { tools: [], nameMap: {} } : collectDshTools(options)

      let result
      try {
        result = await driver.runTurn(sessionId ?? 'aux', {
          text,
          cwd,
          agent,
          signal,
          ephemeral: auxiliary,
          ...(instructions ? { instructions } : {}),
          ...(!auxiliary ? { dynamicTools: projectedTools.tools, toolNameMap: projectedTools.nameMap } : {}),
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
        })
      } catch (error) {
        if (error instanceof LlmError) throw error
        if (signal?.aborted || error?.name === 'AbortError') {
          throw new LlmError('Codex request aborted', 'ABORTED', { cause: error })
        }
        const code = error?.code === 'CODEX_REQUEST_TIMEOUT'
          ? 'TIMEOUT'
          : error?.code === 'CODEX_SERVER_EXITED'
            ? 'TRANSPORT'
            : 'SERVER'
        throw new LlmError(error?.message || 'Codex request failed', code, { cause: error })
      }

      if (signal?.aborted) throw new LlmError('Codex request aborted', 'ABORTED')
      if (!result.ok) {
        const message = result.error || 'Codex turn failed'
        const fallback = result.status === 'interrupted' ? 'ABORTED' : 'SERVER'
        throw new LlmError(message, failureCodeFor(message, fallback))
      }
      const answer = typeof result.answer === 'string' ? result.answer : ''
      if (!answer.trim()) throw new LlmError('Codex finished without a text answer', 'EMPTY_RESPONSE')
      if (logger && typeof logger.debug === 'function') {
        logger.debug(`codex-agent: turn ${result.turnId ?? '-'} completed for thread ${result.threadId}`)
      }

      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: answer }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: answer } }
      const usage = mapCodexUsage(result.usage)
      if (usage) yield { type: 'usage', usage }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }

  return new CodexLlmAdapter()
}