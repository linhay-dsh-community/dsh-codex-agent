import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CodexAgentDriver } from '../lib/driver.js'
import {
  collectDshTools,
  createCodexLlmAdapter,
  extractSystemPrompt,
  extractUserPrompt,
  mapCodexUsage,
} from '../lib/llm-adapter.js'

const here = dirname(fileURLToPath(import.meta.url))
const fakeServer = join(here, 'fake-app-server.mjs')

class StubLlmAdapter {}
class StubLlmError extends Error {
  constructor(message, code, options = {}) {
    super(message, options)
    this.name = 'LlmError'
    this.code = code
  }
}

function makeWrapper(dir) {
  const wrapper = join(dir, 'fake-codex')
  writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${fakeServer}"\n`, 'utf8')
  chmodSync(wrapper, 0o755)
  return wrapper
}

function setup({ config = {}, ctx, stateDir } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'codex-adapter-'))
  const fakeStateFile = join(dir, 'fake-state.json')
  const command = makeWrapper(dir)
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
    stateDir: stateDir ?? join(dir, 'state'),
    logger: { warn() {} },
  })
  const adapter = createCodexLlmAdapter({
    LlmAdapter: StubLlmAdapter,
    LlmError: StubLlmError,
    driver,
    ctx,
    config,
    provider: 'codex',
  })
  return { adapter, driver, dir, fakeStateFile }
}

async function drain(iterable) {
  const chunks = []
  for await (const chunk of iterable) chunks.push(chunk)
  return chunks
}

test('extractUserPrompt prefers trailing user messages and ignores assistant history', () => {
  assert.equal(extractUserPrompt([
    { role: 'user', content: [{ type: 'text', text: 'old question' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'old answer' }] },
    { role: 'user', content: [{ type: 'text', text: 'new question' }] },
  ]), 'new question')
  assert.equal(extractUserPrompt([
    { role: 'user', content: [{ type: 'text', text: 'part one' }] },
    { role: 'user', content: [{ type: 'text', text: 'part two' }] },
  ]), 'part one\n\npart two')
  assert.equal(extractUserPrompt([
    { role: 'user', content: [{ type: 'text', text: 'only user' }] },
    { role: 'tool', content: [{ type: 'text', text: 'tool output' }] },
  ]), 'only user')
  assert.equal(extractUserPrompt([]), '')
})

test('mapCodexUsage maps last-turn breakdown to DSH TokenUsage', () => {
  const breakdown = {
    totalTokens: 123,
    inputTokens: 100,
    cachedInputTokens: 20,
    cacheWriteInputTokens: 10,
    outputTokens: 23,
    reasoningOutputTokens: 5,
  }
  assert.deepEqual(mapCodexUsage({ last: breakdown, total: breakdown }), {
    inputTokens: 70,
    outputTokens: 23,
    totalTokens: 123,
    cacheReadTokens: 20,
    cacheWriteTokens: 10,
    reasoningTokens: 5,
  })
  assert.deepEqual(mapCodexUsage({ last: { inputTokens: 8, outputTokens: 3 } }), {
    inputTokens: 8,
    outputTokens: 3,
  })
  assert.equal(mapCodexUsage(null), undefined)
  assert.equal(mapCodexUsage({}), undefined)
})

test('adapter advertises the Codex model catalog with reasoning efforts and context window', async () => {
  const { adapter, driver, dir } = setup({ config: { contextWindow: 123456 } })
  try {
    assert.equal(adapter instanceof StubLlmAdapter, true)
    assert.deepEqual(adapter.providerInfo('codex'), { id: 'codex', name: 'Codex' })
    const models = await adapter.listModels('codex')
    assert.deepEqual(models.map((model) => model.id), ['fake-model', 'fake-mini'])
    assert.equal(models[0].provider, 'codex')
    assert.equal(models[0].name, 'Fake Model')
    assert.equal(models[0].description, 'Fake model for tests')
    assert.deepEqual(models[0].inputModalities, ['text'])
    assert.equal(models[0].reasoning, undefined, 'reasoning metadata is resolved per exact model')

    const resolved = await adapter.resolveModel('codex', 'fake-model')
    assert.equal(resolved.context.contextWindow, 123456)
    assert.equal(resolved.id, 'fake-model')
    assert.equal(resolved.provider, 'codex')
    assert.deepEqual(resolved.reasoning, {
      efforts: [
        { id: 'low', name: 'low', description: 'Fast responses with lighter reasoning' },
        { id: 'medium', name: 'medium', description: 'Balanced reasoning' },
        { id: 'high', name: 'high', description: 'Greater reasoning depth' },
      ],
    })
    const mini = await adapter.resolveModel('codex', 'fake-mini')
    assert.deepEqual(mini.reasoning.efforts.map((effort) => effort.id), ['low', 'high'])

    // Unknown/legacy model ids still resolve as generic metadata.
    const other = await adapter.resolveModel('codex', 'custom-id')
    assert.equal(other.id, 'custom-id')
    assert.equal(other.name, 'custom-id')
    assert.equal(other.reasoning, undefined)
    assert.ok(dir)
  } finally {
    await driver.dispose()
  }
})

