import crypto from "node:crypto"

import { postJson } from "./api.mjs"

export function personalBase() {
  return (process.env.MCLOUD_PERSONAL_BASE || "https://personal-kd-njs.yun.139.com").replace(/\/+$/, "")
}

export const CHAT_FOLDER = "/AI空间/AI助手/对话文件"

export const ATTACH = Object.freeze({ image: 3, document: 5 })

const uploadedFileCache = new Map()
const UPLOAD_CACHE_TTL_MS = 6 * 60 * 60 * 1000
const UPLOAD_CACHE_MAX_ENTRIES = 200

export function clearUploadCache() {
  uploadedFileCache.clear()
}

function uploadCacheKeyOf(authorization, contentHash) {
  const account = crypto.createHash("sha256").update(String(authorization ?? "")).digest("hex").slice(0, 16)
  return `${account}:${contentHash}`
}

function rememberUploadedFile(cacheKey, uploadRecord) {
  if (uploadedFileCache.size >= UPLOAD_CACHE_MAX_ENTRIES) {
    const oldestEntry = [...uploadedFileCache.entries()].sort(
      (leftEntry, rightEntry) => leftEntry[1].storedAt - rightEntry[1].storedAt,
    )[0]
    if (oldestEntry) uploadedFileCache.delete(oldestEntry[0])
  }
  uploadedFileCache.set(cacheKey, { ...uploadRecord, storedAt: Date.now() })
}

function recallUploadedFile(cacheKey) {
  const cachedUpload = uploadedFileCache.get(cacheKey)
  if (!cachedUpload) return null
  if (Date.now() - cachedUpload.storedAt > UPLOAD_CACHE_TTL_MS) {
    uploadedFileCache.delete(cacheKey)
    return null
  }
  return cachedUpload
}

export function uploadName(fileBuffer, originalName = "") {
  const contentHash = crypto.createHash("sha256").update(fileBuffer).digest("hex").slice(0, 12)
  const extensionMatch = /\.([A-Za-z0-9]{1,8})$/.exec(originalName)
  const extension = extensionMatch ? `.${extensionMatch[1].toLowerCase()}` : ""
  return `ai_${contentHash}${extension}`
}

export async function uploadToCloud({
  authorization,
  buffer: fileBuffer,
  name,
  mime = "application/octet-stream",
  parentPath = CHAT_FOLDER,
  fetchImpl = fetch,
  signal,
} = {}) {
  if (!fileBuffer || !fileBuffer.length) throw new Error("要上传的文件是空的")
  const fileSize = fileBuffer.length
  const contentHash = crypto.createHash("sha256").update(fileBuffer).digest("hex")
  const fileName = name || uploadName(fileBuffer, "")
  const cacheKey = uploadCacheKeyOf(authorization, contentHash)

  const cachedUpload = recallUploadedFile(cacheKey)
  if (cachedUpload) return { fileId: cachedUpload.fileId, name: cachedUpload.name, size: fileSize, rapid: true }

  const createResponse = await postJson(`${personalBase()}/hcy/file/create`, {
    authorization,
    version: "v1",
    fetchImpl,
    signal,
    body: {
      fileRenameMode: "auto_rename",
      contentType: mime,
      type: "file",
      name: fileName,
      size: fileSize,
      contentHashAlgorithm: "sha256",
      contentHash,
      parallelUpload: false,
      partInfos: [{ parallelHashCtx: { partOffset: 0 }, partNumber: 1, partSize: fileSize }],
      parentPath,
    },
  })
  const createData = createResponse.data || {}
  let fileId = String(createData.fileId || "")
  let uploadId = String(createData.uploadId || "")
  const uploadParts = Array.isArray(createData.partInfos) ? createData.partInfos : []
  const rapidUpload = !!createData.rapidUpload || !!createData.exist

  if (!rapidUpload) {
    const uploadPart = uploadParts.find((candidatePart) => candidatePart && (candidatePart.uploadUrl || candidatePart.url)) || {}
    const uploadUrl = String(uploadPart.uploadUrl || uploadPart.url || "")
    if (!uploadUrl) throw new Error("上传接口没给 uploadUrl（既不是秒传也没有分片地址）")
    if (!uploadId) uploadId = String(uploadPart.uploadId || createData.uploadId || "")
    const putResponse = await fetchImpl(uploadUrl, {
      method: "PUT",
      headers: { "content-type": mime },
      body: fileBuffer,
      signal,
    })
    if (!putResponse.ok) {
      const putErrorText = await putResponse.text().catch(() => "")
      throw new Error(`文件内容上传失败：HTTP ${putResponse.status} ${putErrorText.slice(0, 120)}`)
    }
    if (!fileId) fileId = String(uploadPart.fileId || "")
  }

  if (!fileId) throw new Error("上传接口没给 fileId")

  if (!rapidUpload) {
    await postJson(`${personalBase()}/hcy/file/complete`, {
      authorization,
      version: "v1",
      fetchImpl,
      signal,
      body: { fileId, uploadId, contentHash, contentHashAlgorithm: "sha256", size: fileSize },
    }).catch(() => {})
  }

  const uploadResult = { fileId, name: fileName, size: fileSize, rapid: rapidUpload }
  rememberUploadedFile(cacheKey, { fileId, name: fileName })
  return uploadResult
}

export function dataUrlToBuffer(url) {
  const urlText = String(url || "")
  const dataUrlMatch = /^data:([^;,]+)?(;base64)?,([\s\S]*)$/.exec(urlText)
  if (!dataUrlMatch) return null
  const mime = dataUrlMatch[1] || "application/octet-stream"
  const isBase64Payload = !!dataUrlMatch[2]
  const payloadText = dataUrlMatch[3]
  const buffer = isBase64Payload
    ? Buffer.from(payloadText, "base64")
    : Buffer.from(decodeURIComponent(payloadText), "utf8")
  if (!buffer.length) return null
  return { buffer, mime }
}

export function imageUrlOf(messagePart) {
  if (!messagePart) return ""
  if (typeof messagePart.image_url === "string") return messagePart.image_url
  if (messagePart.image_url && typeof messagePart.image_url.url === "string") return messagePart.image_url.url
  if (typeof messagePart.url === "string") return messagePart.url
  if (messagePart.source?.type === "base64" && messagePart.source?.data) {
    return `data:${messagePart.source.media_type || "image/png"};base64,${messagePart.source.data}`
  }
  return ""
}
