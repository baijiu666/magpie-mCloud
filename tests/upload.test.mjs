import assert from "node:assert/strict"
import test, { after } from "node:test"

import { basicToken, frame, startFakeUpstream, stopFrame } from "./helpers/fake-upstream.mjs"

const fakeUpstream = await startFakeUpstream()
after(() => fakeUpstream.close())
process.env.MCLOUD_AI_BASE = fakeUpstream.url
process.env.MCLOUD_USER_BASE = fakeUpstream.url
process.env.MCLOUD_BENEFIT_BASE = fakeUpstream.url
process.env.MCLOUD_PERSONAL_BASE = fakeUpstream.url

const { uploadToCloud, uploadName, dataUrlToBuffer } = await import("../src/upload.mjs")
const { LingxiPlugin } = await import("../index.mjs")

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
)

test("文件名带内容哈希（避免上游按同名去重把不同图片合成一张）", () => {
  const pngFileName = uploadName(PNG, "photo.png")
  const jpgFileName = uploadName(PNG, "other.jpg")
  assert.match(pngFileName, /^ai_[0-9a-f]{12}\.png$/)
  assert.notEqual(pngFileName, jpgFileName, "扩展名不同，名字也应不同（同内容不同用途）")
  assert.equal(uploadName(Buffer.from("x")), uploadName(Buffer.from("x"), ""), "没原名也要稳定")
})

test("data: URL 拆得对", () => {
  const decodedImage = dataUrlToBuffer("data:image/png;base64," + PNG.toString("base64"))
  assert.equal(decodedImage.mime, "image/png")
  assert.equal(decodedImage.buffer.length, PNG.length)
  assert.equal(dataUrlToBuffer("https://example.com/a.png"), null, "外链不是 data URL")
})

test("三步上传：create → PUT → complete，拿到 fileId", async () => {
  const threeStepToken = basicToken({ secret: "uploadThreeStep" })
  fakeUpstream.setUploadRapid(false)
  const uploadResult = await uploadToCloud({ authorization: threeStepToken, buffer: PNG, mime: "image/png" })
  assert.equal(uploadResult.fileId, "f-test-1")
  assert.equal(uploadResult.rapid, false)

  const callDescriptions = fakeUpstream.uploads().map((requestRecord) => `${requestRecord.method} ${requestRecord.path}`)
  assert.ok(callDescriptions.includes("POST /hcy/file/create"))
  assert.ok(callDescriptions.some((callDescription) => callDescription.startsWith("PUT /put/")), "应该 PUT 内容")
  assert.ok(callDescriptions.includes("POST /hcy/file/complete"))

  const createRequest = fakeUpstream.uploads().find((requestRecord) => requestRecord.path === "/hcy/file/create")
  assert.equal(createRequest.body.contentHashAlgorithm, "sha256")
  assert.equal(createRequest.body.size, PNG.length)
  assert.match(createRequest.body.parentPath, /AI空间/)
  assert.equal(createRequest.body.partInfos.length, 1)
  assert.match(createRequest.body.name, /^ai_[0-9a-f]{12}/)
})

test("同一份内容第二次不再上传（缓存）", async () => {
  const repeatedUploadToken = basicToken({ secret: "uploadRepeated" })
  fakeUpstream.setUploadRapid(false)
  await uploadToCloud({ authorization: repeatedUploadToken, buffer: PNG, mime: "image/png" })
  const uploadCountBefore = fakeUpstream.uploads().length
  const secondUpload = await uploadToCloud({ authorization: repeatedUploadToken, buffer: PNG, mime: "image/png" })
  assert.equal(secondUpload.rapid, true)
  assert.equal(fakeUpstream.uploads().length, uploadCountBefore, "缓存命中就不该再打上传接口")
})

test("不同账号不共用上传缓存", async () => {
  const firstAccountToken = basicToken({ secret: "uploadFirstAccount" })
  fakeUpstream.setUploadRapid(false)
  await uploadToCloud({ authorization: firstAccountToken, buffer: PNG, mime: "image/png" })
  const uploadCountBefore = fakeUpstream.uploads().length
  const secondAccountToken = basicToken({ phone: "13900139000", secret: "uploadSecondAccount" })
  const secondUpload = await uploadToCloud({ authorization: secondAccountToken, buffer: PNG, mime: "image/png" })
  assert.equal(secondUpload.rapid, false, "不同账号必须重新上传")
  assert.ok(fakeUpstream.uploads().length > uploadCountBefore, "缓存键必须含账号")
})

test("秒传：只 create，不 PUT 也不 complete", async () => {
  const rapidUploadToken = basicToken({ secret: "uploadRapid" })
  fakeUpstream.setUploadRapid(true)
  const uploadCountBefore = fakeUpstream.uploads().length
  const uploadResult = await uploadToCloud({ authorization: rapidUploadToken, buffer: Buffer.from("秒传内容"), mime: "text/plain" })
  assert.equal(uploadResult.rapid, true)
  const callDescriptions = fakeUpstream.uploads().slice(uploadCountBefore).map((requestRecord) => `${requestRecord.method} ${requestRecord.path}`)
  assert.deepEqual(callDescriptions, ["POST /hcy/file/create"])
})

