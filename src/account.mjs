import { UpstreamError, fetchUserId, getAccountConfig, getAgentList, switchModel } from "./api.mjs"

const CACHE_TTL_MS = 5 * 60_000
const HIGHEST_CACHE_ENTRIES = 200

const userIdCache = new Map()
const configCache = new Map()
const lastModelType = new Map()

const cacheKeyOf = (authorization) => String(authorization || "")

function storeCacheRecord(cacheMap, cacheKey, cacheValue) {
  if (!cacheMap.has(cacheKey) && cacheMap.size >= HIGHEST_CACHE_ENTRIES) {
    const oldestKey = cacheMap.keys().next().value
    if (oldestKey !== undefined) cacheMap.delete(oldestKey)
  }
  cacheMap.set(cacheKey, { cachedAt: Date.now(), value: cacheValue })
}

function recallCacheRecord(cacheMap, cacheKey) {
  const cacheRecord = cacheMap.get(cacheKey)
  if (!cacheRecord) return undefined
  if (Date.now() - cacheRecord.cachedAt >= CACHE_TTL_MS) {
    cacheMap.delete(cacheKey)
    return undefined
  }
  return cacheRecord.value
}

export async function ensureUserId({ authorization, fetchImpl = fetch, signal } = {}) {
  const cacheKey = cacheKeyOf(authorization)
  const cachedUserId = recallCacheRecord(userIdCache, cacheKey)
  if (cachedUserId !== undefined) return cachedUserId
  const userId = await fetchUserId({ authorization, fetchImpl, signal })
  storeCacheRecord(userIdCache, cacheKey, userId)
  return userId
}

export async function ensureModel({ authorization, modelType, fetchImpl = fetch, signal } = {}) {
  if (!modelType) return
  const cacheKey = cacheKeyOf(authorization)
  if (recallCacheRecord(lastModelType, cacheKey) === modelType) return
  const userId = await ensureUserId({ authorization, fetchImpl, signal })
  await switchModel({ authorization, userId, modelType, fetchImpl, signal })
  storeCacheRecord(lastModelType, cacheKey, modelType)
  configCache.delete(cacheKey)
}

export async function accountModels({ authorization, fetchImpl = fetch, signal } = {}) {
  const cacheKey = cacheKeyOf(authorization)
  const cachedModels = recallCacheRecord(configCache, cacheKey)
  if (cachedModels) return cachedModels

  const userId = await ensureUserId({ authorization, fetchImpl, signal })
  const [agentCatalog, accountConfig] = await Promise.all([
    getAgentList({ authorization, userId, fetchImpl, signal }).catch(() => null),
    getAccountConfig({ authorization, userId, fetchImpl, signal }),
  ])
  const rawModelList = Array.isArray(agentCatalog?.modelList)
    ? agentCatalog.modelList
    : (Array.isArray(accountConfig?.modelList) ? accountConfig.modelList : [])
  const chatModels = rawModelList
    .map((modelItem) => ({
      code: String(modelItem.modelCode || modelItem.modelType || modelItem.code || "").trim(),
      name: String(modelItem.description || modelItem.name || "").trim(),
      kind: "chat",
      thinking: modelItem.enableSetThinking !== false,
      search: modelItem.enableNetworkSearch !== false,
      current: modelItem.defaultMode === 1,
      rate: modelItem.tokenRatio,
      context: modelItem.maxInputLength,
    }))
    .filter((modelItem) => modelItem.code)
  const imageModels = (Array.isArray(accountConfig?.imageModelInfoList) ? accountConfig.imageModelInfoList : [])
    .map((modelItem) => ({
      code: String(modelItem.modelCode || "").trim(),
      name: String(modelItem.modelName || modelItem.modelCode || "").trim(),
      kind: "image",
    }))
    .filter((modelItem) => modelItem.code)
  const videoModels = (Array.isArray(accountConfig?.videoModelInfoList) ? accountConfig.videoModelInfoList : [])
    .map((modelItem) => ({
      code: String(modelItem.modelCode || "").trim(),
      name: String(modelItem.modelName || modelItem.modelCode || "").trim(),
      kind: "video",
    }))
    .filter((modelItem) => modelItem.code)
  if (!videoModels.some((modelItem) => modelItem.code === "happyhorse-1.1-r2v")) {
    videoModels.push({ code: "happyhorse-1.1-r2v", name: "HappyHorse1.1 (r2v)", kind: "video" })
  }
  const models = [...chatModels, ...imageModels, ...videoModels]

  if (!chatModels.length) throw new UpstreamError("账号没有可用模型", { status: 502 })

  const currentModel = chatModels.find((modelItem) => modelItem.current)
  if (currentModel) storeCacheRecord(lastModelType, cacheKey, currentModel.code)

  storeCacheRecord(configCache, cacheKey, models)
  return models
}

export async function resolveModelType({ authorization, modelId, fetchImpl = fetch, signal } = {}) {
  if (!modelId) return ""
  const models = await accountModels({ authorization, fetchImpl, signal })
  const matchingModel = models.find((modelItem) => modelItem.kind === "chat" && (modelItem.code === modelId || modelItem.name === modelId))
  return matchingModel ? matchingModel.code : ""
}

const accountQueues = new Map()

export function modelSwitchNeeded({ authorization, modelType }) {
  if (!modelType) return false
  return recallCacheRecord(lastModelType, cacheKeyOf(authorization)) !== modelType
}

export function runAccountExclusive(authorization, task) {
  const queueKey = cacheKeyOf(authorization)
  const previousTask = accountQueues.get(queueKey) || Promise.resolve()
  const nextTask = previousTask.then(task, task)
  const settledTask = nextTask.then(
    () => {},
    () => {},
  )
  accountQueues.set(queueKey, settledTask)
  settledTask.then(() => {
    if (accountQueues.get(queueKey) === settledTask) accountQueues.delete(queueKey)
  })
  return nextTask
}
