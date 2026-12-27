// Codex app-server driver behind the DSH LlmAdapter. It owns real
// `codex app-server --stdio` processes, persistent Codex threads per DSH
// session, one turn at a time, approval bridging and cancellation.

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { CodexAppServer, findCodexExecutable } from './app-server.js'

const ASK_FOR_APPROVAL = new Set(['untrusted', 'on-request', 'never'])
const SANDBOX_MODES = new Set(['read-only', 'workspace-write', 'danger-full-access'])

const DEFAULTS = {
  command: '',
  args: [],
  env: {},
  codexHome: '',
  approvalPolicy: 'on-request',
  sandbox: 'workspace-write',
  requestTimeoutMs: 120_000,
  turnTimeoutMs: 30 * 60_000,
  interruptGraceMs: 5_000,
  idleEvictMs: 15 * 60_000,
  maxServers: 4,
  unattendedApproval: 'decline',
  defaultModel: '',
  stateDir: '',
  modelCatalogTtlMs: 5 * 60_000,
}

export function normalizeConfig(config = {}) {
  const merged = { ...DEFAULTS, ...(config && typeof config === 'object' ? config : {}) }
  return {
    ...merged,
    command: String(merged.command || '').trim(),
    args: Array.isArray(merged.args) ? merged.args.map(String) : [],
    env: merged.env && typeof merged.env === 'object' ? merged.env : {},
    codexHome: String(merged.codexHome || '').trim(),
    approvalPolicy: ASK_FOR_APPROVAL.has(merged.approvalPolicy) ? merged.approvalPolicy : DEFAULTS.approvalPolicy,
    sandbox: SANDBOX_MODES.has(merged.sandbox) ? merged.sandbox : DEFAULTS.sandbox,
    requestTimeoutMs: positiveInt(merged.requestTimeoutMs, DEFAULTS.requestTimeoutMs),
    turnTimeoutMs: nonNegativeInt(merged.turnTimeoutMs, DEFAULTS.turnTimeoutMs),
    interruptGraceMs: positiveInt(merged.interruptGraceMs, DEFAULTS.interruptGraceMs),
    idleEvictMs: nonNegativeInt(merged.idleEvictMs, DEFAULTS.idleEvictMs),
    maxServers: Math.max(1, positiveInt(merged.maxServers, DEFAULTS.maxServers)),
    unattendedApproval: merged.unattendedApproval === 'cancel' ? 'cancel' : 'decline',
    defaultModel: String(merged.defaultModel || '').trim(),
    stateDir: String(merged.stateDir || '').trim(),
    modelCatalogTtlMs: nonNegativeInt(merged.modelCatalogTtlMs, DEFAULTS.modelCatalogTtlMs),
  }
}