test('configured defaultReasoningEffort becomes the model default when supported', async () => {
  const { adapter, driver } = setup({ config: { defaultReasoningEffort: 'high' } })
  try {
    const resolved = await adapter.resolveModel('codex', 'fake-model')
    assert.equal(resolved.reasoning.defaultEffort, 'high')
    const mini = await adapter.resolveModel('codex', 'fake-mini')
    assert.equal(mini.reasoning.defaultEffort, 'high')
  } finally {
    await driver.dispose()
  }
})

test('stream maps a DSH request to a real Codex turn and emits text/usage/finish', async () => {
  const { adapter, driver, dir } = setup()
  try {
    const tools = [{ name: 'ignored' }]
    const chunks = await drain(adapter.stream({
      provider: 'codex',
      model: 'codex',
      sessionId: 'sess-1',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'earlier' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'answer' }] },
        { role: 'user', content: [{ type: 'text', text: 'hello dsh' }] },
      ],
      tools,
    }))
    assert.deepEqual(chunks.map((chunk) => chunk.type), ['block-start', 'text-delta', 'block-end', 'usage', 'finish'])
    assert.equal(chunks[0].index, 0)
    assert.equal(chunks[0].blockType, 'text')
    assert.match(chunks[1].text, /^final:hello dsh\|thread:thr_1\|turn:1/)
    assert.deepEqual(chunks[2].block, { type: 'text', text: chunks[1].text })
    assert.deepEqual(chunks[3].usage, {
      inputTokens: 70,
      outputTokens: 23,
      totalTokens: 123,
      cacheReadTokens: 20,
      cacheWriteTokens: 10,
      reasoningTokens: 5,
    })
    assert.deepEqual(chunks[4], { type: 'finish', reason: { kind: 'stop' } })

    const second = await drain(adapter.stream({
      provider: 'codex',
      model: 'codex',
      sessionId: 'sess-1',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'again' }] }],
      tools,
    }))
    assert.match(second[1].text, /thread:thr_1\|turn:2\|\[resumed\]/)
  } finally {
    await driver.dispose()
  }
})

test('stream forwards the selected Codex model and reasoning effort to turn/start', async () => {
  const { adapter, driver } = setup()
  try {
    const chunks = await drain(adapter.stream({
      provider: 'codex',
      model: 'fake-mini',
      reasoningEffort: 'high',
      sessionId: 'sess-model',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    }))
    assert.match(chunks[1].text, /\|model=fake-mini\|effort=high/)
    assert.equal(driver.state.threads['sess-model'].model, 'fake-mini')

    const legacy = await drain(adapter.stream({
      provider: 'codex',
      model: 'codex',
      sessionId: 'sess-model',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'again' }] }],
    }))
    assert.equal(legacy[1].text.includes('|model='), false, 'legacy codex alias uses Codex config default')
  } finally {
    await driver.dispose()
  }
})

