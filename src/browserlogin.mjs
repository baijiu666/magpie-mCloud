// src/browserlogin.mjs —— 「浏览器登录」：用户正常登录云盘网页，我们从浏览器存储里把登录态取回来
//
// 为什么是这条路：登录页有滑块/短信/扫码，插件代跑密码登录只会撞风控；但**用户自己的浏览器**
// 已经在正常环境里完成了这件事。云盘网页登录后会把这些写进 localStorage 的 `login_tokenInfo`
// （token / userDomainId / account / routerMap），而 localStorage 就躺在浏览器的
// `Local Storage/leveldb/*.ldb|*.log` 里 —— 只读地把它捞出来即可，不改浏览器任何东西。
//
// 取不到就明确失败，让用户回退到「粘贴令牌」那条路（插件两种登录方式都在）。

import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { parseBasic } from "./credential.mjs"

/** 登录页地址（用户在 magpie 打开的页面里正常登录，登录态写进 localStorage） */
export const LOGIN_PAGE = "https://yun.139.com/w/#/"
/** localStorage 里那条记录的名字（云盘网页版写的就是它） */
const KEY = "login_tokenInfo"
/** 手机号常常单独存：登录框输入过的号会留在这些键里 */
const PHONE_KEYS = ["simplifyAccount", "login_phone", "account"]

/** 每个文件最多读这么多：leveldb 单个 .ldb 通常远小于它，防止误读大文件卡住 */
const MAX_FILE = 64 * 1024 * 1024

/**
 * 候选 profile 目录（`…/Local Storage/leveldb`）。
 * 只列存在的；环境变量 `MCLOUD_PROFILE_DIRS`（用 `;` 或 `,` 分隔）可以覆盖，便于测试与自定义路径。
 */
export function candidateDirs({ env = process.env, home = os.homedir(), localAppData = env.LOCALAPPDATA, appData = env.APPDATA } = {}) {
  const override = env.MCLOUD_PROFILE_DIRS
  if (override) {
    return override
      .split(/[;,]/)
      .map((s) => s.trim())
      .filter(Boolean)
  }

  const bases = []
  if (localAppData) {
    bases.push(
      path.join(localAppData, "Google", "Chrome", "User Data"),
      path.join(localAppData, "Microsoft", "Edge", "User Data"),
      path.join(localAppData, "BraveSoftware", "Brave-Browser", "User Data"),
      path.join(localAppData, "Chromium", "User Data"),
      path.join(localAppData, "360Chrome", "Chrome", "User Data"),
    )
  }
  if (appData) bases.push(path.join(appData, "Opera Software", "Opera Stable"))

  const dirs = []
  for (const base of bases) {
    if (!fs.existsSync(base)) continue
    // Default + Profile 1..n
    let entries = []
    try {
      entries = fs.readdirSync(base, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue
      if (!/^(Default|Profile \d+|Guest Profile)$/i.test(e.name)) continue
      dirs.push(path.join(base, e.name, "Local Storage", "leveldb"))
    }
  }
  return dirs.filter((d) => {
    try {
      return fs.statSync(d).isDirectory()
    } catch {
      return false
    }
  })
}

/** 从一段 JSON 文本里抠出完整的对象（括号配平，跳过字符串里的括号） */
export function sliceJson(text, start) {
  let depth = 0
  let inStr = false
  let quote = ""
  for (let i = start; i < text.length && i < start + 20000; i++) {
    const c = text[i]
    if (inStr) {
      if (c === "\\") i++
      else if (c === quote) inStr = false
      continue
    }
    if (c === '"' || c === "'") {
      inStr = true
      quote = c
      continue
    }
    if (c === "{") depth++
    else if (c === "}") {
      depth--
      if (depth === 0) return text.slice(start, i + 1)
    }
  }
  return ""
}

/**
 * 从一个本地存储文件的内容里找出**候选**登录态（可能多条，交给调用方校验）。
 *
 * 为什么要「候选」而不是「第一条」：网页版的存储键会随版本变（`login_tokenInfo` /
 * `tokenInfo` / 别的名字），布局也可能是 UTF-16。所以两种找法都上：
 *   ① 认键名 `login_tokenInfo`（已知布局，优先）；
 *   ② 兜底：扫所有 `"token":"…"` 形状，能配上手机号的就当候选。
 * 真假最终由 verify()（问一次 getUser）判定，误认不会造成后果。
 */
export function extractCandidates(text) {
  if (!text) return []
  const out = []
  const seen = new Set()
  const push = (token, account, userId, routerMap, how) => {
    const t = String(token || "").trim()
    if (t.length < 16 || seen.has(t)) return
    seen.add(t)
    out.push({ token: t, account: String(account || "").trim(), userId: String(userId || "").trim(), routerMap: routerMap || null, how })
  }

  // ① 已知键名
  let from = 0
  for (;;) {
    const at = text.indexOf(KEY, from)
    if (at < 0) break
    from = at + KEY.length
    const brace = text.indexOf("{", from)
    if (brace < 0 || brace - from > 4000) continue
    const raw = sliceJson(text, brace)
    if (!raw) continue
    let obj
    try {
      obj = JSON.parse(raw)
    } catch {
      continue
    }
    if (!obj || typeof obj !== "object") continue
    push(
      obj.token || obj.authToken,
      obj.account || obj.phone || obj.userAccount,
      obj.userDomainId || obj.userId,
      obj.routerMap && typeof obj.routerMap === "object" ? obj.routerMap : null,
      KEY,
    )
  }

  // ② 兜底：任何 `"token":"…"` 形状
  for (const m of text.matchAll(/"token"\s*:\s*"([^"\\]{16,200})"/g)) {
    const at = m.index ?? 0
    const near = text.slice(Math.max(0, at - 600), at + 600)
    const phone = /1[3-9]\d{9}/.exec(near)
    const uid = /"userDomainId"\s*:\s*"([^"]{4,64})"/.exec(near)
    push(m[1], phone ? phone[0] : "", uid ? uid[1] : "", null, "token-scan")
  }

  // ③ 补手机号：存储里常常单独有一条
  for (const c of out) {
    if (c.account) continue
    for (const k of PHONE_KEYS) {
      const at = text.indexOf(k)
      if (at < 0) continue
      const m = /1[3-9]\d{9}/.exec(text.slice(at, at + 200))
      if (m) {
        c.account = m[0]
        break
      }
    }
  }

  return out
}

