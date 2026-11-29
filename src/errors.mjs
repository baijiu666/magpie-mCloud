// src/errors.mjs —— 错误要带三件套：HTTP 状态、code、人话 message
//
// magpie（以及任何 OpenAI 兼容客户端）靠 status + code 决定「下一步做什么」：
//   401 → 这个号要重新登录，别重试；  404 → 换个模型；  429/503 → 退避或换号；
//   400 → 这次请求本身有问题，重试没用。
// 所以这里的映射宁可啰嗦，也不要把语义糊掉。

export const CODES = Object.freeze({
  signInRequired: "sign_in_required",
  sessionExpired: "session_expired",
  invalidRequest: "invalid_request",
  contextLengthExceeded: "context_length_exceeded",
  modelNotFound: "model_not_found",
  rateLimited: "rate_limited",
  insufficientQuota: "insufficient_quota",
  upstreamError: "upstream_error",
  upstreamUnavailable: "upstream_unavailable",
  upstreamTimeout: "upstream_timeout",
  notImplemented: "not_implemented",
  internalError: "internal_error",
})

/** 上游自己的码 */
export const UPSTREAM = Object.freeze({
  auth: "01000002", // 鉴权失败（带 x-yun-api-version 时上游用 HTTP 406 回它）
  model: "01000001", // 模型不在白名单（和「编了个假模型名」同码）
  overLimit: "10030301", // 输入超长（HTTP 200 + SSE 帧）
})

const AUTH_TEXT = /鉴权失败|认证失败|未授权|unauthor|token.{0,6}(无效|失效|过期)|令牌.{0,6}(无效|失效|过期)|重新登录/i
const OVER_LIMIT_TEXT = /超.{0,4}最大字符限制|超过.{0,4}字符限制|文本输入内容已超|exceed.{0,24}(max|maximum).{0,24}(char|length|token)/i
const MODEL_TEXT = /模型.{0,12}(不存在|不可用|未开通)|model.{0,12}(not found|unavailable)|白名单/i
const CARD_TEXT = /功能推荐卡片|推荐以下功能|为您推荐|为你推荐/

function body({ message, code, type, status }) {
  return { error: { message: String(message || ""), type, code, status } }
}

const typeOf = (status) =>
  status === 401
    ? "authentication_error"
    : status === 404
      ? "model_not_found"
      : status === 429
        ? "rate_limited"
        : status === 501
          ? "not_implemented"
          : status >= 500
            ? "upstream_error"
            : "invalid_request_error"

export function jsonError(status, message, code, type) {
  return new Response(JSON.stringify(body({ message, code, type: type || typeOf(status), status })), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  })
}

/**
 * 把一个错误（我们抛的 UpstreamError / 上游帧里报的错）翻译成规范响应。
 * @param {{status?:number, code?:string, message?:string}} err
 */
export function errorResponse(err) {
  const status0 = Number(err?.status) || 0
  const message = String(err?.message ?? err ?? "")
  const code0 = String(err?.code ?? "")

  // 1) 鉴权：406 + 01000002 是这条最容易误判的路径（当成上游故障就会一直重试）
  if (code0 === UPSTREAM.auth || status0 === 401 || status0 === 403 || AUTH_TEXT.test(message)) {
    return jsonError(
      401,
      message || "云盘不认这个令牌（鉴权失败）：重新登录云盘，粘一条新的 Basic 令牌",
      CODES.sessionExpired,
      "authentication_error",
    )
  }
  // 2) 超长：上游是 200 + 帧，我们在这里统一成 400
  if (code0 === UPSTREAM.overLimit || OVER_LIMIT_TEXT.test(message)) {
    return jsonError(
      400,
      `${message || "输入太长了"}（单轮上限是账号级动态值，插件已自动缩预算重试过；缩短历史或换一段更短的内容）`,
      CODES.contextLengthExceeded,
    )
  }
  // 3) 模型：换模型才有救，别让宿主以为是 prompt 的问题
  if (code0 === UPSTREAM.model || MODEL_TEXT.test(message)) {
    return jsonError(404, message || "这个模型当前账号用不了：换一个模型再试", CODES.modelNotFound, "model_not_found")
  }
  // 4) 功能推荐卡片：上游把问题路由成了「技能推荐」，没真正回答
  if (CARD_TEXT.test(message)) {
    return jsonError(502, message, CODES.upstreamError)
  }
  if (status0 === 402) return jsonError(402, message, CODES.insufficientQuota, "insufficient_quota")
  if (status0 === 413) return jsonError(413, message || "请求体过大", CODES.invalidRequest)
  if (status0 === 429) return jsonError(429, message || "上游限流：稍后再试或换一个账号", CODES.rateLimited, "rate_limited")
  if (status0 === 501) return jsonError(501, message, CODES.notImplemented, "not_implemented")
  if (status0 === 503) return jsonError(503, message, CODES.upstreamUnavailable)
  if (status0 === 504) return jsonError(504, message, CODES.upstreamTimeout)
  if (status0 === 400) return jsonError(400, message, CODES.invalidRequest)
  if (status0 >= 500 || status0 === 0) return jsonError(status0 || 502, message || "上游出错了", CODES.upstreamError)
  return jsonError(status0 >= 400 ? status0 : 502, message, CODES.upstreamError)
}

export const signInRequired = (message) => jsonError(401, message, CODES.signInRequired, "authentication_error")
export const notImplemented = (what) =>
  jsonError(501, `暂不支持 ${what}：本插件只提供 /chat/completions 与 /models`, CODES.notImplemented, "not_implemented")