function positiveInt(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

function nonNegativeInt(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback
}

function codedError(code, message, extra = {}) {
  const error = new Error(message)
  error.code = code
  Object.assign(error, extra)
  return error
}

function truncate(text, max) {
  const value = String(text ?? '')
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`
}

function abortError(signal) {
  const reason = signal?.reason
  if (reason instanceof Error) return reason
  const error = new Error(typeof reason === 'string' && reason ? reason : 'codex turn aborted')
  error.name = 'AbortError'
  return error
}

function delay(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function defaultState() {
  return { version: 1, threads: {} }
}

function configFingerprint(instructions, dynamicTools) {
  const tools = Array.isArray(dynamicTools)
    ? [...dynamicTools].sort((a, b) => String(a?.name || '').localeCompare(String(b?.name || '')))
    : []
  const hash = createHash('sha256')
  hash.update(String(instructions || ''))
  hash.update('\0')
  hash.update(JSON.stringify(tools))
  return hash.digest('hex')
}

export class CodexAgentDriver {
  #auxSeq = 0

  constructor({ config = {}, ctx, logger, stateDir, profileDir, now = () => Date.now() } = {}) {
    this.config = normalizeConfig(config)
    this.ctx = ctx
    this.logger = logger
    this.now = now
    this.stateDir = this.config.stateDir || stateDir || join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'codex-agent')
    this.statePath = join(this.stateDir, 'state.json')
    this.command = findCodexExecutable({ command: this.config.command, profileDir })
    this.servers = new Map()
    this.runs = new Map()
    this.starting = new Set()
    this.threadRuns = new Map()
    this.disposed = false
    this.modelCatalog = undefined
    this.modelCatalogLoading = undefined
    this.state = this.#loadState()
    const tickMs = Math.max(1_000, Math.min(60_000, Math.floor((this.config.idleEvictMs || 60_000) / 4) || 1_000))
    this.evictTimer = setInterval(() => { void this.#evictIdle().catch(() => {}) }, tickMs)
    this.evictTimer.unref?.()
  }

  /** Fetch and cache the configured Codex provider's model catalog. */
  async listCodexModels({ signal, refresh = false } = {}) {
    if (this.disposed) throw codedError('CODEX_DISPOSED', 'codex-agent plugin is disposed')
    const now = this.now()
    if (!refresh && this.modelCatalog && this.config.modelCatalogTtlMs > 0
      && now - this.modelCatalog.at < this.config.modelCatalogTtlMs) {
      return this.modelCatalog.models
    }
    if (!refresh && this.modelCatalogLoading) return this.modelCatalogLoading
    const loading = this.#fetchModelCatalog(signal).then((models) => {
      this.modelCatalog = { at: this.now(), models }
      return models
    }).finally(() => {
      if (this.modelCatalogLoading === loading) this.modelCatalogLoading = undefined
    })
    this.modelCatalogLoading = loading
    return loading
  }

  async #fetchModelCatalog(signal) {
    const server = new CodexAppServer({
      command: this.command,
      args: this.config.args,
      cwd: this.config.cwd || homedir(),
      env: this.#childEnv(),
      requestTimeoutMs: this.config.requestTimeoutMs,
      logger: this.logger,
    })
    try {
      await server.start({ signal })
      const models = []
      let cursor = null
      do {
        const response = await server.request('model/list', {
          limit: 100,
          includeHidden: false,
          ...(cursor ? { cursor } : {}),
        }, {
          signal,
          timeoutMs: Math.min(this.config.requestTimeoutMs, 30_000),
        })
        const page = Array.isArray(response?.data) ? response.data : []
        for (const item of page) {
          if (!item || typeof item !== 'object') continue
          if (typeof item.id !== 'string' || !item.id.trim()) continue
          models.push(item)
          if (models.length >= 500) break
        }
        cursor = typeof response?.nextCursor === 'string' && response.nextCursor ? response.nextCursor : null
      } while (cursor && models.length < 500)
      if (models.length === 0) {
        throw codedError('CODEX_PROTOCOL_ERROR', 'codex model/list returned no models')
      }
      return models
    } finally {
      await server.close().catch(() => {})
    }
  }

  #childEnv() {
    const env = { ...this.config.env }
    if (this.config.codexHome) env.CODEX_HOME = this.config.codexHome
    return env
  }

  async runTurn(sessionId, request = {}) {
    if (this.disposed) throw codedError('CODEX_DISPOSED', 'codex-agent plugin is disposed')
    const text = String(request.text ?? '').trim()
    if (!text) throw codedError('CODEX_EMPTY_PROMPT', 'codex turn needs a non-empty prompt')
    const cwd = request.cwd || process.cwd()
    const ephemeral = request.ephemeral === true
    const key = ephemeral ? `aux:${++this.#auxSeq}` : String(sessionId ?? '')
    if (!key) throw codedError('CODEX_NO_SESSION', 'codex turn needs a DSH session id')
    if (!ephemeral && (this.runs.has(key) || this.starting.has(key))) {
      throw codedError('CODEX_BUSY', 'this DSH session already has an active Codex turn')
    }
    const { signal } = request
    const instructions = typeof request.instructions === 'string' ? request.instructions.trim() : ''
    const dynamicTools = Array.isArray(request.dynamicTools) ? request.dynamicTools : []
    const toolNameMap = request.toolNameMap && typeof request.toolNameMap === 'object' ? request.toolNameMap : {}
    const fingerprint = ephemeral ? '' : configFingerprint(instructions, dynamicTools)
    if (signal?.aborted) throw abortError(signal)
    this.starting.add(key)
    let launch
    try {
      launch = ephemeral
        ? await this.#startEphemeralThread(cwd, signal, { instructions })
        : await this.#ensureThread(key, { cwd, signal, instructions, dynamicTools, fingerprint })
    } catch (error) {
      this.starting.delete(key)
      throw error
    }
    this.starting.delete(key)

    const { binding, server } = launch
    const run = {
      key,
      threadId: binding.threadId,
      turnId: null,
      pendingTurnId: null,
      server,
      agent: request.agent ?? null,
      toolNameMap,
      startedAt: this.now(),
      answerItems: new Map(),
      answerOrder: 0,
      deltas: new Map(),
      usage: null,
      lastError: null,
      terminal: null,
      early: [],
      abortController: new AbortController(),
      interruptSent: false,
      pendingInterrupt: false,
      interruptReason: 'interrupt',
      aborted: false,
      timedOut: false,
      completion: deferred(),
      cleanup: [],
    }
    run.completion.promise.catch(() => {})
    this.runs.set(key, run)
    this.threadRuns.set(run.threadId, run)

    const onAbort = () => {
      run.aborted = true
      run.interruptReason = 'aborted'
      try { run.abortController.abort(signal?.reason) } catch {}
      this.#issueInterrupt(run)
      this.#scheduleInterruptFallback(run, signal?.reason)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    run.cleanup.push(() => signal?.removeEventListener('abort', onAbort))
    if (this.config.turnTimeoutMs > 0) {
      const timer = setTimeout(() => {
        run.timedOut = true
        run.interruptReason = 'timeout'
        run.lastError = `Codex turn timed out after ${this.config.turnTimeoutMs}ms`
        try { run.abortController.abort(new Error(run.lastError)) } catch {}
        this.#issueInterrupt(run)
        this.#scheduleInterruptFallback(run, run.lastError)
      }, this.config.turnTimeoutMs)
      timer.unref?.()
      run.cleanup.push(() => clearTimeout(timer))
    }

    try {
      const modelOverride = typeof request.model === 'string' ? request.model.trim() : ''
      const effortOverride = typeof request.effort === 'string' ? request.effort.trim() : ''
      run.modelOverride = modelOverride
      const response = await server.request('turn/start', {
        threadId: run.threadId,
        input: [{ type: 'text', text, text_elements: [] }],
        ...(modelOverride ? { model: modelOverride } : {}),
        ...(effortOverride ? { effort: effortOverride } : {}),
      }, {
        signal: run.abortController.signal,
        timeoutMs: this.config.requestTimeoutMs,
      })
      const turnId = response?.turn?.id
      if (typeof turnId !== 'string' || !turnId) {
        throw codedError('CODEX_PROTOCOL_ERROR', 'codex turn/start returned no turn id')
      }
      run.turnId = turnId
      if (run.pendingInterrupt || run.aborted || run.timedOut) this.#issueInterrupt(run)
      for (const [method, params] of run.early.splice(0)) {
        const id = params?.turnId ?? params?.turn?.id
        if (typeof id === 'string' && id && id !== run.turnId) continue
        this.#applyRunNotification(run, method, params)
        if (run.terminal) break
      }
    } catch (error) {
      this.#cleanupRun(run)
      if (signal?.aborted) throw abortError(signal)
      throw error
    }

    let terminal
    try {
      terminal = await run.completion.promise
    } catch (error) {
      this.#cleanupRun(run)
      throw error
    }

    try {
      const status = terminal?.status ?? 'failed'
      let errorMessage
      if (status === 'failed') {
        errorMessage = terminal?.error?.message || run.lastError || 'Codex turn failed'
      } else if (status === 'interrupted') {
        errorMessage = terminal?.error?.message || run.lastError || (run.aborted
          ? 'Codex turn aborted'
          : run.timedOut
            ? 'Codex turn timed out'
            : 'Codex turn interrupted')
      }
      const result = {
        ok: status === 'completed',
        threadId: run.threadId,
        turnId: run.turnId ?? terminal?.id ?? null,
        status,
        answer: this.#selectAnswer(run),
        ...(errorMessage ? { error: errorMessage } : {}),
        usage: run.usage,
        model: run.modelOverride || binding.model || null,
        cwd,
        durationMs: Math.max(0, this.now() - run.startedAt),
      }
      if (!ephemeral) {
        if (run.modelOverride) binding.model = run.modelOverride
        binding.updatedAt = this.now()
        this.#saveState()
      }
      return result
    } finally {
      this.#cleanupRun(run)
    }
  }

  async dispose() {
    if (this.disposed) return
    this.disposed = true
    clearInterval(this.evictTimer)
    for (const run of this.runs.values()) {
      run.completion.reject(new Error('codex-agent disposed'))
    }
    this.#saveState()
    await Promise.allSettled([...this.servers.values()].map((entry) => entry.server.close()))
    this.servers.clear()
  }

  #loadState() {
    try {
      if (!existsSync(this.statePath)) return defaultState()
      const parsed = JSON.parse(readFileSync(this.statePath, 'utf8'))
      if (!parsed || typeof parsed !== 'object' || typeof parsed.threads !== 'object' || parsed.threads === null) return defaultState()
      const threads = {}
      for (const [sessionId, binding] of Object.entries(parsed.threads)) {
        if (!binding || typeof binding !== 'object') continue
        if (typeof binding.threadId !== 'string' || !binding.threadId) continue
        if (typeof binding.cwd !== 'string' || !binding.cwd) continue
        threads[sessionId] = { ...binding }
      }
      return { version: 1, threads }
    } catch (error) {
      this.logger?.warn?.(`codex-agent: ignoring unreadable state file: ${error.message}`)
      return defaultState()
    }
  }

  #saveState() {
    try {
      mkdirSync(this.stateDir, { recursive: true })
      const temp = `${this.statePath}.${process.pid}.tmp`
      writeFileSync(temp, `${JSON.stringify(this.state, null, 2)}\n`, 'utf8')
      renameSync(temp, this.statePath)
    } catch (error) {
      this.logger?.warn?.(`codex-agent: failed to persist state: ${error.message}`)
    }
  }

  async #ensureServer(cwd, signal) {
    const existing = this.servers.get(cwd)
    if (existing?.server.alive) {
      existing.lastUsedAt = this.now()
      return existing.server
    }
    if (existing?.starting) {
      const server = await existing.starting
      existing.lastUsedAt = this.now()
      return server
    }
    if (existing) this.servers.delete(cwd)
    const env = this.#childEnv()
    const server = new CodexAppServer({
      command: this.command,
      args: this.config.args,
      cwd,
      env,
      requestTimeoutMs: this.config.requestTimeoutMs,
      logger: this.logger,
      onNotification: (method, params) => this.#handleNotification(server, method, params),
      onRequest: (method, params) => this.#handleServerRequest(method, params),
      onExit: (info) => this.#handleServerExit(server, info),
    })
    const entry = { cwd, server, lastUsedAt: this.now(), starting: undefined }
    entry.starting = server.start({ signal }).then(() => server).catch((error) => {
      if (this.servers.get(cwd) === entry) this.servers.delete(cwd)
      throw error
    })
    this.servers.set(cwd, entry)
    try {
      await entry.starting
    } finally {
      entry.starting = undefined
    }
    return server
  }

  async #evictIdle() {
    if (this.disposed) return
    const now = this.now()
    const busy = new Set([...this.runs.values()].map((run) => run.server))
    const alive = [...this.servers.entries()]
      .filter(([, entry]) => entry.server.alive)
      .sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt)
    let liveCount = alive.length
    for (const [key, entry] of alive) {
      if (busy.has(entry.server)) continue
      const overCap = liveCount > this.config.maxServers
      const idle = this.config.idleEvictMs > 0 && now - entry.lastUsedAt > this.config.idleEvictMs
      if (!overCap && !idle) continue
      this.servers.delete(key)
      await entry.server.close().catch(() => {})
      liveCount--
    }
  }

  #handleServerExit(server, info) {
    for (const [key, entry] of [...this.servers.entries()]) {
      if (entry.server === server) this.servers.delete(key)
    }
    const message = `codex app-server exited (code=${info.code ?? 'null'}, signal=${info.signal ?? 'null'})`
    for (const run of [...this.runs.values()]) {
      if (run.server !== server) continue
      run.completion.reject(codedError('CODEX_SERVER_EXITED', info.stderrTail ? `${message}: ${truncate(info.stderrTail, 600)}` : message, {
        exitCode: info.code ?? null,
        exitSignal: info.signal ?? null,
        stderrTail: info.stderrTail ?? '',
      }))
    }
  }

  async #startEphemeralThread(cwd, signal, { instructions = '' } = {}) {
    const server = await this.#ensureServer(cwd, signal)
    const params = {
      cwd,
      ephemeral: true,
      approvalPolicy: this.config.approvalPolicy,
      sandbox: this.config.sandbox,
      ...(instructions ? { developerInstructions: instructions } : {}),
    }
    if (this.config.defaultModel) params.model = this.config.defaultModel
    const response = await server.request('thread/start', params, {
      signal,
      timeoutMs: this.config.requestTimeoutMs,
    })
    const thread = response?.thread
    const threadId = thread?.id
    if (typeof threadId !== 'string' || !threadId) {
      throw codedError('CODEX_PROTOCOL_ERROR', 'codex thread/start returned no thread id')
    }
    return {
      binding: { threadId, cwd, ephemeral: true, model: response?.model ?? thread?.model ?? this.config.defaultModel ?? null },
      server,
    }
  }

  async #ensureThread(sessionId, { cwd, signal, instructions = '', dynamicTools = [], fingerprint = '' }) {
    const existing = this.state.threads[sessionId]
    if (existing && existing.cwd === cwd && existing.configFingerprint === fingerprint) {
      try {
        const server = await this.#ensureServer(existing.cwd, signal)
        const params = {
          threadId: existing.threadId,
          cwd: existing.cwd,
          approvalPolicy: this.config.approvalPolicy,
          sandbox: this.config.sandbox,
          excludeTurns: true,
          ...(instructions ? { developerInstructions: instructions } : {}),
        }
        if (this.config.defaultModel) params.model = this.config.defaultModel
        const response = await server.request('thread/resume', params, {
          signal,
          timeoutMs: this.config.requestTimeoutMs,
        })
        const thread = response?.thread
        if (thread?.id && String(thread.id) !== existing.threadId) {
          throw new Error('thread/resume returned a different thread id')
        }
        const binding = {
          ...existing,
          configFingerprint: fingerprint,
          model: response?.model ?? thread?.model ?? existing.model ?? null,
          updatedAt: this.now(),
        }
        this.state.threads[sessionId] = binding
        this.#saveState()
        return { binding, server }
      } catch (error) {
        if (signal?.aborted) throw error
        this.logger?.warn?.(`codex-agent: thread resume failed, starting a new thread: ${error.message}`)
      }
    } else if (existing && existing.cwd === cwd) {
      this.logger?.debug?.('codex-agent: DSH system/tools changed; starting a fresh Codex thread')
    }
    const server = await this.#ensureServer(cwd, signal)
    const params = {
      cwd,
      ephemeral: false,
      approvalPolicy: this.config.approvalPolicy,
      sandbox: this.config.sandbox,
      ...(instructions ? { developerInstructions: instructions } : {}),
      ...(dynamicTools.length > 0 ? { dynamicTools } : {}),
    }
    if (this.config.defaultModel) params.model = this.config.defaultModel
    const response = await server.request('thread/start', params, {
      signal,
      timeoutMs: this.config.requestTimeoutMs,
    })
    const thread = response?.thread
    const threadId = thread?.id
    if (typeof threadId !== 'string' || !threadId) {
      throw codedError('CODEX_PROTOCOL_ERROR', 'codex thread/start returned no thread id')
    }
    const timestamp = this.now()
    const binding = {
      threadId,
      cwd,
      configFingerprint: fingerprint,
      model: response?.model ?? thread?.model ?? this.config.defaultModel ?? null,
      createdAt: timestamp,
      updatedAt: timestamp,
    }
    this.state.threads[sessionId] = binding
    this.#saveState()
    return { binding, server }
  }

  #issueInterrupt(run) {
    if (run.interruptSent) return
    if (!run.turnId) {
      run.pendingInterrupt = true
      return
    }
    run.interruptSent = true
    const turnId = run.turnId
    run.server.request('turn/interrupt', { threadId: run.threadId, turnId }, { timeoutMs: 10_000 }).catch((error) => {
      this.logger?.warn?.(`codex-agent: turn/interrupt failed: ${error.message}`)
    })
  }

  #scheduleInterruptFallback(run, reason) {
    if (run.fallbackTimer) return
    const message = reason instanceof Error
      ? reason.message
      : typeof reason === 'string' && reason && reason !== 'interrupt'
        ? reason
        : run.timedOut
          ? `Codex turn timed out after ${this.config.turnTimeoutMs}ms`
          : run.aborted
            ? 'Codex turn aborted'
            : 'Codex turn interrupted'
    const timer = setTimeout(() => {
      if (run.terminal) return
      this.#resolveTerminal(run, {
        id: run.turnId ?? run.pendingTurnId ?? null,
        status: run.timedOut ? 'failed' : 'interrupted',
        error: { message },
      })
    }, this.config.interruptGraceMs)
    timer.unref?.()
    run.fallbackTimer = timer
    run.cleanup.push(() => clearTimeout(timer))
  }

  #resolveTerminal(run, terminal) {
    if (run.terminal) return
    run.terminal = terminal
    run.completion.resolve(terminal)
  }

  #selectAnswer(run) {
    const items = [...run.answerItems.entries()].map(([itemId, item]) => ({
      itemId,
      phase: item.phase ?? null,
      text: item.text || (run.deltas.get(itemId) ?? []).join(''),
      order: item.order ?? 0,
    })).filter((item) => item.text.trim().length > 0)
    const latest = (phase) => items.filter((item) => item.phase === phase).sort((a, b) => a.order - b.order).at(-1)
    const chosen = latest('final_answer') ?? latest('partial_answer') ?? latest(null) ?? items.sort((a, b) => a.order - b.order).at(-1)
    if (chosen) return chosen.text
    const deltaItems = [...run.deltas.entries()].filter(([, chunks]) => chunks.length > 0)
    return deltaItems.length === 0 ? '' : deltaItems.at(-1)[1].join('')
  }

  #handleNotification(server, method, params) {
    const threadId = typeof params?.threadId === 'string' ? params.threadId : undefined
    if (!threadId) return
    const run = this.threadRuns.get(threadId)
    if (!run || run.server !== server) return
    if (run.turnId === null) {
      const id = params?.turnId ?? params?.turn?.id
      if (typeof id === 'string' && id) run.pendingTurnId = run.pendingTurnId ?? id
      if (run.early.length < 500) run.early.push([method, params])
      return
    }
    const id = params?.turnId ?? params?.turn?.id
    if (typeof id === 'string' && id && id !== run.turnId) return
    this.#applyRunNotification(run, method, params)
  }

  #applyRunNotification(run, method, params) {
    switch (method) {
      case 'item/agentMessage/delta': {
        const itemId = String(params?.itemId ?? '')
        const delta = typeof params?.delta === 'string' ? params.delta : ''
        if (!itemId || !delta) return
        const chunks = run.deltas.get(itemId) ?? []
        chunks.push(delta)
        run.deltas.set(itemId, chunks)
        if (!run.answerItems.has(itemId)) {
          run.answerItems.set(itemId, { phase: null, text: '', order: ++run.answerOrder })
        }
        return
      }
      case 'item/completed': {
        const item = params?.item
        if (!item || typeof item !== 'object' || item.type !== 'agentMessage') return
        const itemId = String(item.id ?? '')
        if (!itemId) return
        const existing = run.answerItems.get(itemId) ?? { phase: null, text: '', order: ++run.answerOrder }
        existing.phase = item.phase ?? null
        existing.text = typeof item.text === 'string' && item.text.length > 0
          ? item.text
          : (existing.text || (run.deltas.get(itemId) ?? []).join(''))
        run.answerItems.set(itemId, existing)
        return
      }
      case 'thread/tokenUsage/updated':
        if (params?.tokenUsage && typeof params.tokenUsage === 'object') run.usage = params.tokenUsage
        return
      case 'error': {
        const message = params?.error?.message ?? params?.message ?? 'Codex reported an error'
        run.lastError = String(message)
        return
      }
      case 'turn/completed': {
        const turn = params?.turn
        if (!turn || typeof turn !== 'object') return
        const id = turn.id ?? params?.turnId
        if (typeof id === 'string' && run.turnId && id !== run.turnId) return
        this.#resolveTerminal(run, turn)
        return
      }
      default:
        return
    }
  }

  async #handleServerRequest(method, params) {
    const run = this.threadRuns.get(params?.threadId)
    if (method === 'item/commandExecution/requestApproval') {
      const reason = [
        params?.reason ? String(params.reason) : '',
        params?.command ? `command: ${truncate(params.command, 400)}` : '',
        params?.cwd ? `cwd: ${truncate(params.cwd, 200)}` : '',
      ].filter(Boolean).join(' · ') || 'Codex requests command approval'
      return { decision: await this.#askApproval(run, { toolName: 'codex_command', reason }) }
    }
    if (method === 'item/fileChange/requestApproval') {
      const reason = params?.reason
        ? String(params.reason)
        : params?.grantRoot
          ? `Codex requests write access under ${truncate(params.grantRoot, 300)}`
          : 'Codex requests approval to apply file changes'
      return { decision: await this.#askApproval(run, { toolName: 'codex_file_change', reason }) }
    }
    if (method === 'item/permissions/requestApproval') return { permissions: {}, scope: 'turn' }
    if (method === 'item/tool/requestUserInput') return { answers: {} }
    if (method === 'mcpServer/elicitation/request') return { action: 'decline', content: null, _meta: null }
    if (method === 'item/tool/call') return await this.#handleToolCall(run, params)
    const error = new Error(`unsupported codex app-server request: ${method}`)
    error.name = 'JsonRpcResponseError'
    error.code = -32601
    throw error
  }

  async #handleToolCall(run, params) {
    const failed = (message) => ({
      contentItems: [{ type: 'inputText', text: String(message) }],
      success: false,
    })
    if (!run?.agent) return failed('DSH tool call rejected: no DSH agent is bound to this session')
    const tools = this.#service('tools')
    if (!tools || typeof tools.execute !== 'function') return failed('DSH tools service is unavailable')
    const originalName = run.toolNameMap?.[params?.tool] ?? params?.tool
    if (typeof originalName !== 'string' || !originalName) return failed('DSH tool call has no tool name')
    const callId = String(params?.callId || `codex_${this.now()}`)
    let args
    try {
      args = JSON.stringify(params?.arguments ?? {})
    } catch {
      args = '{}'
    }
    let batch
    try {
      batch = await tools.execute({
        calls: [{ type: 'tool-call', id: callId, name: originalName, arguments: args }],
        signal: run.abortController.signal,
        agent: run.agent,
      })
    } catch (error) {
      return failed(`DSH tool "${originalName}" failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    const result = batch?.results?.[0]?.result
    if (!result) return failed(`DSH tool "${originalName}" returned no result`)
    const contentItems = []
    for (const block of Array.isArray(result.content) ? result.content : []) {
      if (block?.type === 'text' && typeof block.text === 'string') {
        contentItems.push({ type: 'inputText', text: block.text })
      } else if (block?.type === 'image') {
        const label = block.attachment?.path || block.attachment?.name || block.attachment?.id || 'attachment'
        contentItems.push({ type: 'inputText', text: `[image: ${label}]` })
      } else if (block?.type === 'file') {
        const label = block.attachment?.path || block.attachment?.name || block.attachment?.id || 'attachment'
        contentItems.push({ type: 'inputText', text: `[file: ${label}]` })
      } else if (block !== undefined) {
        contentItems.push({ type: 'inputText', text: JSON.stringify(block) })
      }
    }
    if (contentItems.length === 0) {
      const fallback = result.isError
        ? result.error?.message || `DSH tool "${originalName}" failed`
        : JSON.stringify(result.value ?? null)
      contentItems.push({ type: 'inputText', text: fallback })
    }
    return { contentItems, success: !result.isError }
  }

  async #askApproval(run, { toolName, reason }) {
    let decision = this.config.unattendedApproval === 'cancel' ? 'cancel' : 'decline'
    const approval = this.#service('approval')
    if (run?.agent && approval && typeof approval.request === 'function' && this.config.approvalPolicy !== 'never') {
      try {
        const outcome = await approval.request({
          agent: run.agent,
          toolName,
          reason: truncate(reason, 800),
          signal: run.abortController.signal,
        })
        decision = outcome === 'allowed-once' ? 'accept' : outcome === 'cancelled' ? 'cancel' : 'decline'
      } catch (error) {
        this.logger?.warn?.(`codex-agent: DSH approval bridge failed; falling back to ${decision}: ${error.message}`)
      }
    }
    return decision
  }

  #service(name) {
    try {
      const viaGet = typeof this.ctx?.get === 'function' ? this.ctx.get(name) : undefined
      if (viaGet !== undefined && viaGet !== null) return viaGet
    } catch {}
    try {
      return this.ctx?.[name]
    } catch {
      return undefined
    }
  }

  #cleanupRun(run) {
    if (run.fallbackTimer) clearTimeout(run.fallbackTimer)
    for (const cleanup of run.cleanup.splice(0)) {
      try { cleanup() } catch {}
    }
    if (this.runs.get(run.key) === run) this.runs.delete(run.key)
    if (this.threadRuns.get(run.threadId) === run) this.threadRuns.delete(run.threadId)
  }
}