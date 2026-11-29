// src/upload.mjs —— 把图片/文档传进用户自己的云盘，换一个 fileId 给对话用
//
// 为什么必须先上传：上游的 `dialogueInput.attachment.fileList[]` 只认**个人云盘里的 fileId**，
// 直接塞 base64 或外链没用。三步（证据见 docs/AI空间.md「附件」）：
//
//   ① POST {personal}/hcy/file/create   带内容 sha256 与分片信息 → 拿到 fileId 或预签名 uploadUrl
//   ② PUT  <uploadUrl>                  （秒传时这步跳过）
//   ③ POST {personal}/hcy/file/complete  {fileId, uploadId, contentHash, ...} → 才算落盘
//
// 目录固定放在 `AI空间/AI助手/对话文件`（与 App 一致），用户能在自己云盘里找到，不是黑盒。

import crypto from "node:crypto"

/** 个人云盘网关 */
export function personalBase() {
  return (process.env.MCLOUD_PERSONAL_BASE || "https://personal-kd-njs.yun.139.com").replace(/\/+$/, "")
}

export const CHAT_FOLDER = "/AI空间/AI助手/对话文件"

/** 附件类型：3=图片、5=文档（App 的 FILEINFO_TYPE） */
export const ATTACH = Object.freeze({ image: 3, document: 5 })

/** 上传结果缓存：同一张图在一轮多工具调用、或多轮追问里不该反复上传 */
const cache = new Map() // sha256 → { fileId, name, at }
const CACHE_TTL_MS = 6 * 60 * 60 * 1000
const CACHE_MAX = 200

export function _clearUploadCache() {
  cache.clear()
}

function remember(hash, value) {
  if (cache.size >= CACHE_MAX) {
    const oldest = [...cache.entries()].sort((a, b) => a[1].at - b[1].at)[0]
    if (oldest) cache.delete(oldest[0])
  }
  cache.set(hash, { ...value, at: Date.now() })
}

function recall(hash) {
  const hit = cache.get(hash)
  if (!hit) return null
  if (Date.now() - hit.at > CACHE_TTL_MS) {
    cache.delete(hash)
    return null
  }
  return hit
}

/** 文件名带上内容哈希：上游按文件名去重，同名不同内容会被「秒传」成同一份 */
export function uploadName(buffer, originalName = "") {
  const hash = crypto.createHash("sha256").update(buffer).digest("hex").slice(0, 12)
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(originalName)
  const ext = m ? `.${m[1].toLowerCase()}` : ""
  return `ai_${hash}${ext}`
}

function headers(authorization, version = "v1") {
  return {
    "content-type": "application/json",
    Authorization: authorization,
    "x-yun-api-version": version,
    "x-yun-app-channel": String(process.env.MCLOUD_SOURCE_CHANNEL || "101"),
    "x-yun-client-info": "||9|7.18.1|shell|shellVs|visitorId||android 13||||||",
    "x-yun-tid": crypto.randomUUID(),
    accept: "application/json",
  }
}