test('adapter resolves cwd and agent from DSH services and bridges approval through them', async () => {
  const calls = []
  const dir = mkdtempSync(join(tmpdir(), 'codex-adapter-cwd-'))
  let sessionCwd = dir
  const ctx = {
    get(name) {
      if (name === 'sessions') return { get: (id) => (id === 'sess-1' ? { header: { cwd: '/ignored' } } : undefined) }
      if (name === 'workingDirectory') return { get: () => sessionCwd }
      if (name === 'agents') return { get: (id) => (id === 'sess-1' ? { id, session: {} } : undefined) }
      if (name === 'approval') {
        return {
          async request(request) {
            calls.push(request)
            return 'allowed-once'
          },
        }
      }
      return undefined
    },
  }
  const { adapter, driver } = setup({ ctx })
  try {
    const chunks = await drain(adapter.stream({
      provider: 'codex',
      model: 'codex',
      sessionId: 'sess-1',
      messages: [{ role: 'user', content: [{ type: 'text', text: '[approve] from dsh' }] }],
    }))
    assert.match(chunks[1].text, /decision=accept/)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].toolName, 'codex_command')
    assert.equal(driver.state.threads['sess-1'].cwd, dir)
    assert.ok(sessionCwd)
  } finally {
    await driver.dispose()
  }
})

test('auxiliary or session-less requests run ephemeral and do not persist a thread', async () => {
  const { adapter, driver, dir } = setup()
  try {
    const aux = await drain(adapter.stream({
      provider: 'codex',
      model: 'codex',
      sessionId: 'sess-1',
      purpose: 'session-title',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'make a title' }] }],
    }))
    assert.match(aux[1].text, /^final:make a title\|thread:thr_1\|turn:1/)
    assert.deepEqual(driver.state.threads, {})
    const plain = await drain(adapter.stream({
      provider: 'codex',
      model: 'codex',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'no session' }] }],
    }))
    assert.equal(plain[4].reason.kind, 'stop')
    assert.deepEqual(driver.state.threads, {})
    assert.ok(dir)
  } finally {
    await driver.dispose()
  }
})

test('adapter maps failures to LlmError codes and aborts cleanly', async () => {
  const { adapter, driver, dir } = setup()
  try {
    await assert.rejects(
      drain(adapter.stream({
        provider: 'codex',
        model: 'codex',
        sessionId: 'sess-fail',
        messages: [{ role: 'user', content: [{ type: 'text', text: '[fail] auth' }] }],
      })),
      (error) => error instanceof StubLlmError && error.code === 'AUTH',
    )
    await assert.rejects(
      drain(adapter.stream({
        provider: 'codex',
        model: 'codex',
        sessionId: 'sess-empty',
        messages: [{ role: 'user', content: [{ type: 'text', text: '[empty] nothing' }] }],
      })),
      (error) => error instanceof StubLlmError && error.code === 'EMPTY_RESPONSE',
    )
    await assert.rejects(
      drain(adapter.stream({
        provider: 'codex',
        model: 'codex',
        sessionId: 'sess-none',
        messages: [{ role: 'assistant', content: [{ type: 'text', text: 'no user text' }] }],
      })),
      (error) => error instanceof StubLlmError && error.code === 'INVALID_REQUEST',
    )
    await assert.rejects(
      drain(adapter.stream({
        provider: 'codex',
        model: 'codex',
        sessionId: 'sess-crash',
        messages: [{ role: 'user', content: [{ type: 'text', text: '[crash] boom' }] }],
      })),
      (error) => error instanceof StubLlmError && error.code === 'TRANSPORT',
    )

    const controller = new AbortController()
    const pending = drain(adapter.stream({
      provider: 'codex',
      model: 'codex',
      sessionId: 'sess-abort',
      signal: controller.signal,
      messages: [{ role: 'user', content: [{ type: 'text', text: '[hang] slow' }] }],
    }))
    await new Promise((resolve) => setTimeout(resolve, 150))
    controller.abort()
    await assert.rejects(
      pending,
      (error) => error instanceof StubLlmError && error.code === 'ABORTED',
    )

    const aborted = new AbortController()
    aborted.abort()
    await assert.rejects(
      drain(adapter.stream({
        provider: 'codex',
        model: 'codex',
        sessionId: 'sess-preaborted',
        signal: aborted.signal,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'never sent' }] }],
      })),
      (error) => error instanceof StubLlmError && error.code === 'ABORTED',
    )
    assert.ok(dir)
  } finally {
    await driver.dispose()
  }
})

