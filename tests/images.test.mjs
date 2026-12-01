import assert from "node:assert/strict"
import test, { after } from "node:test"

import { basicToken, startFakeUpstream } from "./helpers/fake-upstream.mjs"

const TOKEN = basicToken({ phone: "13800138000", secret: "image0001" })
const fakeUpstream = await startFakeUpstream()
after(() => fakeUpstream.close())
process.env.MCLOUD_AI_BASE = fakeUpstream.url
process.env.MCLOUD_USER_BASE = fakeUpstream.url

const { generateImages } = await import("../src/images.mjs")

test("图片生成：command 002 的 fileList 转成图片结果", async () => {
  fakeUpstream.setChatHandler((_requestBody, _requestObject, responseObject) => {
    responseObject.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" })
    responseObject.write(
      `data: ${JSON.stringify({
        success: true,
        data: {
          sessionId: "s-image-1",
          flowResult: {
            fileList: [
              { fileId: "f-image-1", name: "cat.jpg", category: "image", content: "https://example.test/cat.jpg" },
            ],
          },
        },
      })}\n\n`,
    )
    responseObject.end()
  })
  const result = await generateImages({ authorization: TOKEN, userId: "u-test-1", prompt: "画一只猫" })
  assert.equal(result.sessionId, "s-image-1")
  assert.equal(result.data.length, 1)
  assert.equal(result.data[0].url, "https://example.test/cat.jpg")
  const imageRequest = fakeUpstream.chats().at(-1)
  assert.equal(imageRequest.body.dialogueInput.command.command, "002")
  assert.equal(imageRequest.body.dialogueInput.dialogue, "画一只猫")
})
