// @linhey/dsh-codex-agent 宿主入口：向 DSH 注册一个 LlmAdapter
// （provider `codex`，模型 `codex`），每次模型调用驱动一个真实 Codex turn。
import { loadRuntime } from './runtime.js'
import { CodexAgentDriver } from './lib/driver.js'
import { createCodexLlmAdapter } from './lib/llm-adapter.js'

export const name = 'codex-agent'
export const inject = ['llm']

export async function apply(ctx, config = {}) {
  const { LlmAdapter, LlmError } = await loadRuntime()
  const provider = String(config?.provider || 'codex').trim() || 'codex'
  const driver = new CodexAgentDriver({
    config: {
      ...config,
      defaultModel: config?.codexModel ?? config?.defaultModel ?? '',
    },
    ctx,
    logger: ctx.logger,
    stateDir: config?.stateDir || undefined,
    profileDir: ctx.get?.('profileContext')?.dir ?? process.env.DSH_PROFILE_DIR,
  })
  const adapter = createCodexLlmAdapter({
    LlmAdapter,
    LlmError,
    driver,
    ctx,
    config,
    provider,
    logger: ctx.logger,
  })
  ctx.effect(() => {
    let unregister
    try {
      unregister = ctx.llm.registerAdapter([provider], adapter)
    } catch (error) {
      void driver.dispose()
      throw error
    }
    return async () => {
      try { unregister?.() } catch {}
      await driver.dispose()
    }
  }, 'codex-agent')
}