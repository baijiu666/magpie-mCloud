#!/usr/bin/env node
// tools/check.mjs —— 交付前自检（不联网、不需要令牌）
//
// 只查那些「写错了很安静」的东西：图标两处不一致、错误码出了词表、测试漏打包、
// 文档链接断、凭据被写进仓库、以及**有没有混进第三方实现**。

import fs from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

import { CODES, UPSTREAM } from "../src/errors.mjs"

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..")
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8")
const exists = (p) => fs.existsSync(path.join(ROOT, p))

let failed = 0
const ok = (m) => console.log(`✓ ${m}`)
const bad = (m) => {
  failed++
  console.log(`✗ ${m}`)
}

const srcFiles = fs
  .readdirSync(path.join(ROOT, "src"))
  .filter((f) => f.endsWith(".mjs"))
  .map((f) => `src/${f}`)

// ── 1 打包清单 ────────────────────────────────────────────────────────────
{
  const pkg = JSON.parse(read("package.json"))
  const files = pkg.files || []
  const missing = srcFiles.filter((f) => !files.some((e) => e === "src/" || e === f))
  if (missing.length) bad(`package.json.files 没覆盖：${missing.join(", ")}`)
  else ok(`打包清单覆盖 src/ 下 ${srcFiles.length} 个模块`)
  for (const doc of ["index.mjs", "README.md", "LICENSE"]) if (!files.includes(doc)) bad(`files 少了 ${doc}`)
}

// ── 2 图标两处一致 ────────────────────────────────────────────────────────
{
  const pkg = JSON.parse(read("package.json"))
  const { ICON } = await import(pathToFileURL(path.join(ROOT, "src", "icon.mjs")).href)
  if (pkg.magpie?.icon !== ICON) bad("package.json 的 magpie.icon 与 src/icon.mjs 不一致：跑 node tools/gen-package.mjs")
  else ok("插件卡图标与 provider 图标一致")
}

// ── 3 错误码词表 ──────────────────────────────────────────────────────────
{
  const vocab = new Set([...Object.values(CODES), ...Object.values(UPSTREAM)])
  const offences = []
  for (const f of ["index.mjs", ...srcFiles]) {
    const text = read(f)
    for (const m of text.matchAll(/CODES\.(\w+)/g)) if (!(m[1] in CODES)) offences.push(`${f}: CODES.${m[1]}`)
    for (const m of text.matchAll(/code:\s*["']([a-z_]+)["']/g)) if (!vocab.has(m[1])) offences.push(`${f}: code "${m[1]}"`)
  }
  if (offences.length) offences.forEach(bad)
  else ok(`错误码全部在词表内（${vocab.size} 个）`)
}

// ── 4 凭据与隐私 ──────────────────────────────────────────────────────────
{
  const files = ["index.mjs", "README.md", "AGENTS.md", "docs/AI空间.md", ...srcFiles]
  const offences = []
  for (const f of files) {
    const text = read(f)
    if (/Basic\s+[A-Za-z0-9+/]{40,}/.test(text)) offences.push(`${f}: 看起来写进了真实令牌`)
    if (/eyJ[A-Za-z0-9_-]{20,}\./.test(text)) offences.push(`${f}: 看起来写进了 JWT`)
    if (/\b1[3-9]\d{9}\b/.test(text) && !/13800|13900|1380013|placeholder/i.test(text)) offences.push(`${f}: 出现完整手机号`)
  }
  if (offences.length) offences.forEach(bad)
  else ok("没有真实凭据 / 完整手机号")
}

// ── 5 文档链接 ────────────────────────────────────────────────────────────
{
  const broken = []
  for (const doc of ["README.md", "AGENTS.md", "docs/AI空间.md"]) {
    for (const m of read(doc).matchAll(/\]\(\.\/([^)#]+)\)/g)) {
      if (!exists(m[1])) broken.push(`${doc}: ./${m[1]} 不存在`)
    }
  }
  if (broken.length) broken.forEach(bad)
  else ok("文档里的相对链接都能打开")
}

// ── 6 没有第三方实现混进来（本仓库要求全部自写） ─────────────────────────
{
  const suspects = []
  for (const f of ["index.mjs", ...srcFiles]) {
    const text = read(f)
    if (/mcloud-ai-proxy|server\.mjs|sync-upstream|VENDOR|vendored/i.test(text)) suspects.push(f)
  }
  if (suspects.length) suspects.forEach((f) => bad(`${f}: 出现了第三方实现的痕迹（本仓库要求全部自写）`))
  else ok("没有混入第三方实现")
}

// ── 7 插件不自己开端口、不写配置文件 ─────────────────────────────────────
{
  const index = read("index.mjs")
  const code = index
    .split("\n")
    .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
    .join("\n")
  for (const forbidden of ["http.createServer", "server.listen", "writeFileSync"]) {
    if (code.includes(forbidden)) bad(`index.mjs 的代码里出现了 ${forbidden}`)
  }
  ok("插件不监听端口、不写文件")
}

console.log(failed ? `\n${failed} 项未通过` : "\n全部通过")
process.exit(failed ? 1 : 0)