/** 只要第一条（保持旧接口语义，供简单场景使用） */
export function extractFromText(text) {
  const list = extractCandidates(text)
  return list.length ? list[0] : null
}

/** 扫目录里的 leveldb 文件，返回所有候选（按出现顺序） */
export function scanDirs(dirs) {
  const notes = []
  const found = []
  const seen = new Set()
  for (const dir of dirs) {
    let files = []
    try {
      files = fs.readdirSync(dir).filter((f) => /\.(ldb|log)$/i.test(f))
    } catch (e) {
      notes.push(`${dir}: 读不了（${e.code || e.message}）`)
      continue
    }
    for (const f of files) {
      const full = path.join(dir, f)
      let buf
      try {
        const st = fs.statSync(full)
        if (!st.size || st.size > MAX_FILE) continue
        buf = fs.readFileSync(full)
      } catch (e) {
        notes.push(`${full}: 读不了（${e.code || e.message}）`)
        continue
      }
      // 有的值按 UTF-16 存，两种解码都试
      const text = `${buf.toString("utf8")}\u0000${buf.toString("latin1")}\u0000${buf.toString("utf16le")}`
      for (const c of extractCandidates(text)) {
        if (seen.has(c.token)) continue
        seen.add(c.token)
        found.push({ ...c, file: full })
      }
    }
  }
  return { candidates: found, notes }
}

/**
 * 从本机浏览器把云盘登录态取回来。
 *
 * @param {{dirs?:string[], verify?:(basic:string)=>Promise<{ok:boolean,userId?:string,account?:string,reason?:string}>}} opts
 * @returns {Promise<{ok:true, authorization:string, account:string, userId:string, expiresAt:string|null, source:string}
 *          | {ok:false, reason:string, notes:string[]}>}
 */
export async function captureFromBrowser({ dirs, verify } = {}) {
  const list = dirs && dirs.length ? dirs : candidateDirs()
  if (!list.length) {
    return { ok: false, reason: "没找到 Chrome/Edge 的用户数据目录（也可以直接用「粘贴令牌」登录）", notes: [] }
  }

  const { candidates, notes } = scanDirs(list)
  if (!candidates.length) {
    return {
      ok: false,
      reason: "浏览器存储里没找到云盘登录态：请在打开的页面里**登录完成后**再点继续（或改用「粘贴令牌」）",
      notes,
    }
  }

  const usable = candidates.filter((c) => c.account)
  if (!usable.length) {
    return { ok: false, reason: "找到令牌但没认出手机号（登录态不完整）：请改用「粘贴令牌」登录", notes }
  }

  let lastReason = "未知原因"
  for (const hit of usable.slice(0, 6)) {
    const raw = `mobile:${hit.account}:${hit.token}`
    const authorization = `Basic ${Buffer.from(raw, "utf8").toString("base64")}`
    const parsed = parseBasic(authorization)
    const credential = {
      ok: true,
      authorization,
      account: hit.account,
      userId: hit.userId,
      expiresAt: parsed?.expiresAt || null,
      source: hit.file || "browser",
      notes,
    }

    if (typeof verify !== "function") return credential
    const v = await verify(authorization).catch((e) => ({ ok: false, reason: String(e?.message || e) }))
    if (v && v.ok) {
      if (v.userId) credential.userId = v.userId
      if (v.account) credential.account = v.account
      return credential
    }
    lastReason = v?.reason || "校验失败"
  }

  return {
    ok: false,
    reason: `从浏览器读到 ${usable.length} 条候选令牌，都没通过校验（${lastReason}）：多半已过期，重新登录一次再试`,
    notes,
  }
}

/** 重试计划（用户可能点了「继续」而页面还没登录完） */
function retryPlan(env = process.env) {
  return {
    times: Math.max(1, Number(env.MCLOUD_LOGIN_RETRIES || 5)),
    delayMs: Math.max(0, Number(env.MCLOUD_LOGIN_RETRY_MS ?? 1500)),
  }
}

/**
 * 等浏览器里出现登录态（重试若干次）。
 * @param {{dirs?:string[], verify?:Function, env?:object, sleep?:(ms:number)=>Promise<void>}} opts
 */
export async function captureWithRetry({ dirs, verify, env = process.env, sleep } = {}) {
  const { times, delayMs } = retryPlan(env)
  const nap = sleep || ((ms) => new Promise((r) => setTimeout(r, ms)))
  let last = { ok: false, reason: "还没读到登录态", notes: [] }
  for (let i = 0; i < times; i++) {
    const got = await captureFromBrowser({ dirs, verify })
    if (got.ok) return got
    last = got
    if (i < times - 1) await nap(delayMs)
  }
  return last
}
