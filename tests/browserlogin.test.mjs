// tests/browserlogin.test.mjs —— 浏览器登录：从 localStorage 里把云盘登录态读回来
//
// 这条路的正确性全在「能不能从 leveldb 文件里认出 login_tokenInfo」和「读到了之后拼得对不对」。
// 用临时目录造一个假的 leveldb（二进制夹杂明文，和真文件一个形状）来测。

import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test, { after } from "node:test"

import { captureFromBrowser, captureWithRetry, candidateDirs, extractFromText, scanDirs } from "../src/browserlogin.mjs"

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "yun139-profile-"))
after(() => fs.rmSync(TMP, { recursive: true, force: true }))

/** 造一个像 leveldb 的文件：一堆二进制垃圾 + `_https://yun.139.com\x00\x01login_tokenInfo` + JSON */
function writeFakeLeveldb(dir, { account = "13800138000", token = "a".repeat(40), extra = "" } = {}) {
  fs.mkdirSync(dir, { recursive: true })
  const payload = JSON.stringify({
    token,
    authToken: token,
    account,
    userDomainId: "u-123",
    routerMap: { ai: "https://ai.yun.139.com/" },
  })
  const parts = [
    Buffer.from([0x00, 0x0a, 0xff, 0x12, 0x34]),
    Buffer.from("_https://yun.139.com\x00\x01login_tokenInfo\x00\x01", "utf8"),
    Buffer.from(payload, "utf8"),
    Buffer.from([0x00, 0x00, 0x7f]),
    Buffer.from(extra, "utf8"),
    Buffer.from([0xde, 0xad, 0xbe, 0xef]),
  ]
  fs.writeFileSync(path.join(dir, "000123.ldb"), Buffer.concat(parts))
  return dir
}

test("能从模拟 leveldb 里认出登录态", () => {
  const dir = writeFakeLeveldb(path.join(TMP, "p1", "Local Storage", "leveldb"))
  const { candidates } = scanDirs([dir])
  const hit = candidates[0]
  assert.equal(hit.token.length, 40)
  assert.equal(hit.account, "13800138000")
  assert.equal(hit.userId, "u-123")
  assert.equal(hit.routerMap.ai, "https://ai.yun.139.com/")
})

test("手机号单独存（simplifyAccount）也能配上", () => {
  const text =
    '_https://yun.139.com\x00\x01login_tokenInfo\x00\x01{"token":"' + "b".repeat(40) + '","userDomainId":"u-9"}' +
    '_https://yun.139.com\x00\x01simplifyAccount\x00\x0113800138000'
  const hit = extractFromText(text)
  assert.equal(hit.account, "13800138000")
})

test("令牌太短或没有 token 字段 → 不认（避免把别的键读成登录态）", () => {
  assert.equal(extractFromText('login_tokenInfo{"token":"short"}'), null)
  assert.equal(extractFromText(""), null)
  assert.equal(extractFromText("hello"), null)
})

test("JSON 里有嵌套对象也能配平取出", () => {
  const text =
    '_https://yun.139.com\x00\x01login_tokenInfo\x00\x01{"token":"' +
    "c".repeat(40) +
    '","routerMap":{"ai":"https://ai.yun.139.com/","user":"https://user-njs.yun.139.com/"}}'
  const hit = extractFromText(text)
  assert.equal(hit.routerMap.user, "https://user-njs.yun.139.com/")
})

test("candidateDirs 认 MCLOUD_PROFILE_DIRS 覆盖", () => {
  const dirs = candidateDirs({ env: { MCLOUD_PROFILE_DIRS: "C:\\a\\leveldb;C:\\b\\leveldb" } })
  assert.deepEqual(dirs, ["C:\\a\\leveldb", "C:\\b\\leveldb"])
})

test("读不到浏览器数据时给出可操作的原因", async () => {
  const r = await captureFromBrowser({ dirs: [path.join(TMP, "不存在")] })
  assert.equal(r.ok, false)
  assert.match(r.reason, /没找到云盘登录态|读不了/)
})

test("读到登录态 → 拼出 Basic，校验通过才返回", async () => {
  const dir = writeFakeLeveldb(path.join(TMP, "p2", "Local Storage", "leveldb"), { token: "d".repeat(44) })
  let asked = ""
  const r = await captureFromBrowser({
    dirs: [dir],
    verify: async (authorization) => {
      asked = authorization
      return { ok: true, userId: "u-777" }
    },
  })
  assert.equal(r.ok, true)
  assert.equal(r.account, "13800138000")
  assert.equal(r.userId, "u-777")
  assert.match(r.authorization, /^Basic /)
  const decoded = Buffer.from(r.authorization.slice(6), "base64").toString("utf8")
  assert.equal(decoded, "mobile:13800138000:" + "d".repeat(44), "Basic 的三段式必须对")
  assert.equal(asked, r.authorization)
})

test("校验不过（令牌过期）→ 明确失败，不把坏令牌塞给账号", async () => {
  const dir = writeFakeLeveldb(path.join(TMP, "p3", "Local Storage", "leveldb"))
  const r = await captureFromBrowser({ dirs: [dir], verify: async () => ({ ok: false, reason: "401" }) })
  assert.equal(r.ok, false)
  assert.match(r.reason, /都没通过校验.*401/)
})

test("没有手机号 → 说不清就失败（拼不出 Basic）", async () => {
  const dir = path.join(TMP, "p4", "Local Storage", "leveldb")
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, "000001.log"),
    Buffer.from('login_tokenInfo{"token":"' + "e".repeat(40) + '"}', "utf8"),
  )
  const r = await captureFromBrowser({ dirs: [dir], verify: async () => ({ ok: true }) })
  assert.equal(r.ok, false)
  assert.match(r.reason, /手机号/)
})

test("重试：第一次读不到，用户随后登录完成 → 等到并成功", async () => {
  const dir = path.join(TMP, "p5", "Local Storage", "leveldb")
  fs.mkdirSync(dir, { recursive: true })
  let naps = 0
  const r = await captureWithRetry({
    dirs: [dir],
    env: { MCLOUD_LOGIN_RETRIES: "3", MCLOUD_LOGIN_RETRY_MS: "0" },
    // 模拟「用户在我们等待期间把登录做完了」
    sleep: async () => {
      naps++
      writeFakeLeveldb(dir, { token: "f".repeat(40) })
    },
    verify: async () => ({ ok: true, userId: "u-1" }),
  })
  assert.equal(r.ok, true, "第二次重试应该读到登录态")
  assert.equal(naps, 1, "只在第一次失败后睡一次")
})

test("重试到底也没读到 → 返回失败原因（上层据此提示改用粘贴）", async () => {
  const dir = path.join(TMP, "p6", "Local Storage", "leveldb")
  fs.mkdirSync(dir, { recursive: true })
  const r = await captureWithRetry({
    dirs: [dir],
    env: { MCLOUD_LOGIN_RETRIES: "3", MCLOUD_LOGIN_RETRY_MS: "0" },
    sleep: async () => {},
    verify: async () => ({ ok: true }),
  })
  assert.equal(r.ok, false)
  assert.match(r.reason, /没找到云盘登录态/)
})

