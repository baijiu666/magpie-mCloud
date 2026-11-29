import { UpstreamError, fetchUserId, getAccountConfig, switchModel } from "./api.mjs"

const CACHE_TTL_MS = 5 * 60_000

const userIdCache = new Map()
const configCache = new Map()
const lastModelType = new Map()

const cacheKeyOf = (authorization) => String(authorization || "")

export async function ensureUserId({ authorization, fetchImpl = fetch, signal } = {}) {
  const cacheKey = cacheKeyOf(authorization)
  const cachedUserId = userIdCache.get(cacheKey)
  if (cachedUserId) return cachedUserId
  const userId = await fetchUserId({ authorization, fetchImpl, signal })
  userIdCache.set(cacheKey, userId)
  return userId
}

export async function ensureModel({ authorization, modelType, fetchImpl = fetch, signal } = {}) {
  if (!modelType) return
  const cacheKey = cacheKeyOf(authorization)
  if (lastModelType.get(cacheKey) === modelType) return
  const userId = await ensureUserId({ authorization, fetchImpl, signal })
  try {
    await switchModel({ authorization, userId, modelType, fetchImpl, signal })
    lastModelType.set(cacheKey, modelType)
    configCache.delete(cacheKey)
  } catch (modelSwitchError) {
    if (modelSwitchError instanceof UpstreamError) throw modelSwitchError
    throw modelSwitchError
  }
}

export async function accountModels({ authorization, fetchImpl = fetch, signal } = {}) {
  const cacheKey = cacheKeyOf(authorization)
  const cachedConfig = configCache.get(cacheKey)
  if (cachedConfig && Date.now() - cachedConfig.cachedAt < CACHE_TTL_MS) return cachedConfig.models

  const userId = await ensureUserId({ authorization, fetchImpl, signal })
  const accountConfig = await getAccountConfig({ authorization, userId, fetchImpl, signal })
  const rawModelList = Array.isArray(accountConfig?.modelList) ? accountConfig.modelList : []
  const models = rawModelList
    .map((modelItem) => ({
      code: String(modelItem.modelType || modelItem.code || "").trim(),
      name: String(modelItem.description || modelItem.name || "").trim(),
      thinking: modelItem.enableSetThinking !== false,
      search: modelItem.enableNetworkSearch !== false,
      current: modelItem.defaultMode === 1,
    }))
    .filter((modelItem) => modelItem.code)

  if (!models.length) throw new UpstreamError("账号没有可用模型（权益可能没开通）", { status: 502 })

  const currentModel = models.find((modelItem) => modelItem.current)
  if (currentModel) lastModelType.set(cacheKey, currentModel.code)

  configCache.set(cacheKey, { cachedAt: Date.now(), models })
  return models
}

export async function resolveModelType({ authorization, modelId, fetchImpl = fetch, signal } = {}) {
  if (!modelId) return ""
  const models = await accountModels({ authorization, fetchImpl, signal })
  const matchingModel = models.find((modelItem) => modelItem.code === modelId) || models.find((modelItem) => modelItem.name === modelId)
  return matchingModel ? matchingModel.code : ""
}

export function resetAccountCaches() {
  userIdCache.clear()
  configCache.clear()
  lastModelType.clear()
}

const accountQueues = new Map()

export function modelSwitchNeeded({ authorization, modelType }) {
  if (!modelType) return false
  return lastModelType.get(cacheKeyOf(authorization)) !== modelType
}

export function runAccountExclusive(authorization, task) {
  const queueKey = cacheKeyOf(authorization)
  const previousTask = accountQueues.get(queueKey) || Promise.resolve()
  const nextTask = previousTask.then(task, task)
  accountQueues.set(
    queueKey,
    nextTask.then(
      () => {},
      () => {},
    ),
  )
  return nextTask
}
