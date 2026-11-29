# 云盘「AI 空间」协议笔记

这个插件是照**证据**写的，不是照某个开源项目抄的。证据来源：

1. 云盘 App `mCloud 13.4.1` 安装包里内嵌的 AI 前端（`assets/ai-helper.zip` → 541 个文件 / 13.6 MB，
   Vue3 + Vite 打包的 SPA，核心包 `ai-helper/assets/index0adf787a.js`）；
2. 直接对 `ai.yun.139.com`、`user-njs.yun.139.com`、`ypqy.mcloud.139.com` 的公开探测
   （CORS、鉴权失败形状、路由存在性）；
3. 本地假上游复现帧格式后的回归测试（`tests/helpers/fake-upstream.mjs`）。

下面每条都标了来源。行号 `@偏移` 指解包文件里的字节偏移（JS 是压缩过的单行）。

## 一、通道

| | 快速对话（灵犀） | MClaw |
|---|---|---|
| 传输 | **SSE** `POST {ai}/api/outer/assistant/chat/v2/add` | **WebSocket** `wss://{host}/ws/agent/chat`（帧 `{type:"req",method:"chat.send",params}`） |
| 区分 | — | `params.agentType:"mclaw"` + `params.agentId` |
| 历史 | `/assistant/chat/v2/list` | `/api/openclaw/chat/session/list` |
| 门槛 | 账号权益 | 必须订购 MClaw 套餐（`rightStatus===1`），否则输入区禁用 |

`chatMode`（`"lingxi"` / `"mclaw"`）存在 pinia 的 `aiConfig.common.chatMode`，不落 localStorage，
由 JSBridge 交给 App 原生侧持有 —— 所以网页端拿不到这个状态。**本插件只做灵犀通道。**

## 二、对话请求

`POST ${login_tokenInfo.routerMap.ai}/api/outer/assistant/chat/v2/add`
（`ai.yun.139.com` 是兜底常量 `PROD_AI_BASE`，见 @123537、@3113669）

请求头：`Authorization: Basic base64(前缀:手机号:令牌)`、`x-yun-api-version: v1`、
`x-yun-app-channel: <sourceChannel>`、`x-yun-client-info`、`x-yun-tid`（每请求 UUID）、
`Accept: text/event-stream`。
**版本头是分接口的**：对话/上传 v1，`config` 系列必须 v2。

请求体（外层 + `dialogueInput` 共 18 个字段，本插件只填需要的）：

```jsonc
{
  "userId": "<userDomainId>",
  "sessionId": "",
  "applicationType": "chat",
  "applicationId": "",
  "sourceChannel": "101",
  "dialogueInput": {
    "dialogue": "…整段对话文本…",
    "prompt": "…系统提示…",            // 自由提示词位，App 拿它放命令模板
    "inputTime": "2026-11-29T15:30:38.123+08:00",
    "enableForceLlm": false,
    "enableForceNetworkSearch": false,
    "enableModelThinking": false,      // 这两个是「模型能力位 AND 账号开关」，恒传布尔
    "enableAllNetworkSearch": false,
    "enableKnowledgeAndNetworkSearch": false,
    "enableRegenerate": false,
    "versionInfo": { "h5Version": "2.4.2" },
    "extInfo": "{}",
    "sortInfo": {},
    "toolSetting": { "imageToolSetting": { "enableLlmDescribe": true } }
  }
}
```

**没有模型字段**。模型是账号级设置，改它要另调 `POST /api/outer/assistant/chat/config`
（`{userId, sourceChannel, modelType}`；13.4.1 的 App 已改用 `/api/adapter/assistant/agent/config/set`）。

## 三、响应

`text/event-stream`，逐行 `data: {…}`：

```jsonc
{ "success": true, "data": {
    "flowResult": { "outContent": "累计全文", "reasoningContent": "累计思考", "finishReason": "stop", "modelType": "…" },
    "leadCopy": { "promptCopy": "…" },
    "outputCommand": { "command": "036" },
    "sessionId": "…", "dialogueId": "…", "isTypeWriteEnd": true } }
```

三个坑（都是真令牌实测踩出来的）：

1. **`outContent` / `reasoningContent` 是增量，不是累计全文** —— 一句话会被切成十几个帧，
   拼起来才是完整回答；当成累计处理的话，每条回答只剩最后一小段，工具标记也会被切碎
   （看起来像「模型不肯调用工具」，其实是自己把标记丢了）。实测：18 帧拼接后是完整句子，
   取最长帧只有半句。
2. 失败也可能是 **HTTP 200**：`{success:false, code, message}`（输入超长 = `10030301`）；
3. `flowResult.errorMessage` 在正常响应里也可能是状态描述（"请求成功"），只在明显是失败时才算错误。

