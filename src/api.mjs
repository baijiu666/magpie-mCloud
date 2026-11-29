// src/api.mjs —— 和上游说话（纯 HTTP + SSE，没有任何框架）
//
// 端点与请求头全部来自对云盘 13.4.1 内嵌 AI 前端的取证，以及实际报文：
//   · 对话：POST {aiBase}/api/outer/assistant/chat/v2/add   （SSE）
//   · 配置：POST {aiBase}/api/outer/assistant/chat/config/get （JSON；v2 头）
//   · 切模型/开关：POST {aiBase}/api/outer/assistant/chat/config
//   · userId：POST {userBase}/user/getUser
//   · 额度：见 src/usage.mjs
//
// 版本头是**分接口**的：对话/上传用 v1，config 系列用 v2（用错拿不到正确结果）。

import { AUTH_CODE, MODEL_UNAVAILABLE_CODE, OVER_LIMIT_CODE } from "./protocol.mjs"

/** 与 App 一致的客户端指纹；上游用它做渠道兼容，缺失会导致部分接口行为异常 */
export const CLIENT_INFO = "||9|7.18.1|shell|shellVs|visitorId||android 13||||||"

/** 对话网关 */
export function aiBase() {
  return (process.env.MCLOUD_AI_BASE || "https://ai.yun.139.com").replace(/\/+$/, "")
}

/** userId 网关（与对话网关不是同一台） */
export function userBase() {
  return (process.env.MCLOUD_USER_BASE || "https://user-njs.yun.139.com").replace(/\/+$/, "")
}

/** 渠道号：代理实测 101 是完整视图；App 13.4.1 在云盘里上报 10104 */
export function sourceChannel() {
  return String(process.env.MCLOUD_SOURCE_CHANNEL || "101")
}

/** App 内嵌 h5 版本：13.4.1 对应 3.5.0；实测 2.4.2 也能拿到同样的模型列表 */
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

/** 上游错误：带 status + code + message 三件套，交给 src/errors.mjs 统一翻译 */
export class UpstreamError extends Error {
  constructor(message, { status = 502, code = "", body = "" } = {}) {
    super(message)
    this.name = "UpstreamError"
    this.status = status
    this.code = code
    this.body = body
  }
}

/** POST JSON → 解析后的对象（非 2xx 或 success:false 一律抛 UpstreamError） */
export async function postJson(url, { authorization, body, version = "v2", fetchImpl = fetch, signal } = {}) {
  const res = await fetchImpl(url, {
    method: "POST",
    headers: requestHeaders({ authorization, version }),
    body: JSON.stringify(body ?? {}),
    signal,
  })
  const text = await res.text()
  let json = null
  try {
    json = JSON.parse(text)
  } catch {
    /* 保留原文 */
  }
  if (!res.ok || !json || json.success === false) {
    throw new UpstreamError(json?.message || json?.msg || text.slice(0, 200) || `HTTP ${res.status}`, {
      status: res.status,
      code: String(json?.code || ""),
      body: text.slice(0, 2000),
    })
  }
  return json
}

/** 换 userId（userDomainId）。同一令牌结果固定，调用方自己缓存。 */
export async function fetchUserId({ authorization, fetchImpl = fetch, signal } = {}) {
  const json = await postJson(`${userBase()}/user/getUser`, {
    authorization,
    body: {},
    version: "v1",
    fetchImpl,
    signal,
  }).catch((e) => {
    // 这个接口对版本头不敏感，失败时按 v2 再试一次（不同环境要求不一致）
    if (e?.status === 404 || e?.status === 405) {
      return postJson(`${userBase()}/user/getUser`, { authorization, body: {}, version: "v2", fetchImpl, signal })
    }
    throw e
  })
  const userId = String(json?.data?.userDomainId || json?.data?.userId || "")
  if (!userId) throw new UpstreamError("换 userId 失败：响应里没有 userDomainId", { body: JSON.stringify(json).slice(0, 500) })
  return userId
}

/**
 * 发一轮对话，拿回原始 Response（调用方负责读 SSE）。
 *
 * 注意 `dialogueInput` 里**没有模型字段** —— 模型是账号级设置，见 switchModel。
 */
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
  const body = {
    userId,
    sessionId,
    applicationType: "chat",
    applicationId: "",
    sourceChannel: sourceChannel(),
    dialogueInput: {
      dialogue,
      prompt,
      inputTime: localIso(),
      // 这几个是 App 每次都会写全的布尔位；传 false 是正常值，不是「省略更安全」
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
  const res = await fetchImpl(`${aiBase()}/api/outer/assistant/chat/v2/add`, {
    method: "POST",
    headers: requestHeaders({ authorization, version: "v1", accept: "text/event-stream", tid }),
    body: JSON.stringify(body),
    signal,
  })
  return { res, body }
}

/** 账号级配置（模型白名单 + 两个开关状态） */
export async function getAccountConfig({ authorization, userId, fetchImpl = fetch, signal } = {}) {
  const json = await postJson(`${aiBase()}/api/outer/assistant/chat/config/get`, {
    authorization,
    body: { userId, sourceChannel: sourceChannel(), versionInfo: { h5Version: h5Version() } },
    version: "v2",
    fetchImpl,
    signal,
  })
  return json.data || {}
}

/**
 * 切模型（账号级，切完全局生效）。
 * `modelThinkingStatus` 只在明确要给的时候带 —— App 切模型时也不带它。
 */
export async function switchModel({ authorization, userId, modelType, thinking, networkSearch, fetchImpl = fetch, signal } = {}) {
  const body = { userId, sourceChannel: sourceChannel(), modelType }
  if (thinking !== undefined) body.modelThinkingStatus = !!thinking
  if (networkSearch !== undefined) body.networkSearchStatus = !!networkSearch
  return postJson(`${aiBase()}/api/outer/assistant/chat/config`, {
    authorization,
    body,
    version: "v2",
    fetchImpl,
    signal,
  })
}

/** 本机时区的 ISO 时间（上游按这个字段排会话顺序，格式必须带毫秒与偏移） */
export function localIso(d = new Date()) {
  const pad = (x, w = 2) => String(Math.abs(x)).padStart(w, "0")
  const off = -d.getTimezoneOffset()
  const s = off >= 0 ? "+" : "-"
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.` +
    `${pad(d.getMilliseconds(), 3)}${s}${pad(Math.trunc(off / 60))}:${pad(off % 60)}`
  )
}

export { OVER_LIMIT_CODE, AUTH_CODE, MODEL_UNAVAILABLE_CODE }
