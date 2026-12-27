// Lifecycle and transport for one real `codex app-server --stdio` process.

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { JsonRpcLineTransport } from './jsonrpc.js'

const STDERR_LIMIT = 8192
const DEFAULT_GRACE_MS = 1500

function delay(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

/** Resolve the codex executable without relying on the GUI app's minimal PATH. */
export function findCodexExecutable({ command = '', env = process.env, profileDir } = {}) {
  const configured = String(command || '').trim()
  if (configured) return configured
  const fromEnv = String(env.CODEX_BIN || '').trim()
  if (fromEnv) return fromEnv
  const home = homedir()
  const candidates = [
    join(home, '.local/bin/codex'),
    '/opt/homebrew/bin/codex',
    '/usr/local/bin/codex',
    join(home, '.cargo/bin/codex'),
    profileDir ? join(profileDir, 'node_modules/.bin/codex') : '',
  ].filter(Boolean)
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return 'codex'
}

export class CodexAppServer {
  #stderr = ''
  #exited = false
  #exitWaiters = []
  #closing = undefined

  constructor({
    command,
    args = [],
    cwd,
    env = {},
    requestTimeoutMs = 120_000,
    graceMs = DEFAULT_GRACE_MS,
    onNotification,
    onRequest,
    onExit,
    onProtocolError,
    logger,
  }) {
    this.command = command
    this.args = args
    this.cwd = cwd
    this.env = env
    this.requestTimeoutMs = requestTimeoutMs
    this.graceMs = graceMs
    this.onNotification = onNotification
    this.onRequest = onRequest
    this.onExit = onExit
    this.onProtocolError = onProtocolError
    this.logger = logger
    this.child = undefined
    this.transport = undefined
    this.info = undefined
    this.exitInfo = undefined
  }

  get alive() {
    return Boolean(this.child) && !this.#exited && !this.transport?.closed
  }

  get stderrTail() {
    return this.#stderr
  }

  async start({ signal } = {}) {
    if (this.child) throw new Error('codex app-server already started')
    const child = spawn(this.command, ['app-server', '--stdio', ...this.args], {
      cwd: this.cwd,
      env: { ...process.env, ...this.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.child = child
    const spawnResult = new Promise((resolve, reject) => {
      child.once('spawn', resolve)
      child.once('error', reject)
    })
    child.on('error', (error) => {
      this.#appendStderr(`[spawn error] ${error.message}\n`)
      this.#markExited({ code: null, signal: null, error })
    })
    child.stdin?.on('error', () => {})
    child.stdout?.on('error', () => {})
    child.stderr?.on('error', () => {})
    child.stderr?.setEncoding?.('utf8')
    child.stderr?.on('data', (chunk) => this.#appendStderr(String(chunk)))
    child.on('exit', (code, exitSignal) => {
      this.#markExited({ code, signal: exitSignal })
    })

    this.transport = new JsonRpcLineTransport({
      input: child.stdout,
      output: child.stdin,
      requestTimeoutMs: this.requestTimeoutMs,
      onNotification: (method, params) => this.onNotification?.(method, params),
      onRequest: (method, params, id) => {
        if (!this.onRequest) throw new Error(`unsupported codex app-server request: ${method}`)
        return this.onRequest(method, params, id)
      },
      onProtocolError: (error) => {
        this.logger?.warn?.(`codex app-server protocol error: ${error.message}`)
        this.onProtocolError?.(error)
      },
    })
    this.transport.start()

    try {
      await spawnResult
      const result = await this.transport.request('initialize', {
        clientInfo: {
          name: 'dsh-codex-agent',
          title: 'DSH Codex Agent',
          version: '0.1.0',
        },
        capabilities: { experimentalApi: false, requestAttestation: false },
      }, { signal })
      this.info = result && typeof result === 'object' ? result : {}
      this.transport.notify('initialized')
      return this.info
    } catch (error) {
      await this.close().catch(() => {})
      throw error
    }
  }

  request(method, params, options = {}) {
    if (!this.transport) return Promise.reject(new Error('codex app-server is not started'))
    return this.transport.request(method, params, options)
  }

  notify(method, params) {
    this.transport?.notify(method, params)
  }

  async close() {
    if (this.#closing) return this.#closing
    this.#closing = (async () => {
      const child = this.child
      const transport = this.transport
      transport?.close(new Error('codex app-server closed'))
      if (!child || this.#exited) return
      try {
        child.stdin?.end()
      } catch {}
      await Promise.race([this.#waitExited(), delay(this.graceMs)])
      if (this.#exited) return
      try {
        child.kill('SIGTERM')
      } catch {}
      await Promise.race([this.#waitExited(), delay(1000)])
      if (this.#exited) return
      try {
        child.kill('SIGKILL')
      } catch {}
      await Promise.race([this.#waitExited(), delay(1000)])
    })()
    return this.#closing
  }

  #waitExited() {
    if (this.#exited) return Promise.resolve()
    return new Promise((resolve) => this.#exitWaiters.push(resolve))
  }

  #markExited(info) {
    if (this.#exited) return
    this.#exited = true
    this.exitInfo = { ...info, stderrTail: this.#stderr }
    this.transport?.close(new Error(
      `codex app-server exited (code=${info.code ?? 'null'}, signal=${info.signal ?? 'null'})${this.#stderr ? `: ${this.#stderr.slice(-500)}` : ''}`,
    ))
    for (const resolve of this.#exitWaiters.splice(0)) resolve()
    this.onExit?.(this.exitInfo)
  }

  #appendStderr(text) {
    this.#stderr += text
    if (this.#stderr.length > STDERR_LIMIT) {
      this.#stderr = this.#stderr.slice(-STDERR_LIMIT)
    }
  }
}