`finishReason:"stop"`（或 `isTypeWriteEnd`）才是收尾。真实模型名只在 `flowResult.modelType` 里。

## 四、错误形状（实测）

| 情况 | 上游 |
|---|---|
| 令牌不认 | 带 `x-yun-api-version` → **HTTP 406 + `code 01000002`「鉴权失败」**；不带该头 → 200 + `01000005` |
| 模型不在白名单 | `code 01000001`（与「编个假模型名」同码） |
| 输入超长 | 200 + 帧里 `code 10030301` |
| 路由存在、方法不对 | 405 + `Allow: POST` |

406 这条最容易踩：当成「上游故障」就会一直重试换号，而正确动作是把账号标成要重新登录。

## 五、三个开关

| 开关 | 请求级 | 账号级 | 语义 |
|---|---|---|---|
| 深度思考 | `enableModelThinking` | `modelThinkingStatus` | 布尔，**没有强度档位**；档位是客户端概念 |
| 联网搜索 | `enableForceNetworkSearch` | `networkSearchStatus` | 布尔；传 `false` 是正常值（App 也这么传） |
| 模型 | —（请求体里没有） | `modelType` | 账号级，切完全局生效 |

App 默认：**联网开、深度思考关**（@2036595、@2041591）。每个模型带 `enableSetThinking` /
`enableNetworkSearch`，模型不支持时请求里也是 `false` —— 所以「给不支持的模型挂思考档位」是误导，
本插件按能力位决定挂不挂（`src/models.mjs`）。

## 六、工具调用：没有原生协议

穷举过：`tool_choice` / `tool_calls` / `function_call` / `functionCall` 在 8 个非 legacy bundle 里
**0 命中**；`\btools\b` 只有 2 处，都是 URL。工具在协议里是**服务端 → 客户端单向**的展示块：

```
blockType:"tool" → toolCode / subToolCode → toolCallId → title / content / phase / done
（见过 rag_tool / web_search / universal_search / exec_shell / use_skill …）
```

所以本插件用「提示词约定 + 文本标记」自己实现工具调用（`src/tools.mjs`）：
把客户端声明的工具写成清单塞进 `prompt`，解析模型的 `<tool_call>…</tool_call>` 成标准
`tool_calls` 交给客户端执行，再把结果回灌进下一轮 `dialogue`。这一路的正确性由
`tests/tools.test.mjs` + `tests/chat.test.mjs` + `tests/plugin.test.mjs` 覆盖。

## 七、额度（「剩余 50万 T」）

- 前端 `tokenBalance = benefitValue - benefitUsed`，`>=1e4` 折成「万」（500000 → 「50万」），
  侧栏文案「本月 Token 已消耗 X，剩余 Y」（@261731）。
- 数据来自权益平台：
  `POST https://ypqy.mcloud.139.com/isbo2/openApi/queryAvailableBenefitV2`
  body `{account:{userDomainId}, benefitNo:"RHR135"}` →
  `userAvailableBenefitList[].{benefitValue, benefitUsed}`；
  `…/queryMonthlyTokenConsumption` → `totalTokens`。
- MClaw 另烧一份 token（余额字段 `RHR135` 同一套），与灵犀对话共用。

## 八、附件（图片 / 文档）

上游的 `dialogueInput.attachment.fileList[]` 只认**个人云盘里的 fileId**，base64 或外链一律无效。
所以要先把文件传进用户自己的云盘（目录 `AI空间/AI助手/对话文件`，与 App 一致），再引用：

```
① POST https://personal-kd-njs.yun.139.com/hcy/file/create
   { fileRenameMode:"auto_rename", contentType, type:"file", name, size,
     contentHashAlgorithm:"sha256", contentHash, parallelUpload:false,
     partInfos:[{ parallelHashCtx:{partOffset:0}, partNumber:1, partSize:size }],
     parentPath:"/AI空间/AI助手/对话文件" }
   → data.fileId / data.uploadId / data.partInfos[].uploadUrl / rapidUpload
② PUT  <uploadUrl>                       （秒传时跳过）
③ POST …/hcy/file/complete {fileId, uploadId, contentHash, contentHashAlgorithm:"sha256", size}
```

引用方式：

```jsonc
"dialogueInput": { "attachment": {
  "attachmentTypeList": [3],                       // 3=图片，5=文档
  "fileList": [{ "fileId": "…", "name": "…" }]     // 可与 [3,5] 混用
} }
```

三个注意点：

1. **文件名必须带内容哈希**：上游按名字去重，不同内容同名会被「秒传」成同一份（本插件用
   `ai_<sha256前12><ext>`）；
