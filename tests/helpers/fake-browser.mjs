// tests/helpers/fake-browser.mjs —— 造一个「浏览器登录态」目录，用来测浏览器登录

import fs from "node:fs"
import path from "node:path"

/**
 * 写一个形状像 Chromium leveldb 的文件：二进制垃圾 + `_https://yun.139.com\x00\x01login_tokenInfo` + JSON。
 * @returns {string} leveldb 目录（可直接塞给 MCLOUD_PROFILE_DIRS）
 */
export function makeBrowserState(dir, { account = "13800138000", token = "a".repeat(40), userId = "u-123" } = {}) {
  fs.mkdirSync(dir, { recursive: true })
  const payload = JSON.stringify({
    token,
    authToken: token,
    account,
    userDomainId: userId,
    routerMap: { ai: "https://ai.yun.139.com/" },
  })
  const parts = [
    Buffer.from([0x00, 0x0a, 0xff, 0x12, 0x34]),
    Buffer.from("_https://yun.139.com\x00\x01login_tokenInfo\x00\x01", "utf8"),
    Buffer.from(payload, "utf8"),
    Buffer.from([0x00, 0x00, 0x7f]),
    Buffer.from([0xde, 0xad, 0xbe, 0xef]),
  ]
  fs.writeFileSync(path.join(dir, "000123.ldb"), Buffer.concat(parts))
  return dir
}

/** 空目录：模拟「浏览器里没有登录态」 */
export function makeEmptyState(dir) {
  fs.mkdirSync(dir, { recursive: true })
  return dir
}
