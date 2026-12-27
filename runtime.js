// 宿主运行时包加载：app.asar 随包的 @deepseek-ai 包不可被插件 ESM 解析，统一从 Desktop 可执行文件旁的
// dsh/node_modules 定位后用动态 import 加载（不用 require：web/CLI 启动时这些 ESM 包可能正在被并发 import，
// require() 会撞上 ERR_REQUIRE_ESM_RACE_CONDITION）。
import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

function runtimePackageJson() {
  const base = dirname(process.execPath)
  const candidates = [
    join(base, '../Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-tools/package.json'),
    join(base, '../Resources/app.asar.unpacked/dsh/node_modules/@deepseek-ai/dsh-tools/package.json'),
  ]
  if (process.env.DSH_INSTALL_DIR) {
    candidates.push(
      join(process.env.DSH_INSTALL_DIR, 'node_modules/@deepseek-ai/dsh-tools/package.json'),
      join(process.env.DSH_INSTALL_DIR, 'dsh/node_modules/@deepseek-ai/dsh-tools/package.json'),
    )
  }
  if (process.env.DSH_PROFILE_DIR) {
    candidates.push(join(process.env.DSH_PROFILE_DIR, 'node_modules/@deepseek-ai/dsh-tools/package.json'))
  }
  for (const file of candidates) {
    if (existsSync(file)) return file
  }
  throw new Error('DeepSeek Harness runtime packages were not found next to the app executable')
}

let loading = null

/** 异步加载宿主运行时包；同一进程内只解析一次，失败后可重试。 */
export function loadRuntime() {
  if (!loading) {
    loading = (async () => {
      const require = createRequire(runtimePackageJson())
      const load = async (name) => {
        const resolved = require.resolve(name)
        return import(pathToFileURL(resolved).href)
      }
      const llm = await load('@deepseek-ai/dsh-llm')
      const LlmAdapter = llm.LlmAdapter ?? llm.default?.LlmAdapter
      const LlmError = llm.LlmError ?? llm.default?.LlmError
      if (typeof LlmAdapter !== 'function') throw new Error('@deepseek-ai/dsh-llm 未导出 LlmAdapter')
      if (typeof LlmError !== 'function') throw new Error('@deepseek-ai/dsh-llm 未导出 LlmError')
      return { LlmAdapter, LlmError }
    })().catch((error) => { loading = null; throw error })
  }
  return loading
}