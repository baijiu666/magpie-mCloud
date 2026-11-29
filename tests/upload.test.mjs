// tests/upload.test.mjs —— 附件：三步上传、秒传、去重，以及最终挂进对话请求
//
// 上游只认个人云盘里的 fileId，所以「能发图片」= 上传链路正确 + attachment 字段正确。
// 这里用假上游把三步都跑一遍，再看最后 chat 请求里挂的是什么。

import assert from "node:assert/strict"
import test, { after } from "node:test"

import { basicToken, frame, startFakeUpstream, stopFrame } from "./helpers/fake-upstream.mjs"

const TOKEN = basicToken({ phone: "13800138000", secret: "upload0001" })

const fake = await startFakeUpstream()
after(() => fake.close())
process.env.MCLOUD_AI_BASE = fake.url
process.env.MCLOUD_USER_BASE = fake.url
process.env.MCLOUD_BENEFIT_BASE = fake.url
process.env.MCLOUD_PERSONAL_BASE = fake.url

const { uploadToCloud, uploadName, dataUrlToBuffer, _clearUploadCache } = await import("../src/upload.mjs")
const { LingxiPlugin } = await import("../index.mjs")

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
)

test("文件名带内容哈希（避免上游按同名去重把不同图片合成一张）", () => {
  const a = uploadName(PNG, "photo.png")
  const b = uploadName(PNG, "other.jpg")
  assert.match(a, /^ai_[0-9a-f]{12}\.png$/)
  assert.notEqual(a, b, "扩展名不同，名字也应不同（同内容不同用途）")
  assert.equal(uploadName(Buffer.from("x")), uploadName(Buffer.from("x"), ""), "没原名也要稳定")
})

test("data: URL 拆得对", () => {
  const img = dataUrlToBuffer("data:image/png;base64," + PNG.toString("base64"))
  assert.equal(img.mime, "image/png")
  assert.equal(img.buffer.length, PNG.length)
  assert.equal(dataUrlToBuffer("https://example.com/a.png"), null, "外链不是 data URL")
})

test("三步上传：create → PUT → complete，拿到 fileId", async () => {
  _clearUploadCache()
  fake.setUploadRapid(false)
  const r = await uploadToCloud({ authorization: TOKEN, buffer: PNG, mime: "image/png" })
  assert.equal(r.fileId, "f-test-1")
  assert.equal(r.rapid, false)

  const calls = fake.uploads().map((x) => `${x.method} ${x.path}`)
  assert.ok(calls.includes("POST /hcy/file/create"))
  assert.ok(calls.some((c) => c.startsWith("PUT /put/")), "应该 PUT 内容")
  assert.ok(calls.includes("POST /hcy/file/complete"))

  const create = fake.uploads().find((x) => x.path === "/hcy/file/create")
  assert.equal(create.body.contentHashAlgorithm, "sha256")
  assert.equal(create.body.size, PNG.length)
  assert.match(create.body.parentPath, /AI空间/)
  assert.equal(create.body.partInfos.length, 1)
  assert.match(create.body.name, /^ai_[0-9a-f]{12}/)
})

test("同一份内容第二次不再上传（缓存）", async () => {
  _clearUploadCache()
  fake.setUploadRapid(false)
  await uploadToCloud({ authorization: TOKEN, buffer: PNG, mime: "image/png" })
  const before = fake.uploads().length
  const again = await uploadToCloud({ authorization: TOKEN, buffer: PNG, mime: "image/png" })
  assert.equal(again.rapid, true)
  assert.equal(fake.uploads().length, before, "缓存命中就不该再打上传接口")
})

test("秒传：只 create，不 PUT 也不 complete", async () => {
  _clearUploadCache()
  fake.setUploadRapid(true)
  const before = fake.uploads().length
  const r = await uploadToCloud({ authorization: TOKEN, buffer: Buffer.from("秒传内容"), mime: "text/plain" })
  assert.equal(r.rapid, true)
  const calls = fake.uploads().slice(before).map((x) => `${x.method} ${x.path}`)
  assert.deepEqual(calls, ["POST /hcy/file/create"])
})

test("端到端：图片消息 → 上传 → 对话请求里挂 attachmentTypeList:[3]", async () => {
  _clearUploadCache()
  fake.setUploadRapid(false)
  fake.setChatHandler((_b, _q, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.write(frame("图上是一个像素点", { finishReason: "stop" }))
    res.end()
  })
  const hooks = await LingxiPlugin({})
  const loader = await hooks.auth.loader(async () => ({ type: "api", key: TOKEN }))
  const res = await loader.fetch(`${loader.baseURL}/chat/completions`, {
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
  assert.equal(res.status, 200)
  assert.equal((await res.json()).choices[0].message.content, "图上是一个像素点")

  const chat = fake.chats().at(-1).body
  assert.ok(chat.dialogueInput.attachment, "对话请求里要有 attachment")
  assert.deepEqual(chat.dialogueInput.attachment.attachmentTypeList, [3])
  assert.equal(chat.dialogueInput.attachment.fileList[0].fileId, "f-test-1")
  assert.match(chat.dialogueInput.dialogue, /\[图片\]/, "正文里留占位，别把 base64 塞进提示词")
  assert.ok(!chat.dialogueInput.dialogue.includes("base64"), "base64 绝不能进提示词")
})

test("端到端：文档分片 → attachmentTypeList:[5]", async () => {
  _clearUploadCache()
  fake.setUploadRapid(false)
  fake.setChatHandler((_b, _q, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.write(frame("文档里说的是测试", { finishReason: "stop" }))
    res.end()
  })
  const pdf = Buffer.from("%PDF-1.4 假装是 pdf")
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
              file: { file_data: "data:application/pdf;base64," + pdf.toString("base64") },
            },
          ],
        },
      ],
    }),
  })
  const chat = fake.chats().at(-1).body
  assert.deepEqual(chat.dialogueInput.attachment.attachmentTypeList, [5])
  assert.match(chat.dialogueInput.attachment.fileList[0].name, /^ai_[0-9a-f]{12}\.pdf$/)
})

test("历史里的图片不重传：只有最后一条用户消息的附件会上传", async () => {
  _clearUploadCache()
  fake.setUploadRapid(false)
  fake.setChatHandler((_b, _q, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.write(frame("好", { finishReason: "stop" }))
    res.end()
  })
  const hooks = await LingxiPlugin({})
  const loader = await hooks.auth.loader(async () => ({ type: "api", key: basicToken({ secret: "upload0003" }) }))
  const img = { type: "image_url", image_url: { url: "data:image/png;base64," + PNG.toString("base64") } }
  const before = fake.uploads().length
  await loader.fetch(`${loader.baseURL}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "huoshan_deepseek_v4_1_flash",
      stream: false,
      messages: [
        { role: "user", content: [{ type: "text", text: "第一张图" }, img] },
        { role: "assistant", content: "看到了" },
        { role: "user", content: "那它什么颜色" },
      ],
    }),
  })
  assert.equal(fake.uploads().length, before, "历史图片不该再走一次上传")
  const chat = fake.chats().at(-1).body
  assert.equal(chat.dialogueInput.attachment, undefined, "本轮没有新附件，就不该带 attachment 字段")
})

test("模型能力：声明了附件能力", async () => {
  const hooks = await LingxiPlugin({})
  const cfg = {}
  hooks.config(cfg)
  const m = cfg.provider.yun139.models["huoshan_deepseek_v4_1_flash"]
  assert.equal(m.capabilities.attachment, true)
  assert.deepEqual(m.modalities.input, ["text", "image"])
})
