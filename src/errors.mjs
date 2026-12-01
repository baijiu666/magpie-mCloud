import { AUTH_CODE, MODEL_UNAVAILABLE_CODE, OVER_LIMIT_CODE, PERMISSION_CODE } from "./protocol.mjs"

export const CODES = Object.freeze({
  signInRequired: "sign_in_required",
  sessionExpired: "session_expired",
  permissionDenied: "permission_denied",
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

const UPSTREAM = Object.freeze({
  auth: AUTH_CODE,
  model: MODEL_UNAVAILABLE_CODE,
  overLimit: OVER_LIMIT_CODE,
  permission: PERMISSION_CODE,
})

const AUTH_TEXT = /鉴权失败|认证失败|未授权|unauthor|token.{0,6}(无效|失效|过期)|令牌.{0,6}(无效|失效|过期)|重新登录/i
const OVER_LIMIT_TEXT = /超.{0,4}最大字符限制|超过.{0,4}字符限制|文本输入内容已超|exceed.{0,24}(max|maximum).{0,24}(char|length|token)/i
const MODEL_TEXT = /模型.{0,12}(不存在|不可用|未开通)|model.{0,12}(not found|unavailable)|白名单/i
const IMAGE_TEXT = /图片格式不支持|图片.{0,6}(不支持|无法处理)|unsupported image/i
const CARD_TEXT = /功能推荐卡片|推荐以下功能|为您推荐|为你推荐/

function errorBody({ message, code, type, status }) {
  return { error: { message: String(message || ""), type, code, status } }
}

const errorTypeFor = (status) =>
  status === 401
    ? "authentication_error"
    : status === 403
      ? "permission_error"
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
  return new Response(JSON.stringify(errorBody({ message, code, type: type || errorTypeFor(status), status })), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  })
}

const upstreamFallback = (status) => `上游返回${status ? ` ${status}` : "错误"}`

export function errorResponse(err) {
  const httpStatus = Number(err?.status) || 0
  const message = String(err?.message ?? (typeof err === "string" ? err : "") ?? "")
  const errorCode = String(err?.code ?? "")

  if (errorCode === UPSTREAM.auth || httpStatus === 401 || AUTH_TEXT.test(message)) {
    return jsonError(401, message || upstreamFallback(401), CODES.sessionExpired, "authentication_error")
  }
  if (errorCode === UPSTREAM.permission || httpStatus === 403) {
    return jsonError(403, message || upstreamFallback(403), CODES.permissionDenied, "permission_error")
  }
  if (errorCode === UPSTREAM.overLimit || OVER_LIMIT_TEXT.test(message)) {
    return jsonError(400, message || upstreamFallback(400), CODES.contextLengthExceeded)
  }
  if (errorCode === UPSTREAM.model || MODEL_TEXT.test(message)) {
    return jsonError(404, message || upstreamFallback(404), CODES.modelNotFound, "model_not_found")
  }
  if (CARD_TEXT.test(message)) {
    return jsonError(502, message || "上游返回功能推荐卡片", CODES.upstreamError)
  }
  if (IMAGE_TEXT.test(message)) {
    return jsonError(400, message || upstreamFallback(400), CODES.invalidRequest)
  }
  if (httpStatus === 402) return jsonError(402, message || upstreamFallback(402), CODES.insufficientQuota, "insufficient_quota")
  if (httpStatus === 413) return jsonError(413, message || upstreamFallback(413), CODES.invalidRequest)
  if (httpStatus === 429) return jsonError(429, message || upstreamFallback(429), CODES.rateLimited, "rate_limited")
  if (httpStatus === 501) return jsonError(501, message || upstreamFallback(501), CODES.notImplemented, "not_implemented")
  if (httpStatus === 503) return jsonError(503, message || upstreamFallback(503), CODES.upstreamUnavailable)
  if (httpStatus === 504) return jsonError(504, message || upstreamFallback(504), CODES.upstreamTimeout)
  if (httpStatus === 400) return jsonError(400, message || upstreamFallback(400), CODES.invalidRequest)
  if (httpStatus >= 500 || httpStatus === 0) return jsonError(httpStatus || 502, message || upstreamFallback(httpStatus || 502), CODES.upstreamError)
  return jsonError(httpStatus >= 400 ? httpStatus : 502, message || upstreamFallback(httpStatus), CODES.upstreamError)
}

export const signInRequired = (message) => jsonError(401, message, CODES.signInRequired, "authentication_error")
export const notImplemented = (what) =>
  jsonError(501, `暂不支持 ${what}：本插件只提供 /chat/completions、/images/generations 与 /models`, CODES.notImplemented, "not_implemented")
