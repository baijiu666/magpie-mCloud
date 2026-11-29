// tests/errors.test.mjs —— 状态码 + code + message 三件套

import assert from "node:assert/strict"
import test from "node:test"

import { CODES, errorResponse, jsonError, notImplemented } from "../src/errors.mjs"

async function bodyOf(res) {
  return res.json()
}

test("鉴权：406 + 01000002 必须是 401（当成上游故障就会一直重试）", async () => {
  const res = errorResponse({ status: 406, code: "01000002", message: "鉴权失败" })
  assert.equal(res.status, 401)
  assert.equal((await bodyOf(res)).error.code, CODES.sessionExpired)
})

test("鉴权：只有文案也要认", async () => {
  assert.equal(errorResponse({ status: 406, message: "鉴权失败" }).status, 401)
  assert.equal(errorResponse({ status: 500, message: "token 已过期，请重新登录" }).status, 401)
})

test("超长：10030301 / 文案 → 400 context_length_exceeded", async () => {
  const res = errorResponse({ status: 200, code: "10030301", message: "文本输入内容已超最大字符限制" })
  assert.equal(res.status, 400)
  const b = await bodyOf(res)
  assert.equal(b.error.code, CODES.contextLengthExceeded)
  assert.match(b.error.message, /上限/)
})

test("模型不可用 → 404（换模型才有救）", async () => {
  const res = errorResponse({ status: 200, code: "01000001", message: "参数错误" })
  assert.equal(res.status, 404)
  assert.equal((await bodyOf(res)).error.code, CODES.modelNotFound)
})

test("400 里出现 token 字样不等于要重新登录", async () => {
  const res = errorResponse({ status: 400, message: "invalid token count" })
  assert.equal(res.status, 400)
  assert.equal((await bodyOf(res)).error.code, CODES.invalidRequest)
})

test("限流 / 不可用 / 超时 各有各的码", async () => {
  assert.equal((await bodyOf(errorResponse({ status: 429, message: "x" }))).error.code, CODES.rateLimited)
  assert.equal((await bodyOf(errorResponse({ status: 503, message: "x" }))).error.code, CODES.upstreamUnavailable)
  assert.equal((await bodyOf(errorResponse({ status: 504, message: "x" }))).error.code, CODES.upstreamTimeout)
})

test("没有 status 的错误按 502 处理，不算我们的 bug", async () => {
  const res = errorResponse(new Error("socket hang up"))
  assert.equal(res.status, 502)
  assert.equal((await bodyOf(res)).error.code, CODES.upstreamError)
})

test("功能推荐卡片 → 502 + 原话", async () => {
  const res = errorResponse({ message: "上游返回了功能推荐卡片" })
  assert.equal(res.status, 502)
  assert.match((await bodyOf(res)).error.message, /推荐卡片/)
})

test("jsonError / notImplemented 形状正确", async () => {
  const r = jsonError(401, "没有令牌", CODES.signInRequired)
  assert.equal(r.status, 401)
  assert.equal((await bodyOf(r)).error.type, "authentication_error")
  const n = notImplemented("/embeddings")
  assert.equal(n.status, 501)
  assert.match((await bodyOf(n)).error.message, /只提供/)
})
