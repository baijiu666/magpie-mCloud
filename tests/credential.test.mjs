import assert from "node:assert/strict"
import test from "node:test"

import { accountLabel, isExpired, maskPhone, normalizeCredential, parseBasic } from "../src/credential.mjs"

const BASIC = "Basic " + Buffer.from("mobile:13800138000:abc123def456").toString("base64")

test("整条 Basic", () => {
  const normalizedCredential = normalizeCredential(BASIC)
  assert.equal(normalizedCredential.ok, true)
  assert.equal(normalizedCredential.credential.account, "13800138000")
  assert.equal(normalizedCredential.credential.authorization, BASIC)
})

test("夹在抓包文本里也能认", () => {
  const normalizedCredential = normalizeCredential(`curl -H 'authorization: ${BASIC}' https://ai.yun.139.com`)
  assert.equal(normalizedCredential.ok, true)
  assert.equal(normalizedCredential.credential.authorization, BASIC)
})

test("裸 base64", () => {
  const normalizedCredential = normalizeCredential(BASIC.slice(6))
  assert.equal(normalizedCredential.ok, true)
  assert.equal(normalizedCredential.credential.account, "13800138000")
})

test("明文三段自动编码", () => {
  const normalizedCredential = normalizeCredential("mobile:13800138000:abc123def456")
  assert.equal(normalizedCredential.ok, true)
  assert.equal(normalizedCredential.credential.authorization, BASIC)
})

test("只有手机号 → 说清缺什么", () => {
  const normalizedCredential = normalizeCredential("13800138000")
  assert.equal(normalizedCredential.ok, false)
  assert.match(normalizedCredential.message, /令牌/)
})

test("垃圾文本不静默吞", () => {
  assert.equal(normalizeCredential("").ok, false)
  const junkCredential = normalizeCredential("这不是令牌👀")
  assert.equal(junkCredential.ok, false)
})

test("令牌里的 13 位时间戳当到期时间", () => {
  const stamp = Date.UTC(2027, 0, 2, 3, 4, 5)
  const parsedCredential = parseBasic("Basic " + Buffer.from(`pc:13900139000:tok|${stamp}|x`).toString("base64"))
  assert.equal(parsedCredential.expiresAt, new Date(stamp).toISOString())
  assert.equal(parsedCredential.prefix, "pc")
})

test("没有时间戳 → 到期时间未知", () => {
  assert.equal(parseBasic(BASIC).expiresAt, null)
  assert.equal(isExpired(parseBasic(BASIC)), false, "不知道就别判过期")
})

test("过期判定", () => {
  const expiredCredential = "Basic " + Buffer.from(`mobile:13800138000:t|${Date.UTC(2020, 0, 1)}`).toString("base64")
  assert.equal(isExpired(parseBasic(expiredCredential)), true)
})

test("手机号打码", () => {
  assert.equal(maskPhone("13800138000"), "138****8000")
  assert.equal(maskPhone("+86 138 0013 8000"), "138****8000")
  assert.equal(maskPhone("nope"), "")
  assert.equal(accountLabel(parseBasic(BASIC)), "138****8000")
})
