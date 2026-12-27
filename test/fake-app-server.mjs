// Minimal fake of `codex app-server --stdio` for driver tests. It speaks the same
// newline-delimited JSON-RPC 2.0 protocol and simulates thread/turn/approval flows.
// Behaviour is selected by markers inside the turn text: [slow], [hang], [crash], [approve].

import { existsSync, readFileSync, writeFileSync } from 'node:fs'

const stateFile = process.env.FAKE_STATE_FILE || ''
let state = { nextThread: 1, nextTurn: 1, threads: {}, requests: [] }
if (stateFile && existsSync(stateFile)) {
  try {
    const parsed = JSON.parse(readFileSync(stateFile, 'utf8'))
    if (parsed && typeof parsed === 'object') state = { ...state, ...parsed, threads: parsed.threads ?? {}, requests: Array.isArray(parsed.requests) ? parsed.requests : [] }
  } catch {}
}
const save = () => {
  if (stateFile) writeFileSync(stateFile, JSON.stringify(state))
}

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`)
let serverReqSeq = 1
const pendingServerRequests = new Map()

function askClient(method, params) {
  const id = `srv_${serverReqSeq++}`
  return new Promise((resolve) => {
    pendingServerRequests.set(id, resolve)
    send({ id, method, params })
  })
}

const activeTurns = new Map()

function waitForInterrupt(threadId, turnId) {
  return new Promise((resolve) => {
    const timer = setInterval(() => {
      const entry = activeTurns.get(`${threadId}:${turnId}`)
      if (entry?.interrupted) {
        clearInterval(timer)
        resolve(true)
      }
    }, 5)
    timer.unref?.()
  })
}

async function runTurn({ threadId, turnId, text, resumed, turnNumber, model, effort }) {
  const key = `${threadId}:${turnId}`
  activeTurns.set(key, { interrupted: false })
  send({ method: 'turn/started', params: { threadId, turn: { id: turnId, status: 'inProgress', items: [] } } })

  if (text.includes('[crash]')) {
    send({ method: 'item/started', params: { threadId, turnId, item: { id: `cmd_${turnId}`, type: 'commandExecution', command: 'boom', status: 'inProgress' } } })
    process.stderr.write('fake crash boom\n')
    setTimeout(() => process.exit(1), 20)
    return
  }

  if (text.includes('[hang]')) {
    // Ignore turn/interrupt on purpose: driver must hit its interrupt grace fallback.
    return
  }

  if (text.includes('[slow]')) {
    await waitForInterrupt(threadId, turnId)
    send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'interrupted', items: [] } } })
    return
  }

  if (text.includes('[fail]')) {
    send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'failed', error: { message: 'Not logged in. Run codex login' }, items: [] } } })
    return
  }

  if (text.includes('[empty]')) {
    send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed', items: [] } } })
    return
  }

  let toolLine = ''
  const toolMarker = text.match(/\[dsh-tool:([A-Za-z0-9_-]+)\]/)
  if (toolMarker) {
    const toolName = toolMarker[1]
    const response = await askClient('item/tool/call', {
      supportedResultFormat: 'structuredContent',
      threadId,
      turnId,
      callId: `call_${turnId}`,
      namespace: null,
      tool: toolName,
      arguments: { text: 'from-codex' },
    })
    const toolText = response?.contentItems?.[0]?.text ?? JSON.stringify(response)
    toolLine = `|tool=${toolText}|success=${response?.success}`
  }

  send({ method: 'item/started', params: { threadId, turnId, item: { id: `cmd_${turnId}`, type: 'commandExecution', command: `echo ${text}`, cwd: '/tmp', status: 'inProgress' } } })
  send({ method: 'item/completed', params: { threadId, turnId, item: { id: `cmd_${turnId}`, type: 'commandExecution', command: `echo ${text}`, cwd: '/tmp', status: 'completed', exitCode: 0, aggregatedOutput: `out ${text}` } } })

  let decisionLine = ''
  if (text.includes('[approve]')) {
    const result = await askClient('item/commandExecution/requestApproval', {
      kind: 'command',
      threadId,
      turnId,
      itemId: `cmd_${turnId}`,
      command: `rm -rf tmp-${text}`,
      cwd: '/tmp',
      reason: 'needs command approval',
    })
    decisionLine = `|decision=${result?.decision}`
  }

  const finalText = `final:${text}|thread:${threadId}|turn:${turnNumber}${resumed ? '|[resumed]' : ''}${model ? `|model=${model}` : ''}${effort ? `|effort=${effort}` : ''}${decisionLine}${toolLine}`

  send({ method: 'item/started', params: { threadId, turnId, item: { id: `comm_${turnId}`, type: 'agentMessage', text: '', phase: 'commentary' } } })
  send({ method: 'item/completed', params: { threadId, turnId, item: { id: `comm_${turnId}`, type: 'agentMessage', text: 'commentary: thinking', phase: 'commentary' } } })
  send({ method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: `ans_${turnId}`, delta: finalText.slice(0, 10) } })
  send({ method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: `ans_${turnId}`, delta: finalText.slice(10) } })
  send({ method: 'item/completed', params: { threadId, turnId, item: { id: `ans_${turnId}`, type: 'agentMessage', text: finalText, phase: 'final_answer' } } })
  const breakdown = { totalTokens: 123, inputTokens: 100, cachedInputTokens: 20, cacheWriteInputTokens: 10, outputTokens: 23, reasoningOutputTokens: 5 }
  send({ method: 'thread/tokenUsage/updated', params: { threadId, turnId, tokenUsage: { last: breakdown, total: breakdown, modelContextWindow: 200000 } } })
  send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed', items: [] } } })
}

function handleLine(line) {
  let message
  try {
    message = JSON.parse(line)
  } catch {
    return
  }
  if (!message || typeof message !== 'object') return
  if (message.method === undefined && message.id !== undefined) {
    const resolve = pendingServerRequests.get(message.id)
    if (resolve) {
      pendingServerRequests.delete(message.id)
      resolve(message.result ?? message.error)
    }
    return
  }
  const { id, method, params = {} } = message
  if (method === 'initialized') return
  if (method === 'initialize') {
    send({
      id,
      result: {
        userAgent: 'fake-codex/0.0.0 (Test OS 1.0; arm64) fake',
        codexHome: '/tmp/fake-codex-home',
        platformFamily: 'unix',
        platformOs: 'macos',
      },
    })
    return
  }
  if (method === 'model/list') {
    send({
      id,
      result: {
        data: [
          {
            id: 'fake-model',
            model: 'fake-model',
            displayName: 'Fake Model',
            description: 'Fake model for tests',
            hidden: false,
            defaultReasoningEffort: 'medium',
            supportedReasoningEfforts: [
              { reasoningEffort: 'low', description: 'Fast responses with lighter reasoning' },
              { reasoningEffort: 'medium', description: 'Balanced reasoning' },
              { reasoningEffort: 'high', description: 'Greater reasoning depth' },
            ],
            inputModalities: ['text', 'image'],
          },
          {
            id: 'fake-mini',
            model: 'fake-mini',
            displayName: 'Fake Mini',
            description: 'Small fake model',
            hidden: false,
            defaultReasoningEffort: 'low',
            supportedReasoningEfforts: [
              { reasoningEffort: 'low', description: 'Fast responses' },
              { reasoningEffort: 'high', description: 'Deeper reasoning' },
            ],
            inputModalities: ['text'],
          },
        ],
        nextCursor: null,
      },
    })
    return
  }
  if (method === 'thread/start') {
    const threadId = `thr_${state.nextThread++}`
    state.threads[threadId] = {
      turns: 0,
      resumes: 0,
      cwd: params.cwd,
      developerInstructions: params.developerInstructions ?? '',
      dynamicToolNames: Array.isArray(params.dynamicTools) ? params.dynamicTools.map((tool) => tool?.name) : [],
    }
    state.requests.push({ method: 'thread/start', threadId, developerInstructions: params.developerInstructions ?? '', dynamicToolNames: state.threads[threadId].dynamicToolNames, dynamicTools: params.dynamicTools ?? [] })
    save()
    send({
      id,
      result: {
        thread: { id: threadId, ephemeral: false, cwd: params.cwd },
        model: params.model ?? 'fake-model',
        modelProvider: 'fake',
        cwd: params.cwd,
        approvalPolicy: params.approvalPolicy,
        sandbox: params.sandbox,
      },
    })
    return
  }
  if (method === 'thread/resume') {
    const thread = state.threads[params.threadId]
    if (!thread) {
      send({ id, error: { code: -32001, message: `thread not found: ${params.threadId}` } })
      return
    }
    thread.resumes = (thread.resumes ?? 0) + 1
    state.requests.push({ method: 'thread/resume', threadId: params.threadId, developerInstructions: params.developerInstructions ?? '' })
    save()
    send({
      id,
      result: {
        thread: { id: params.threadId, ephemeral: false, cwd: thread.cwd },
        model: params.model ?? 'fake-model',
        modelProvider: 'fake',
        cwd: thread.cwd,
        approvalPolicy: params.approvalPolicy,
        sandbox: params.sandbox,
      },
    })
    return
  }
  if (method === 'turn/start') {
    const thread = state.threads[params.threadId]
    if (!thread) {
      send({ id, error: { code: -32001, message: 'thread not found' } })
      return
    }
    thread.turns = (thread.turns ?? 0) + 1
    const resumed = (thread.resumes ?? 0) > 0
    const turnNumber = thread.turns
    save()
    const turnId = `turn_${state.nextTurn++}`
    const text = Array.isArray(params.input) ? params.input.map((part) => part?.text ?? '').join('') : ''
    send({ id, result: { turn: { id: turnId, status: 'inProgress', items: [] } } })
    void runTurn({
      threadId: params.threadId,
      turnId,
      text,
      resumed,
      turnNumber,
      model: typeof params.model === 'string' ? params.model : '',
      effort: typeof params.effort === 'string' ? params.effort : '',
    })
    return
  }
  if (method === 'turn/interrupt') {
    const entry = activeTurns.get(`${params.threadId}:${params.turnId}`)
    if (entry) entry.interrupted = true
    send({ id, result: {} })
    return
  }
  if (id !== undefined) {
    send({ id, error: { code: -32601, message: `unsupported method: ${method}` } })
  }
}

let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let index = buffer.indexOf('\n')
  while (index >= 0) {
    const line = buffer.slice(0, index)
    buffer = buffer.slice(index + 1)
    if (line.trim()) handleLine(line)
    index = buffer.indexOf('\n')
  }
})
process.stdin.on('end', () => process.exit(0))