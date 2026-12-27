import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CodexAgentDriver, normalizeConfig } from '../lib/driver.js'
import { JsonRpcResponseError } from '../lib/jsonrpc.js'

const here = dirname(fileURLToPath(import.meta.url))
const fakeServer = join(here, 'fake-app-server.mjs')

function makeWrapper(dir) {
  const wrapper = join(dir, 'fake-codex')
  writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${fakeServer}"\n`, 'utf8')
  chmodSync(wrapper, 0o755)
  return wrapper
}

function setup({ config = {}, ctx, stateFile, stateDir, wrapper } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'codex-agent-'))
  const fakeStateFile = stateFile ?? join(dir, 'fake-state.json')
  const driverStateDir = stateDir ?? join(dir, 'state')
  const command = wrapper ?? makeWrapper(dir)
  const driver = new CodexAgentDriver({
    config: {
      command,
      env: { FAKE_STATE_FILE: fakeStateFile },
      requestTimeoutMs: 5_000,
      interruptGraceMs: 150,
      idleEvictMs: 0,
      ...config,
    },
    ctx,
    stateDir: driverStateDir,
    logger: { warn() {} },
  })
  return { driver, dir, fakeStateFile, stateDir: driverStateDir, command }
}

async function waitFor(predicate, timeoutMs = 2_000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const value = predicate()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('waitFor timed out')
}

test('normalizeConfig rejects invalid approval/sandbox values', () => {
  const config = normalizeConfig({ approvalPolicy: 'always', sandbox: 'root', maxServers: 0 })
  assert.equal(config.approvalPolicy, 'on-request')
  assert.equal(config.sandbox, 'workspace-write')
  assert.equal(config.maxServers, 4)
})

test('runTurn completes, returns final answer/usage and reuses the thread', async () => {
  const { driver, dir } = setup()
  try {
    const first = await driver.runTurn('s1', { text: 'hello', cwd: dir })
    assert.equal(first.ok, true)
    assert.equal(first.status, 'completed')
    assert.match(first.answer, /^final:hello\|thread:thr_1\|turn:1/)
    assert.equal(first.threadId, 'thr_1')
    assert.equal(first.turnId, 'turn_1')
    assert.equal(first.usage.last.totalTokens, 123)
    assert.equal(first.model, 'fake-model')

    const second = await driver.runTurn('s1', { text: 'again', cwd: dir })
    assert.equal(second.ok, true)
    assert.equal(second.threadId, 'thr_1')
    assert.match(second.answer, /turn:2/)
    assert.match(second.answer, /\[resumed\]/)
  } finally {
    await driver.dispose()
  }
})

test('ephemeral turns get throwaway threads and never persist bindings', async () => {
  const { driver, dir, stateDir } = setup()
  try {
    const [a, b] = await Promise.all([
      driver.runTurn('aux', { text: 'one', cwd: dir, ephemeral: true }),
      driver.runTurn('aux', { text: 'two', cwd: dir, ephemeral: true }),
    ])
    assert.equal(a.ok, true)
    assert.equal(b.ok, true)
    assert.notEqual(a.threadId, b.threadId)
    assert.equal(a.answer.includes('[resumed]'), false)
    assert.deepEqual(Object.keys(driver.state.threads), [])
    assert.equal(existsSync(join(stateDir, 'state.json')), false)
  } finally {
    await driver.dispose()
  }
  const persisted = JSON.parse(readFileSync(join(stateDir, 'state.json'), 'utf8'))
  assert.deepEqual(persisted.threads, {})
})

test('concurrent sessions share one app-server; same session is rejected with CODEX_BUSY', async () => {
  const { driver, dir } = setup()
  try {
    const [a, b] = await Promise.all([
      driver.runTurn('s1', { text: 'alpha', cwd: dir }),
      driver.runTurn('s2', { text: 'beta', cwd: dir }),
    ])
    assert.equal(a.ok, true)
    assert.equal(b.ok, true)
    assert.notEqual(a.threadId, b.threadId)
    assert.equal(driver.servers.size, 1)

    const controller = new AbortController()
    const first = driver.runTurn('s1', { text: '[slow] hold', cwd: dir, signal: controller.signal })
    await waitFor(() => driver.runs.get('s1')?.turnId)
    await assert.rejects(
      driver.runTurn('s1', { text: 'second', cwd: dir }),
      (error) => error.code === 'CODEX_BUSY',
    )
    controller.abort()
    const result = await first
    assert.equal(result.ok, false)
    assert.equal(result.status, 'interrupted')
  } finally {
    await driver.dispose()
  }
})