test('extractSystemPrompt and collectDshTools project DSH configuration', () => {
  assert.equal(extractSystemPrompt([
    { role: 'system', content: [{ type: 'text', text: 'You are DSH.' }, { type: 'text', text: 'Follow policy.' }] },
    { role: 'user', content: [{ type: 'text', text: 'hello' }] },
  ], undefined), 'You are DSH.\nFollow policy.')
  assert.equal(extractSystemPrompt([{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], 'One shot system'), 'One shot system')
  const projected = collectDshTools({
    toolHistory: {
      tools: [{ name: 'base_tool', description: 'Base', parameters: { type: 'object', properties: {} } }],
      updates: [{ additions: [{ name: 'dsh_echo_probe', description: 'Echo', parameters: { type: 'object', properties: { text: { type: 'string' } } } }] }],
    },
  })
  assert.deepEqual(projected.tools.map((tool) => tool.name), ['base_tool', 'dsh_echo_probe'])
  assert.deepEqual(projected.nameMap, { base_tool: 'base_tool', dsh_echo_probe: 'dsh_echo_probe' })
  const mcp = collectDshTools({
    tools: [
      { name: 'mcp__magpie-artifacts__artifact_check', description: 'MCP tool', parameters: { type: 'object', properties: {} } },
      { name: 'mcp', description: 'Reserved name', parameters: { type: 'object', properties: {} } },
    ],
  })
  assert.deepEqual(mcp.tools.map((tool) => tool.name), ['dsh_mcp__magpie-artifacts__artifact_check', 'dsh_mcp'])
  assert.deepEqual(mcp.nameMap, {
    'dsh_mcp__magpie-artifacts__artifact_check': 'mcp__magpie-artifacts__artifact_check',
    dsh_mcp: 'mcp',
  })
})

test('stream sends DSH system prompt and tools to Codex and executes item/tool/call through DSH tools', async () => {
  const executed = []
  const agent = { id: 'agent-1' }
  const ctx = {
    get(name) {
      if (name === 'agents') return { get: (sessionId) => (sessionId === 'sess-tools' ? agent : undefined) }
      if (name === 'tools') {
        return {
          execute: async ({ calls, signal, agent: callAgent }) => {
            executed.push({ calls, signal, agent: callAgent })
            return {
              results: [{
                callId: calls[0].id,
                result: {
                  isError: false,
                  content: [{ type: 'text', text: 'DSH_ECHO_RESULT:dsh-tool:from-codex' }],
                },
              }],
            }
          },
        }
      }
      return undefined
    },
  }
  const { adapter, driver, fakeStateFile } = setup({ ctx })
  try {
    const tools = [{
      name: 'dsh_echo_probe',
      description: 'Echo text from DSH tools',
      parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    }]
    const chunks = await drain(adapter.stream({
      provider: 'codex',
      model: 'fake-model',
      sessionId: 'sess-tools',
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'DSH_PERSONA_MARKER' }] },
        { role: 'user', content: [{ type: 'text', text: '[dsh-tool:dsh_echo_probe]' }] },
      ],
      tools,
    }))
    assert.match(chunks[1].text, /DSH_ECHO_RESULT:dsh-tool:from-codex/)
    assert.equal(executed.length, 1)
    assert.equal(executed[0].agent, agent)
    assert.equal(executed[0].calls[0].name, 'dsh_echo_probe')
    assert.equal(executed[0].calls[0].arguments, JSON.stringify({ text: 'from-codex' }))
    const state = JSON.parse(readFileSync(fakeStateFile, 'utf8'))
    assert.equal(state.requests[0].developerInstructions, 'DSH_PERSONA_MARKER')
    assert.deepEqual(state.requests[0].dynamicToolNames, ['dsh_echo_probe'])

    const second = await drain(adapter.stream({
      provider: 'codex',
      model: 'fake-model',
      sessionId: 'sess-tools',
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'DSH_PERSONA_MARKER_CHANGED' }] },
        { role: 'user', content: [{ type: 'text', text: 'again' }] },
      ],
      tools,
    }))
    assert.match(second[1].text, /thread:thr_2\|turn:1/, 'changed DSH system prompt starts a fresh Codex thread')
    const state2 = JSON.parse(readFileSync(fakeStateFile, 'utf8'))
    assert.equal(state2.requests[1].method, 'thread/start')
    assert.equal(state2.requests[1].developerInstructions, 'DSH_PERSONA_MARKER_CHANGED')
  } finally {
    await driver.dispose()
  }
})
