// Newline-delimited JSON-RPC 2.0 transport used by `codex app-server --stdio`.
// The wire is codex's own protocol; this file knows nothing about DSH.

const MAX_BUFFER_CHARS = 32 * 1024 * 1024

export class JsonRpcResponseError extends Error {
  constructor(code, message, data) {
    super(message)
    this.name = 'JsonRpcResponseError'
    this.code = code
    this.data = data
  }
}

function abortError(signal) {
  const reason = signal?.reason
  if (reason instanceof Error) return reason
  const error = new Error(typeof reason === 'string' && reason ? reason : 'request aborted')
  error.name = 'AbortError'
  return error
}

export class JsonRpcLineTransport {
  #nextId = 1
  #pending = new Map()
  #buffer = ''
  #closed = false
  #started = false

  constructor({ input, output, onRequest, onNotification, onProtocolError, requestTimeoutMs = 120_000 }) {
    this.input = input
    this.output = output
    this.onRequest = onRequest
    this.onNotification = onNotification
    this.onProtocolError = onProtocolError
    this.requestTimeoutMs = requestTimeoutMs
    this.onData = (chunk) => this.#handleData(chunk)
  }

  get closed() {
    return this.#closed
  }

  get pendingCount() {
    return this.#pending.size
  }

  start() {
    if (this.#started || this.#closed) return
    this.#started = true
    this.input.setEncoding?.('utf8')
    this.input.on('data', this.onData)
  }

  request(method, params, { signal, timeoutMs = this.requestTimeoutMs } = {}) {
    if (this.#closed) return Promise.reject(new Error('codex app-server transport is closed'))
    if (signal?.aborted) return Promise.reject(abortError(signal))
    const id = this.#nextId++
    return new Promise((resolve, reject) => {
      let timer
      const cleanup = () => {
        if (timer) clearTimeout(timer)
        if (signal) signal.removeEventListener('abort', onAbort)
      }
      const onAbort = () => {
        if (!this.#pending.delete(id)) return
        cleanup()
        reject(abortError(signal))
      }
      if (signal) signal.addEventListener('abort', onAbort, { once: true })
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          if (!this.#pending.delete(id)) return
          cleanup()
          const error = new Error(`codex app-server request timed out: ${method}`)
          error.code = 'CODEX_REQUEST_TIMEOUT'
          reject(error)
        }, timeoutMs)
        timer.unref?.()
      }
      this.#pending.set(id, { resolve, reject, cleanup, method })
      try {
        this.#write({ id, method, params })
      } catch (error) {
        this.#pending.delete(id)
        cleanup()
        reject(error)
      }
    })
  }

  notify(method, params) {
    if (this.#closed) return
    this.#write(params === undefined ? { method } : { method, params })
  }

  respond(id, result) {
    if (this.#closed) return
    this.#write({ id, result: result === undefined ? null : result })
  }

  respondError(id, code, message, data) {
    if (this.#closed) return
    const error = { code, message }
    if (data !== undefined) error.data = data
    this.#write({ id, error })
  }

  close(error) {
    if (this.#closed) return
    this.#closed = true
    if (this.#started) {
      this.input.off('data', this.onData)
      this.input.removeListener('data', this.onData)
    }
    const reason = error instanceof Error ? error : new Error('codex app-server transport closed')
    for (const [id, entry] of this.#pending) {
      this.#pending.delete(id)
      entry.cleanup()
      entry.reject(reason)
    }
    this.#buffer = ''
  }

  #write(message) {
    if (this.#closed) throw new Error('codex app-server transport is closed')
    this.output.write(`${JSON.stringify(message)}\n`)
  }

  #handleData(chunk) {
    this.#buffer += chunk
    if (this.#buffer.length > MAX_BUFFER_CHARS) {
      const error = new Error('codex app-server sent an oversized JSON-RPC frame')
      this.onProtocolError?.(error)
      this.close(error)
      return
    }
    let newline = this.#buffer.indexOf('\n')
    while (newline >= 0) {
      const line = this.#buffer.slice(0, newline)
      this.#buffer = this.#buffer.slice(newline + 1)
      if (line.trim()) this.#dispatchLine(line)
      if (this.#closed) return
      newline = this.#buffer.indexOf('\n')
    }
  }

  #dispatchLine(line) {
    let message
    try {
      message = JSON.parse(line)
    } catch (error) {
      this.onProtocolError?.(new Error(`codex app-server emitted invalid JSON: ${error.message}`))
      return
    }
    if (!message || typeof message !== 'object') return
    if (message.id !== undefined && typeof message.method !== 'string') {
      const entry = this.#pending.get(message.id)
      if (!entry) return
      this.#pending.delete(message.id)
      entry.cleanup()
      if (message.error) {
        const error = new JsonRpcResponseError(
          message.error.code ?? -32000,
          typeof message.error.message === 'string' ? message.error.message : `${entry.method} failed`,
          message.error.data,
        )
        entry.reject(error)
      } else {
        entry.resolve(message.result)
      }
      return
    }
    if (typeof message.method !== 'string') return
    if (message.id !== undefined) {
      Promise.resolve()
        .then(() => this.onRequest?.(message.method, message.params ?? {}, message.id))
        .then(
          (result) => this.respond(message.id, result),
          (error) => {
            if (error?.name === 'JsonRpcResponseError') {
              this.respondError(message.id, error.code ?? -32603, error.message, error.data)
            } else {
              this.respondError(message.id, -32603, error instanceof Error ? error.message : String(error))
            }
          },
        )
      return
    }
    try {
      this.onNotification?.(message.method, message.params ?? {})
    } catch (error) {
      this.onProtocolError?.(error instanceof Error ? error : new Error(String(error)))
    }
  }
}