2. **只挂本轮的附件**：历史图片每轮重传既慢又会在云盘里堆同名文件，正文里用 `[图片]` 占位即可；
3. 带附件的那一轮，上游会交给识图/文档模型处理，思考开关可能不生效（App 侧固定这样）。

实现见 `src/upload.mjs`，测试见 `tests/upload.test.mjs`（三步、秒传、同内容去重、历史不重传）。

## 九、登录态存在哪（决定了「浏览器登录」怎么做）

- 云盘**网页版**（`yun.139.com/w/`，Vue2 打包成 `static/js/app.*.js`）把登录态放在
  `window.MCloudVM.$store.state.auth`（`{token, authToken, accountPhone, …}`），
  落盘方式是 **cookie**：`setToken → document.cookie`，cookie 名是 `token` / `auth_token` /
  `skey` / `a_k`（实测这些 cookie 是非 HttpOnly，`document.cookie` 能读到）。
- **App 内嵌的 AI 前端**（`ai-helper`）用的是 localStorage 的 `login_tokenInfo`
  （`token` / `userDomainId` / `account` / `routerMap`）—— 两套不一致，所以插件两条都要试。
- **不能直接读 Chrome 的 cookie 库**：运行期间文件被独占（复制都失败），值还用系统密钥加密
  （DPAPI / App-Bound），插件解不开。所以浏览器登录走的是「开一个受控窗口 + CDP 问页面」：
  临时 profile 里登录一次，用 `Runtime.evaluate` 读 Vuex、用 `Storage.getCookies` 兜底，
  拿到令牌即关窗口删 profile。

## 十、模型可用性（真令牌逐个实测）

拿一个普通个人账号，把「完整目录 28 个」逐个切过去、再真发一句话看谁在回答（2026-11-29）：

| 结果 | 数量 | 说明 |
|---|---|---|
| ✅ 可用 | **13** | 恰好等于 `chat/config/get` 的 `modelList` 白名单 |
| ✗ `01000001 参数错误` | 15 | 只在完整目录里：Kimi-K3 / Kimi-K3.1-Pro / MiniMax-M3 / DeepSeek-R1 系列 / V3.2 / 私有化专属 … |

- 可用清单：`blian_qwen38_max`、`huoshan_deepseek_v4_1_flash`、`huoshan_glm_5_3`、
  `blian_qwen38_flash`、`blian_deepseek_v4_pro`、`blian_deepseek_v4_flash`、`blian_qwen37_plus`、
  `blian_qwen36_plus`、`blian_qwen35_plus`、`vlm_huoshan_2_0_lite_thinking_vision`、
  `vlm_huoshan_2_0_mini_thinking_vision`、`moma_glm_5_2`、`jiutian`
- **新接口 `/api/adapter/assistant/agent/config/set` 会说 success，但不生效**：切完再发消息，
  `flowResult.modelType` 仍然是原模型 —— 所以「开关说成功」不能当数，得看实际回答的是谁。
- 白名单是**账号级**的：同一台手机 App 里能看到 Kimi，不等于这个号能切（App 展示的是目录）。

## 十一、能力边界

| 能力 | 状态 |
|---|---|
| 流式对话 / 思考内容 | ✅ 本插件实现并有测试 |
| 工具调用（模拟后转标准 tool_calls） | ✅ 本插件实现并有测试 |
| 模型清单（账号白名单 + 能力位） | ✅ |
| 额度卡片 | ✅（读不到就只报令牌有效期） |
| 图片 / 文档附件 | ✅ 已实现（三步上传 → `attachment`），假上游全覆盖；真机未实测 |
| MClaw 智能体 | ❌ 不做（订阅制 + WebSocket 智能体协议 + 工具全在服务端） |
| 网页版里用 | ❌ 网页版没有 AI 入口（53 个 JS 全扫 0 命中） |

## 十二、源码里的兼容口子

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `MCLOUD_AI_BASE` | `https://ai.yun.139.com` | 对话网关（灰度环境用登录响应里的 `routerMap.ai`） |
| `MCLOUD_USER_BASE` | `https://user-njs.yun.139.com` | 换 userId 的网关 |
| `MCLOUD_BENEFIT_BASE` | `https://ypqy.mcloud.139.com` | 权益/额度 |
| `MCLOUD_SOURCE_CHANNEL` | `101` | 渠道号（App 13.4.1 在云盘里上报 `10104`） |
| `MCLOUD_H5_VERSION` | `2.4.2` | `versionInfo.h5Version`（App 13.4.1 内嵌 `3.5.0`） |
| `MCLOUD_PERSONAL_BASE` | `https://personal-kd-njs.yun.139.com` | 个人云盘（附件上传） |