async function postJson(url, authorization, body, { fetchImpl = fetch, signal } = {}) {
  const res = await fetchImpl(url, {
    method: "POST",
    headers: headers(authorization),
    body: JSON.stringify(body),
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
    const err = new Error(json?.message || json?.msg || text.slice(0, 160) || `上传接口 HTTP ${res.status}`)
    err.status = res.status
    throw err
  }
  return json
}

/**
 * 上传一份文件到「对话文件」目录。
 *
 * @param {{authorization:string, buffer:Buffer, name?:string, mime?:string,
 *          parentPath?:string, fetchImpl?:typeof fetch, signal?:AbortSignal}} opts
 * @returns {Promise<{fileId:string, name:string, size:number, rapid:boolean}>}
 */
export async function uploadToCloud({
  authorization,
  buffer,
  name,
  mime = "application/octet-stream",
  parentPath = CHAT_FOLDER,
  fetchImpl = fetch,
  signal,
} = {}) {
  if (!buffer || !buffer.length) throw new Error("要上传的文件是空的")
  const size = buffer.length
  const contentHash = crypto.createHash("sha256").update(buffer).digest("hex")
  const fileName = name || uploadName(buffer, "")

  const hit = recall(contentHash)
  if (hit) return { fileId: hit.fileId, name: hit.name, size, rapid: true }

  // ① 申请上传
  const create = await postJson(
    `${personalBase()}/hcy/file/create`,
    authorization,
    {
      fileRenameMode: "auto_rename",
      contentType: mime,
      type: "file",
      name: fileName,
      size,
      contentHashAlgorithm: "sha256",
      contentHash,
      parallelUpload: false,
      partInfos: [{ parallelHashCtx: { partOffset: 0 }, partNumber: 1, partSize: size }],
      parentPath,
    },
    { fetchImpl, signal },
  )
  const data = create.data || {}
  let fileId = String(data.fileId || "")
  let uploadId = String(data.uploadId || "")
  const parts = Array.isArray(data.partInfos) ? data.partInfos : []
  const rapid = !!data.rapidUpload || !!data.exist

  // ② 传内容（秒传则跳过）
  if (!rapid) {
    const part = parts.find((p) => p && (p.uploadUrl || p.url)) || {}
    const uploadUrl = String(part.uploadUrl || part.url || "")
    if (!uploadUrl) throw new Error("上传接口没给 uploadUrl（既不是秒传也没有分片地址）")
    if (!uploadId) uploadId = String(part.uploadId || data.uploadId || "")
    const put = await fetchImpl(uploadUrl, {
      method: "PUT",
      headers: { "content-type": mime },
      body: buffer,
      signal,
    })
    if (!put.ok) {
      const t = await put.text().catch(() => "")
      throw new Error(`文件内容上传失败：HTTP ${put.status} ${t.slice(0, 120)}`)
    }
    if (!fileId) fileId = String(part.fileId || "")
  }

  if (!fileId) throw new Error("上传接口没给 fileId")

  // ③ 收尾（秒传时服务器已落盘，跳过 complete 更安全；有 uploadUrl 才需要）
  if (!rapid) {
    await postJson(
      `${personalBase()}/hcy/file/complete`,
      authorization,
      { fileId, uploadId, contentHash, contentHashAlgorithm: "sha256", size },
      { fetchImpl, signal },
    ).catch(() => {
      /* 有的环境 create 完就算数，complete 失败不阻断：对话侧会报「文件不存在」再说 */
    })
  }

  const out = { fileId, name: fileName, size, rapid }
  remember(contentHash, { fileId, name: fileName })
  return out
}

/**
 * 把一条消息里的 data: URL 拆成文件。
 * 支持 `data:image/png;base64,…` 与 `data:application/pdf;base64,…`。
 */
export function dataUrlToBuffer(url) {
  const s = String(url || "")
  const m = /^data:([^;,]+)?(;base64)?,([\s\S]*)$/.exec(s)
  if (!m) return null
  const mime = m[1] || "application/octet-stream"
  const isB64 = !!m[2]
  const raw = m[3]
  const buffer = isB64 ? Buffer.from(raw, "base64") : Buffer.from(decodeURIComponent(raw), "utf8")
  if (!buffer.length) return null
  return { buffer, mime }
}

/** 从 OpenAI 的图片分片里取出它指向的数据 */
export function imageUrlOf(part) {
  if (!part) return ""
  if (typeof part.image_url === "string") return part.image_url
  if (part.image_url && typeof part.image_url.url === "string") return part.image_url.url
  if (typeof part.url === "string") return part.url
  if (part.source?.type === "base64" && part.source?.data) {
    return `data:${part.source.media_type || "image/png"};base64,${part.source.data}`
  }
  return ""
}
