export const CLIENT_INFO = "||9|7.18.1|shell|shellVs|visitorId||android 13||||||"

export const AI_BASE = (process.env.MCLOUD_AI_BASE || "https://ai.yun.139.com").replace(/\/+$/, "")

export function userBase() {
  return (process.env.MCLOUD_USER_BASE || "https://user-njs.yun.139.com").replace(/\/+$/, "")
}

export function sourceChannel() {
  return String(process.env.MCLOUD_SOURCE_CHANNEL || "101")
}

export function h5Version() {
  return String(process.env.MCLOUD_H5_VERSION || "2.4.2")
}

export function requestHeaders({ authorization, version = "v1", accept = "application/json", tid } = {}) {
  return {
    "content-type": "application/json",
    Authorization: authorization,
    "x-yun-api-version": version,
    "x-yun-app-channel": sourceChannel(),
    "x-yun-client-info": CLIENT_INFO,
    "x-yun-tid": tid || crypto.randomUUID(),
    accept,
  }
}

export class UpstreamError extends Error {
  constructor(message, { status = 502, code = "", body = "" } = {}) {
    super(message)
    this.name = "UpstreamError"
    this.status = status
    this.code = code
    this.body = body
  }
}

export async function postJson(url, { authorization, body, version = "v2", fetchImpl = fetch, signal } = {}) {
  const httpResponse = await fetchImpl(url, {
    method: "POST",
    headers: requestHeaders({ authorization, version }),
    body: JSON.stringify(body ?? {}),
    signal,
  })
  const responseText = await httpResponse.text()
  let parsedJson = null
  try {
    parsedJson = JSON.parse(responseText)
  } catch {
  }
  if (!httpResponse.ok || !parsedJson || parsedJson.success === false) {
    throw new UpstreamError(parsedJson?.message || parsedJson?.msg || responseText.slice(0, 200) || `HTTP ${httpResponse.status}`, {
      status: httpResponse.status,
      code: String(parsedJson?.code || ""),
      body: responseText.slice(0, 2000),
    })
  }
  return parsedJson
}

export async function fetchUserId({ authorization, fetchImpl = fetch, signal } = {}) {
  const userPayload = await postJson(`${userBase()}/user/getUser`, {
    authorization,
    body: {},
    version: "v1",
    fetchImpl,
    signal,
  }).catch((requestError) => {
    if (requestError?.status === 404 || requestError?.status === 405) {
      return postJson(`${userBase()}/user/getUser`, { authorization, body: {}, version: "v2", fetchImpl, signal })
    }
    throw requestError
  })
  const userId = String(userPayload?.data?.userDomainId || userPayload?.data?.userId || "")
  if (!userId) throw new UpstreamError("换 userId 失败：响应里没有 userDomainId", { body: JSON.stringify(userPayload).slice(0, 500) })
  return userId
}

export async function postChat({
  authorization,
  userId,
  dialogue,
  prompt = "",
  thinking = false,
  webSearch = false,
  forceLlm = false,
  sessionId = "",
  attachment,
  signal,
  fetchImpl = fetch,
  tid,
} = {}) {
  const requestBody = {
    userId,
    sessionId,
    applicationType: "chat",
    applicationId: "",
    sourceChannel: sourceChannel(),
    dialogueInput: {
      dialogue,
      prompt,
      inputTime: localIso(),
      enableForceLlm: !!forceLlm,
      enableForceNetworkSearch: !!webSearch,
      enableModelThinking: !!thinking,
      enableAllNetworkSearch: false,
      enableKnowledgeAndNetworkSearch: false,
      enableRegenerate: false,
      versionInfo: { h5Version: h5Version() },
      extInfo: "{}",
      sortInfo: {},
      toolSetting: { imageToolSetting: { enableLlmDescribe: true } },
      ...(attachment ? { attachment } : {}),
    },
  }
  const httpResponse = await fetchImpl(`${AI_BASE}/api/outer/assistant/chat/v2/add`, {
    method: "POST",
    headers: requestHeaders({ authorization, version: "v1", accept: "text/event-stream", tid }),
    body: JSON.stringify(requestBody),
    signal,
  })
  return { res: httpResponse, body: requestBody }
}

export async function getAccountConfig({ authorization, userId, fetchImpl = fetch, signal } = {}) {
  const agentConfigResponse = await postJson(`${AI_BASE}/api/adapter/assistant/agent/config/get`, {
    authorization,
    body: { userId, sourceChannel: sourceChannel(), agentId: "lingxi" },
    version: "v1",
    fetchImpl,
    signal,
  }).catch(() => null)
  if (agentConfigResponse?.data) return agentConfigResponse.data
  const configResponse = await postJson(`${AI_BASE}/api/outer/assistant/chat/config/get`, {
    authorization,
    body: { userId, sourceChannel: sourceChannel(), versionInfo: { h5Version: h5Version() } },
    version: "v2",
    fetchImpl,
    signal,
  })
  return configResponse.data || {}
}

export async function switchModel({ authorization, userId, modelType, thinking, networkSearch, fetchImpl = fetch, signal } = {}) {
  const agentRequestBody = { userId, sourceChannel: sourceChannel(), agentId: "lingxi", agentModelCode: modelType }
  if (thinking !== undefined) agentRequestBody.modelThinkingStatus = !!thinking
  if (networkSearch !== undefined) agentRequestBody.networkSearchStatus = !!networkSearch
  try {
    return await postJson(`${AI_BASE}/api/adapter/assistant/agent/config/set`, {
      authorization,
      body: agentRequestBody,
      version: "v1",
      fetchImpl,
      signal,
    })
  } catch {}
  const requestBody = { userId, sourceChannel: sourceChannel(), modelType }
  if (thinking !== undefined) requestBody.modelThinkingStatus = !!thinking
  if (networkSearch !== undefined) requestBody.networkSearchStatus = !!networkSearch
  return postJson(`${AI_BASE}/api/outer/assistant/chat/config`, {
    authorization,
    body: requestBody,
    version: "v2",
    fetchImpl,
    signal,
  })
}

export function localIso(date = new Date()) {
  const padNumber = (value, width = 2) => String(Math.abs(value)).padStart(width, "0")
  const offsetMinutes = -date.getTimezoneOffset()
  const offsetSign = offsetMinutes >= 0 ? "+" : "-"
  return (
    `${date.getFullYear()}-${padNumber(date.getMonth() + 1)}-${padNumber(date.getDate())}T` +
    `${padNumber(date.getHours())}:${padNumber(date.getMinutes())}:${padNumber(date.getSeconds())}.` +
    `${padNumber(date.getMilliseconds(), 3)}${offsetSign}${padNumber(Math.trunc(offsetMinutes / 60))}:${padNumber(offsetMinutes % 60)}`
  )
}