test('aborting the DSH signal interrupts the Codex turn; ignored interrupts fall back to grace timeout', async () => {
  const { driver, dir } = setup({ config: { interruptGraceMs: 80 } })
  try {
    const controller = new AbortController()
    const run = driver.runTurn('s1', { text: '[slow] abort me', cwd: dir, signal: controller.signal })
    await waitFor(() => driver.runs.get('s1')?.turnId)
    controller.abort()
    const result = await run
    assert.equal(result.status, 'interrupted')
    assert.equal(result.ok, false)

    const controller2 = new AbortController()
    const hung = driver.runTurn('s1', { text: '[hang] never completes', cwd: dir, signal: controller2.signal })
    await waitFor(() => driver.runs.get('s1')?.turnId)
    controller2.abort()
    const hungResult = await hung
    assert.equal(hungResult.ok, false)
    assert.equal(hungResult.status, 'interrupted')
    assert.equal(hungResult.answer, '')
  } finally {
    await driver.dispose()
  }
})

test('failed turns return ok=false with the Codex error message', async () => {
  const { driver, dir } = setup()
  try {
    const result = await driver.runTurn('s1', { text: '[fail] please', cwd: dir })
    assert.equal(result.ok, false)
    assert.equal(result.status, 'failed')
    assert.match(result.error, /Not logged in/)
  } finally {
    await driver.dispose()
  }
})

test('command approval bridges DSH approval decisions and falls back to decline without an agent', async () => {
  const requests = []
  const outcomes = []
  const ctx = {
    get(service) {
      if (service !== 'approval') return undefined
      return {
        async request(request) {
          requests.push(request)
          return outcomes.shift() ?? 'allowed-once'
        },
      }
    },
  }
  const { driver, dir } = setup({ ctx })
  try {
    const accepted = await driver.runTurn('s1', { text: '[approve] one', cwd: dir, agent: { id: 's1', session: {} } })
    assert.equal(accepted.ok, true)
    assert.match(accepted.answer, /decision=accept/)
    assert.equal(requests.at(-1).toolName, 'codex_command')
    assert.match(requests.at(-1).reason, /needs command approval/)
    assert.match(requests.at(-1).reason, /rm -rf tmp-\[approve\] one/)

    outcomes.push('rejected')
    const declined = await driver.runTurn('s1', { text: '[approve] two', cwd: dir, agent: { id: 's1', session: {} } })
    assert.match(declined.answer, /decision=decline/)

    outcomes.push('cancelled')
    const cancelled = await driver.runTurn('s1', { text: '[approve] three', cwd: dir, agent: { id: 's1', session: {} } })
    assert.match(cancelled.answer, /decision=cancel/)

    const before = requests.length
    const unattended = await driver.runTurn('s1', { text: '[approve] four', cwd: dir })
    assert.match(unattended.answer, /decision=decline/)
    assert.equal(requests.length, before)
  } finally {
    await driver.dispose()
  }
})

test('server crash rejects the active turn with CODEX_SERVER_EXITED and recovers on next call', async () => {
  const { driver, dir } = setup()
  try {
    await assert.rejects(
      driver.runTurn('s1', { text: '[crash] now', cwd: dir }),
      (error) => error.code === 'CODEX_SERVER_EXITED' && /fake crash boom/.test(error.message),
    )
    const recovered = await driver.runTurn('s2', { text: 'recover', cwd: dir })
    assert.equal(recovered.ok, true)
    assert.match(recovered.answer, /^final:recover/)
    assert.equal(driver.servers.size, 1)
    assert.equal([...driver.servers.values()][0].server.alive, true)
  } finally {
    await driver.dispose()
  }
})

test('thread binding persists across driver restarts and resumes the Codex thread', async () => {
  const first = setup()
  let threadId
  try {
    const result = await first.driver.runTurn('s1', { text: 'first life', cwd: first.dir })
    threadId = result.threadId
    assert.equal(threadId, 'thr_1')
  } finally {
    await first.driver.dispose()
  }
  const second = setup({
    stateDir: first.stateDir,
    stateFile: first.fakeStateFile,
    wrapper: first.command,
  })
  try {
    const resumed = await second.driver.runTurn('s1', { text: 'second life', cwd: first.dir })
    assert.equal(resumed.ok, true)
    assert.equal(resumed.threadId, threadId)
    assert.match(resumed.answer, /\[resumed\]/)
  } finally {
    await second.driver.dispose()
  }
})

test('thread/resume failure falls back to a new thread', async () => {
  const { driver, dir, stateDir, command } = setup()
  try {
    const first = await driver.runTurn('s1', { text: 'one', cwd: dir })
    assert.equal(first.threadId, 'thr_1')
  } finally {
    await driver.dispose()
  }
  const freshState = join(dir, 'fresh-fake-state.json')
  const second = setup({ stateDir, stateFile: freshState, wrapper: command })
  try {
    const result = await second.driver.runTurn('s1', { text: 'two', cwd: dir })
    assert.equal(result.ok, true)
    assert.equal(result.threadId, 'thr_1')
    assert.equal(result.answer.includes('[resumed]'), false)
  } finally {
    await second.driver.dispose()
  }
})

test('jsonrpc surface exports response error', () => {
  const error = new JsonRpcResponseError(-32001, 'nope')
  assert.equal(error.code, -32001)
  assert.equal(error.message, 'nope')
})