test("端到端：图片消息 → 上传 → 对话请求里挂 attachmentTypeList:[3]", async () => {
  const imageMessageToken = basicToken({ secret: "uploadImageMessage" })
  fakeUpstream.setUploadRapid(false)
  fakeUpstream.setChatHandler((_requestBody, _requestObject, responseObject) => {
    responseObject.writeHead(200, { "content-type": "text/event-stream" })
    responseObject.write(frame("图上是一个像素点", { finishReason: "stop" }))
    responseObject.end()
  })
  const hooks = await LingxiPlugin({})
  const loader = await hooks.auth.loader(async () => ({ type: "api", key: imageMessageToken }))
  const responseObject = await loader.fetch(`${loader.baseURL}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "huoshan_deepseek_v4_1_flash",
      stream: false,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "这张图是什么" },
            { type: "image_url", image_url: { url: "data:image/png;base64," + PNG.toString("base64") } },
          ],
        },
      ],
    }),
  })
  assert.equal(responseObject.status, 200)
  assert.equal((await responseObject.json()).choices[0].message.content, "图上是一个像素点")

  const chatRequest = fakeUpstream.chats().at(-1).body
  assert.ok(chatRequest.dialogueInput.attachment, "对话请求里要有 attachment")
  assert.deepEqual(chatRequest.dialogueInput.attachment.attachmentTypeList, [3])
  assert.equal(chatRequest.dialogueInput.attachment.fileList[0].fileId, "f-test-1")
  assert.match(chatRequest.dialogueInput.dialogue, /\[图片\]/, "正文里留占位，别把 base64 塞进提示词")
  assert.ok(!chatRequest.dialogueInput.dialogue.includes("base64"), "base64 绝不能进提示词")
})

test("附件上传失败：明确报错，不发对话请求，也不静默丢文件", async () => {
  fakeUpstream.setUploadDown(true)
  try {
    fakeUpstream.setChatHandler((_requestBody, _requestObject, responseObject) => {
      responseObject.writeHead(200, { "content-type": "text/event-stream" })
      responseObject.write(frame("不该走到这里", { finishReason: "stop" }))
      responseObject.end()
    })
    const hooks = await LingxiPlugin({})
    const loader = await hooks.auth.loader(async () => ({ type: "api", key: basicToken({ secret: "upload0004" }) }))
    const chatCountBefore = fakeUpstream.chats().length
    const responseObject = await loader.fetch(`${loader.baseURL}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "huoshan_deepseek_v4_1_flash",
        stream: false,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "这张图是什么" },
              { type: "image_url", image_url: { url: "data:image/png;base64," + PNG.toString("base64") } },
            ],
          },
        ],
      }),
    })
    assert.equal(responseObject.status, 502)
    const errorBody = await responseObject.json()
    assert.match(errorBody.error.message, /附件上传失败/)
    assert.match(errorBody.error.message, /上传服务暂时不可用/)
    assert.equal(fakeUpstream.chats().length, chatCountBefore, "附件失败时不该继续对话")
  } finally {
    fakeUpstream.setUploadDown(false)
  }
})

test("端到端：文档分片 → attachmentTypeList:[5]", async () => {
  fakeUpstream.setUploadRapid(false)
  fakeUpstream.setChatHandler((_requestBody, _requestObject, responseObject) => {
    responseObject.writeHead(200, { "content-type": "text/event-stream" })
    responseObject.write(frame("文档里说的是测试", { finishReason: "stop" }))
    responseObject.end()
  })
  const pdfBuffer = Buffer.from("%PDF-1.4 假装是 pdf")
  const hooks = await LingxiPlugin({})
  const loader = await hooks.auth.loader(async () => ({ type: "api", key: basicToken({ secret: "upload0002" }) }))
  await loader.fetch(`${loader.baseURL}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "huoshan_deepseek_v4_1_flash",
      stream: false,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "总结这份文件" },
            {
              type: "file",
              filename: "a.pdf",
              file: { file_data: "data:application/pdf;base64," + pdfBuffer.toString("base64") },
            },
          ],
        },
      ],
    }),
  })
  const chatRequest = fakeUpstream.chats().at(-1).body
  assert.deepEqual(chatRequest.dialogueInput.attachment.attachmentTypeList, [5])
  assert.match(chatRequest.dialogueInput.attachment.fileList[0].name, /^ai_[0-9a-f]{12}\.pdf$/)
})

test("历史里的图片不重传：只有最后一条用户消息的附件会上传", async () => {
  fakeUpstream.setUploadRapid(false)
  fakeUpstream.setChatHandler((_requestBody, _requestObject, responseObject) => {
    responseObject.writeHead(200, { "content-type": "text/event-stream" })
    responseObject.write(frame("好", { finishReason: "stop" }))
    responseObject.end()
  })
  const hooks = await LingxiPlugin({})
  const loader = await hooks.auth.loader(async () => ({ type: "api", key: basicToken({ secret: "upload0003" }) }))
  const imageAttachment = { type: "image_url", image_url: { url: "data:image/png;base64," + PNG.toString("base64") } }
  const uploadCountBefore = fakeUpstream.uploads().length
  await loader.fetch(`${loader.baseURL}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "huoshan_deepseek_v4_1_flash",
      stream: false,
      messages: [
        { role: "user", content: [{ type: "text", text: "第一张图" }, imageAttachment] },
        { role: "assistant", content: "看到了" },
        { role: "user", content: "那它什么颜色" },
      ],
    }),
  })
  assert.equal(fakeUpstream.uploads().length, uploadCountBefore, "历史图片不该再走一次上传")
  const chatRequest = fakeUpstream.chats().at(-1).body
  assert.equal(chatRequest.dialogueInput.attachment, undefined, "本轮没有新附件，就不该带 attachment 字段")
})

test("模型能力：声明了附件能力", async () => {
  const hooks = await LingxiPlugin({})
  const cfg = {}
  hooks.config(cfg)
  const modelEntry = cfg.provider.mcloud.models["huoshan_deepseek_v4_1_flash"]
  assert.equal(modelEntry.capabilities.attachment, true)
  assert.deepEqual(modelEntry.modalities.input, ["text", "image"])
})
