#!/usr/bin/env node
// tools/probe-browser-login.mjs —— 只读探针：本机浏览器里有没有云盘登录态？
//
// 用途：验证「浏览器登录」这条路在当前机器上是否成立。只做两件事：
//   ① 列出找到了哪些浏览器 profile；
//   ② 读 localStorage 里的 login_tokenInfo，看能不能拼出一条 Basic，并问一次 getUser 验证。
//
// 不打印令牌本体（只显示长度与末 4 位），不写任何文件。

import { captureFromBrowser, candidateDirs, scanDirs } from "../src/browserlogin.mjs"
import { fetchUserId } from "../src/api.mjs"

const dirs = candidateDirs()
console.log(`候选 profile 目录：${dirs.length} 个`)
for (const d of dirs) console.log(`  · ${d}`)

if (!dirs.length) {
  console.log("\n没找到浏览器 profile（Chrome/Edge/Brave/Chromium/360）。")
  process.exit(0)
}

const raw = scanDirs(dirs)
if (!raw.token) {
  console.log("\n没在 localStorage 里找到 login_tokenInfo。")
  if (raw.notes?.length) {
    console.log("读取时的备注：")
    for (const n of raw.notes.slice(0, 10)) console.log(`  · ${n}`)
  }
  console.log("\n可能原因：这个浏览器没登过 https://yun.139.com ，或登录态在别的浏览器里。")
  process.exit(0)
}

console.log(`\n✓ 找到登录态：来自 ${raw.file}`)
console.log(`  token 长度 ${raw.token.length}，末四位 …${raw.token.slice(-4)}`)
console.log(`  手机号：${raw.account ? raw.account.replace(/^(\d{3})\d{4}(\d{4})$/, "$1****$2") : "(存储里没有)"}`)
console.log(`  userDomainId：${raw.userId || "(没有)"}`)
console.log(`  routerMap：${raw.routerMap ? Object.keys(raw.routerMap).join(", ") : "(没有)"}`)

if (!raw.account) {
  console.log("\n✗ 没有手机号，拼不出 Basic（需要 account）—— 这条登录态不可用。")
  process.exit(1)
}

const captured = await captureFromBrowser({ dirs, verify: async (authorization) => ({ ok: true, userId: await fetchUserId({ authorization }) }) })
if (!captured.ok) {
  console.log(`\n✗ 令牌拼出来了，但校验没过：${captured.reason}`)
  process.exit(1)
}

console.log("\n✓ 令牌通过 getUser 校验，说明这条登录态**现在可用**")
console.log(`  Basic 长度 ${captured.authorization.length}，userId = ${captured.userId}`)
console.log("\n（没有打印令牌本体：需要的人自己去云盘网页登录即可，插件会自己读。）")

