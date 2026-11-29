// src/account.mjs —— 账号状态：userId、模型白名单、当前生效模型
//
// 每样都带缓存，因为其中一个要每轮对话前用（「确保账号切到客户端要的模型」）。
// 缓存以「令牌指纹」为键：magpie 一个 provider 可以有多个账号，互不影响。
//
// 这里没有任何全局可变状态参与请求构造 —— 缓存只是省往返，取不到就走网络。

import { UpstreamError, fetchUserId, getAccountConfig, switchModel } from "./api.mjs"

const TTL_MS = 5 * 60_000

/**
 * @typedef {{ code:string, name:string, thinking:boolean, search:boolean, current:boolean }} ModelInfo
 * @typedef {{ at:number, models:ModelInfo[] }} CfgCache
 */

/** @type {Map<string, string>} token → userId */
const userIdCache = new Map()
/** @type {Map<string, CfgCache>} token → 配置 */
const cfgCache = new Map()
/** @type {Map<string, string>} token → 上次切到的 modelType */
const lastModel = new Map()

const keyOf = (authorization) => String(authorization || "")

/** 取 userId（懒取 + 缓存）。拿不到就抛，由上层翻译成 401。 */
export async function ensureUserId({ authorization, fetchImpl = fetch, signal } = {}) {
  const key = keyOf(authorization)
  const hit = userIdCache.get(key)
  if (hit) return hit
  const userId = await fetchUserId({ authorization, fetchImpl, signal })
  userIdCache.set(key, userId)
  return userId
}

/** 让上游把这个账号切到指定模型（上游是账号级，请求体里没有 model 字段） */
export async function ensureModel({ authorization, modelType, fetchImpl = fetch, signal } = {}) {
  if (!modelType) return
  const key = keyOf(authorization)
  if (lastModel.get(key) === modelType) return
  const userId = await ensureUserId({ authorization, fetchImpl, signal })
  try {
    await switchModel({ authorization, userId, modelType, fetchImpl, signal })
    lastModel.set(key, modelType)
    // 切了模型，能力位（思考/搜索）可能跟着变，配置缓存作废
    cfgCache.delete(key)
  } catch (e) {
    // 切换失败不阻断本轮：可能是这个模型不在白名单，让上游在对话里报更准确的话
    if (e instanceof UpstreamError) throw e
    throw e
  }
}

/** 账号的模型白名单（带缓存）。失败时抛 UpstreamError。 */
export async function accountModels({ authorization, fetchImpl = fetch, signal } = {}) {
  const key = keyOf(authorization)
  const hit = cfgCache.get(key)
  if (hit && Date.now() - hit.at < TTL_MS) return hit.models

  const userId = await ensureUserId({ authorization, fetchImpl, signal })
  const data = await getAccountConfig({ authorization, userId, fetchImpl, signal })
  const list = Array.isArray(data?.modelList) ? data.modelList : []
  const models = list
    .map((m) => ({
      code: String(m.modelType || m.code || "").trim(),
      name: String(m.description || m.name || "").trim(),
      // 缺字段按「支持」处理：少挂档位是功能缺失，多挂档位只是误导
      thinking: m.enableSetThinking !== false,
      search: m.enableNetworkSearch !== false,
      current: m.defaultMode === 1,
    }))
    .filter((m) => m.code)

  if (!models.length) throw new UpstreamError("账号没有可用模型（权益可能没开通）", { status: 502 })

  const current = models.find((m) => m.current)
  if (current) lastModel.set(key, current.code)

  cfgCache.set(key, { at: Date.now(), models })
  return models
}

/** 把 magpie 传来的模型 id 换成本账号的内部 modelType；认不出就给空串 */
export async function resolveModelType({ authorization, modelId, fetchImpl = fetch, signal } = {}) {
  if (!modelId) return ""
  const models = await accountModels({ authorization, fetchImpl, signal })
  const hit = models.find((m) => m.code === modelId) || models.find((m) => m.name === modelId)
  return hit ? hit.code : ""
}

/** 仅供测试/诊断：清掉所有缓存 */
export function _resetCaches() {
  userIdCache.clear()
  cfgCache.clear()
  lastModel.clear()
}
