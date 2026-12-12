# 云盘「AI 空间」协议笔记

本插件的每条实现都有证据。本插件不复制其他项目。证据来源有三处：

1. 云盘 App `mCloud 13.4.1` 安装包内嵌的 AI 前端。该前端在 `assets/ai-helper.zip` 里，含 541 个文件，共 13.6 MB。打包工具是 Vue3 和 Vite，产物是 SPA。核心包是 `ai-helper/assets/index0adf787a.js`。
2. 对 `ai.yun.139.com`、`user-njs.yun.139.com` 和 `ypqy.mcloud.139.com` 的公开探测。探测项有三项：CORS、鉴权失败形状、路由存在性。
3. 本地假上游复现帧格式后的回归测试。假上游在 `tests/helpers/fake-upstream.mjs`。

下面每条都标了来源。行号 `@偏移` 指解包文件里的字节偏移。JS 文件是压缩过的单行文件。

## 一、通道

| 项目 | 快速对话（灵犀） | MClaw |
|---|---|---|
| 传输 | SSE | WebSocket |
| 端点 | `{ai}/api/outer/assistant/chat/v2/add` | `wss://{host}/ws/agent/chat` |
| 区分 | 无 | `params.agentType:"mclaw"` 和 `params.agentId` |
| 历史 | `/assistant/chat/v2/list` | `/api/openclaw/chat/session/list` |
| 门槛 | 账号权益 | 必须订购 MClaw 套餐 |

灵犀端点用 SSE，方法为 POST。MClaw 的帧形状是 `{type:"req",method:"chat.send",params}`。

MClaw 帧用 `params.agentType:"mclaw"` 区分。该帧还带 `params.agentId`。

灵犀通道的门槛是账号权益。MClaw 通道要求账号订购 MClaw 套餐。`rightStatus===1` 表示已订购。账号未订购时，输入区禁用。

`chatMode` 的值是 `"lingxi"` 或 `"mclaw"`。该状态存在 pinia 的 `aiConfig.common.chatMode`，不写入 localStorage。该状态由 JSBridge 交给 App 原生侧持有。因此网页端读不到这个状态。**本插件只实现灵犀通道。**

## 二、对话请求

请求路径是 `POST ${login_tokenInfo.routerMap.ai}/api/outer/assistant/chat/v2/add`。`ai.yun.139.com` 是兜底常量 `PROD_AI_BASE`，见 @123537 和 @3113669。

请求头如下：`Authorization: Basic base64(前缀:手机号:令牌)`、`x-yun-api-version: v1`、`x-yun-app-channel: <sourceChannel>`、`x-yun-client-info`、`x-yun-tid`、`Accept: text/event-stream`。

`x-yun-tid` 每次请求用一个 UUID。版本头按接口区分：对话和上传用 v1，`config` 系列必须用 v2。

请求体外层和 `dialogueInput` 共 18 个字段。本插件只填需要的字段。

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

请求体没有模型字段。模型是账号级设置。改模型必须另调 `POST /api/outer/assistant/chat/config`。该请求的字段是 `{userId, sourceChannel, modelType}`。13.4.1 版的 App 已改用 `/api/adapter/assistant/agent/config/set`。

### dialogue 的上限等于模型的 maxInputLength，prompt 不受这个限制

`dialogue` 的字符上限由服务端校验，数值等于该模型的 `maxInputLength`。三个模型的边界实测（2026-12-05）：

| 模型 | `maxInputLength` | `dialogue` 结果 |
|---|---|---|
| DeepSeek-V4.1-Flash | 40000 | 39500 字符通过；40000 字符返回 `10030301` |
| 九天大模型 | 9000 | 8555 字符通过；12034 字符返回 `10030301` |
| Qwen3.8-Max | 800000 | 45000 字符通过 |

`prompt` 不参与这个校验。13 个模型在 `prompt` 放 45000 字符时全部正常回答，包括只声明 9000 的九天大模型。

`prompt` 的可测上限：

| 字符数 | 结果 |
|---|---|
| 45000 / 120000 / 200000 / 400000 / 840000 | DeepSeek-V4.1-Flash 全部正常回答，头部「回答必须以 SYS_OK 开头」都被遵守 |
| 1000000 | 三段标记分别放在开头、中间、结尾，都被答出 |

测长度上限时不要用高度重复的填充文本。840000 字符的重复文本会让模型把头部指令当成注入并拒绝执行；同样长度、内容各异的文本又被正常遵守。

`prompt` 里的内容在模型看来是 user 角色。问它「以这段开头的内容是 system 还是 user」，答 `user`。所以 `prompt` 位不能提升权威性，只能扩容。

`prompt` 的内容排在 `dialogue` 之前。两段内容同时出现时，模型报告 `prompt` 那段在前。

### 长度影响耗时

同样 36000 字符的内容，放 `dialogue` 要 18.5 秒，放 `prompt` 要 2.7 秒。`dialogue` 的耗时随字符数线性增长，`prompt` 的耗时基本不变。字符越多，差距越大：

| 字符数 | 放 dialogue | 放 prompt | 倍数 |
|---|---|---|---|
| 2000 | 3279 毫秒 | 3299 毫秒 | 1.0 |
| 8000 | 6793 毫秒 | 3533 毫秒 | 1.9 |
| 16000 | 12076 毫秒 | 2936 毫秒 | 4.1 |
| 28000 | 17681 毫秒 | 2870 毫秒 | 6.2 |
| 36000 | 18521 毫秒 | 2718 毫秒 | 6.8 |

`prompt` 的耗时随字符数缓慢增长：200000 字符 6.4 秒，400000 字符 10.0 秒，840000 字符 11.2 秒。`dialogue` 被拒也要等：40000 字符返回 `10030301` 用了 16 秒。

### 长对话的截断行为

`historyBudget` 撑满后，历史从头部丢弃、保留最近的内容，并在开头留下「更早的历史已省略」标记。所以标记出现时，最早的对话已经不在。

840000 字符约合 11000 轮普通对话：prompt 814406 字符，11.0 秒，第 3 轮的事实仍能被取回并进入工具调用。13000 轮时预算撑满，第 3 轮的事实被丢掉。

### 意图路由只读 dialogue

上游有一个服务端意图路由。它读 `dialogue`，回应一个功能推荐卡片。卡片带 `outputCommand: "021"`，没有回答正文。

路由只认 `dialogue` 里的内容。同一句话放进 `prompt` 位不触发卡片，正常走模型。历史挪进 `prompt` 之后，历史里的网盘指令不再参与路由；当前轮仍在 `dialogue`，所以当前轮的卡片照旧触发。

未验证：路由的完整关键词表。只知道「机器绝对路径 + 传到/上传 + 网盘根目录」这个组合会命中。

## 三、响应

响应类型是 `text/event-stream`。每行一个 `data: {…}`。

```jsonc
{ "success": true, "data": {
    "flowResult": { "outContent": "累计全文", "reasoningContent": "累计思考", "finishReason": "stop", "modelType": "…" },
    "leadCopy": { "promptCopy": "…" },
    "outputCommand": { "command": "036" },
    "sessionId": "…", "dialogueId": "…", "isTypeWriteEnd": true } }
```

用真令牌实测，发现三个问题。

1. `outContent` 和 `reasoningContent` 是增量，不是累计全文。一句话会被切成十几个帧。把所有帧拼起来才是完整回答。把增量当成累计处理，每条回答只剩最后一小段。工具标记也会被切碎。表面看起来像模型不肯调用工具，实际原因是自己丢了标记。实测结果：18 帧拼接后是完整句子。只取最长帧只有半句。
2. 失败响应也可以用 HTTP 200 返回。失败帧的形状是 `{success:false, code, message}`。输入超长的 code 是 `10030301`。
3. `flowResult.errorMessage` 在正常响应里也可能是状态描述，例如 `"请求成功"`。只有明显失败时，才把该字段当错误。

收尾标志是 `finishReason:"stop"`，或者 `isTypeWriteEnd`。真实模型名只在 `flowResult.modelType` 里。

## 四、错误形状

本节内容全部来自实测。

| 情况 | 上游响应 |
|---|---|
| 令牌不认 | 带 `x-yun-api-version` 时返回 HTTP 406 和 `code 01000002`「鉴权失败」 |
| 令牌不认 | 不带 `x-yun-api-version` 时返回 HTTP 200 和 `01000005` |
| 模型不在白名单 | `code 01000001`，与假模型名同码 |
| 输入超长 | HTTP 200，帧里 `code 10030301` |
| 路由存在、方法不对 | HTTP 405，带 `Allow: POST` |

406 这条最容易误判。把 406 当成上游故障，插件就会一直重试并换号。正确的动作是把账号标成需要重新登录。

## 五、三个开关

| 开关 | 请求级字段 | 账号级字段 | 语义 |
|---|---|---|---|
| 深度思考 | `enableModelThinking` | `modelThinkingStatus` | 布尔值。没有强度档位。档位是客户端概念 |
| 联网搜索 | `enableForceNetworkSearch` | `networkSearchStatus` | 布尔值。传 `false` 是正常值。App 也这么传 |
| 模型 | 请求体里没有该字段 | `modelType` | 账号级。切换后全局生效 |

App 的默认值是联网搜索开、深度思考关，见 @2036595 和 @2041591。每个模型带 `enableSetThinking` 和 `enableNetworkSearch` 两个能力位。模型不支持某项能力时，请求里的对应字段也是 `false`。

本插件不给这两项开关：

- **联网搜索固定开**：每轮都传 `enableForceNetworkSearch: true`。
- **深度思考按模型能力固定开**：模型带 `enableSetThinking: true` 就传 `enableModelThinking: true`，否则传 `false`。

2026-11-30 真机实测：`blian_deepseek_v4_pro` 与 `blian_qwen38_max` 收到思考字段 `true`，`huoshan_glm_5_3` 收到 `false`。三轮的搜索字段都是 `true`，回答里带 `[8]`、`[19]` 这类引用编号，说明联网检索确实生效。

## 六、工具调用

工具调用没有原生协议。本节结论来自穷举搜索。`tool_choice`、`tool_calls`、`function_call` 和 `functionCall` 在 8 个非 legacy bundle 里 0 命中。`\btools\b` 只有 2 处命中，两处都是 URL。

工具在协议里只是展示块。方向是服务端到客户端，单向：

```
blockType:"tool" → toolCode / subToolCode → toolCallId → title / content / phase / done
（见过 rag_tool / web_search / universal_search / exec_shell / use_skill …）
```

本插件用提示词约定和文本标记实现工具调用，见 `src/tools.mjs`。插件把客户端声明的工具写成清单，放进 `prompt`。插件把模型输出的 `<tool_call>…</tool_call>` 解析成标准 `tool_calls`，交给客户端执行。插件再把执行结果回灌到下一轮 `dialogue`。这条路径的正确性由 `tests/tools.test.mjs`、`tests/chat.test.mjs` 和 `tests/plugin.test.mjs` 覆盖。

## 七、额度

前端按 `tokenBalance = benefitValue - benefitUsed` 计算余额。余额 `>=1e4` 时折成「万」，例如 500000 显示为「50万」。侧栏文案是「本月 Token 已消耗 X，剩余 Y」，见 @261731。

数据来自权益平台。调用是 `POST https://ypqy.mcloud.139.com/isbo2/openApi/queryAvailableBenefitV2`。请求体是 `{account:{userDomainId}, benefitNo:"RHR135"}`。响应字段是 `userAvailableBenefitList[].benefitValue` 和 `userAvailableBenefitList[].benefitUsed`。另一个接口 `…/queryMonthlyTokenConsumption` 返回 `totalTokens`。

MClaw 另外用一份 token。余额字段与灵犀相同，都是 `RHR135`。两个通道共用同一份余额。

额度卡片窗口映射（`src/usage.mjs` 的 `tokenWindowFromBenefit`）：

| 项 | 结论 | 来源 |
|---|---|---|
| 主源 | 只有 `queryAvailableBenefitV2`（`RHR135`） | 实测 |
| `benefitValue` | 授予总量 `limit` | 实测 |
| `benefitUsed` | 已用 `amount` | 实测 |
| 剩余 | `benefitValue - benefitUsed`，前端公式，不是接口字段；只在 `benefitUsed` 缺失时用于反推 `amount` | 反推 |
| 单位词 | 接口没有 `unit` 字段；取界面原文 `Token` | 侧栏文案「本月 Token 已消耗」 |
| 卡片形状 | 有总量时画条，不给 `display`；没有总量、只有剩余时给余额窗口 `{ balance, balanceText }` | 宿主契约 1.5 / 8.2 |


## 八、附件

上游的 `dialogueInput.attachment.fileList[]` 只认个人云盘里的 fileId。base64 和外链一律无效。因此必须先把文件传进用户自己的云盘，目录是 `AI空间/AI助手/对话文件`，与 App 一致。上传步骤如下：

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

引用方式如下：

```jsonc
"dialogueInput": { "attachment": {
  "attachmentTypeList": [3],                       // 3=图片，5=文档
  "fileList": [{ "fileId": "…", "name": "…" }]     // 可与 [3,5] 混用
} }
```

使用附件时注意三点。

1. 文件名必须带内容哈希。上游按文件名去重。内容不同但文件名相同时，上游会把它秒传成同一份。本插件的文件名格式是 `ai_<sha256前12><ext>`。
2. 只挂本轮的附件。历史图片每轮重传很慢，还会在云盘里堆积同名文件。正文里用 `[图片]` 占位就可以。
3. 带附件的那一轮由上游交给识图模型或文档模型处理。这时思考开关可能不生效。App 侧固定这样。

实现在 `src/upload.mjs`。测试在 `tests/upload.test.mjs`，覆盖三步上传、秒传、同内容去重和历史不重传。

## 九、登录态存放位置

下面两套登录态决定浏览器登录的实现方式。

云盘网页版的地址是 `yun.139.com/w/`。该网页用 Vue2 打包，产物是 `static/js/app.*.js`。网页把登录态放在 `window.MCloudVM.$store.state.auth`，字段有 `token`、`authToken`、`accountPhone` 等。网页把登录态写进 cookie，路径是 `setToken → document.cookie`。cookie 名是 `token`、`auth_token`、`skey` 和 `a_k`。实测这些 cookie 是非 HttpOnly，`document.cookie` 能读到。

App 内嵌的 AI 前端 `ai-helper` 用 localStorage 的 `login_tokenInfo`。该对象的字段有 `token`、`userDomainId`、`account` 和 `routerMap`。这两套登录态不一致。因此插件两条路径都要试。

插件不能直接读 Chrome 的 cookie 库。Chrome 运行期间该文件被独占，复制都失败。文件里的值还用系统密钥加密，算法是 DPAPI 或 App-Bound。插件解不开。因此浏览器登录用受控窗口，并用 CDP 问页面。每次登录使用隔离的临时 profile。插件用 `Runtime.evaluate` 读 Vuex。读不到时用 `Storage.getCookies` 兜底。插件拿到令牌后关闭窗口，并删除临时 profile。

登录窗口开在 magpie 进程所在的机器上。Windows、macOS、Linux 都支持。查找浏览器时要求「是普通文件并且可执行」。目录不算。Windows 按 `Program Files`、`Program Files (x86)`、`LOCALAPPDATA` 和 `PATH` 找 `chrome.exe` 与 `msedge.exe`。macOS 按 `/Applications`、`~/Applications` 和 `PATH` 找 Chrome、Chrome Canary、Edge、Chromium。Linux 按 `/usr/bin`、`/opt`、Snap、Flatpak 和 `PATH` 找 Chrome、Edge、Chromium。浏览器装在别处时用 `MCLOUD_BROWSER_EXE` 指定。2026-11-29 在一台装了 Chrome 158 的 Linux 桌面上，magpie 的用户服务没有 `DISPLAY`，桌面会话是 `DISPLAY=:1`。进程带上这个 `DISPLAY` 后，调试端口 `/json/version` 返回 `Chrome/158.0.8127.88`。只搜 Windows 路径时，同一台机器会报「没有可用的 Chrome 或 Edge」。

## 十、两次实测的边界情况

- **空流**：上游偶尔回 200，但流里没有正文，也没有错误帧。重试两次可恢复。间隔用 600 毫秒和 1500 毫秒。
- **附件可用**：真实账号上，截图、PDF、DOCX 都能识别。PDF 与 DOCX 由模型自己读出正文，插件只负责上传与挂 fileId。
- **小图被拒**：32×32 的 PNG 会让上游回「当前图片格式不支持处理」。31 KB 的真实截图可以正常识别。插件把这句话映射成 400 与 `invalid_request`，让客户端换图，而不是当成 502 上游故障。

## 十一、并发

真令牌实测（同一账号，2026-11-29）：

| 同时在跑 | 轮数 | 正确 | 不同模型时的错配 |
|---|---|---|---|
| 1 | 2 | 2/2 | 无 |
| 2 | 2 | 4/4 | 0/4 |
| 3 | 2 | 6/6 | 0/6 |
| 4 | 3 | 12/12 | 0/12 |
| 5 | 2 | 10/10 | 无 |
| 6 | 5 | 30/30 | 0/18 |

- 默认并发上限 4。可用环境变量 `MCLOUD_MAX_CONCURRENCY` 改，范围 1 到 8。
- 上游的模型是**账号级状态**：切模型会改整个账号的配置。因此需要切模型的请求会按账号排队，其他请求照常并发。
- 排队只发生在「请求的模型不是当前模型」时。同一个模型连续发消息不会排队。
- 高并发下上游偶尔回空流。插件会重试两次，间隔 600 毫秒与 1500 毫秒。

## 十二、模型可用性

2026-11-29 用一个普通个人账号实测。完整目录有 28 个模型。把 28 个模型逐个切换，再各发一句话，看哪个模型在回答。

| 结果 | 数量 | 说明 |
|---|---|---|
| 可用 | 13 | 等于 `chat/config/get` 的 `modelList` 白名单数量 |
| `01000001 参数错误` | 15 | 只在完整目录里，不在白名单里 |

返回 `01000001` 的 15 个模型包括：Kimi-K3、Kimi-K3.1-Pro、MiniMax-M3、DeepSeek-R1 系列、V3.2、私有化专属等。

- 可用的 13 个模型：`blian_qwen38_max`、`huoshan_deepseek_v4_1_flash`、`huoshan_glm_5_3`、`blian_qwen38_flash`、`blian_deepseek_v4_pro`、`blian_deepseek_v4_flash`、`blian_qwen37_plus`、`blian_qwen36_plus`、`blian_qwen35_plus`、`vlm_huoshan_2_0_lite_thinking_vision`、`vlm_huoshan_2_0_mini_thinking_vision`、`moma_glm_5_2`、`jiutian`。

新接口 `/api/adapter/assistant/agent/config/set` 会返回 success，但不生效。切换完成后再发消息，`flowResult.modelType` 仍然是原模型。因此 success 不能当证据。必须看实际回答的模型。

白名单是账号级的。在同一台手机的 App 里能看到 Kimi，不等于这个账号能切到 Kimi。App 展示的是完整目录。

## 十三、能力边界

| 能力 | 状态 |
|---|---|
| 流式对话和思考内容 | 已实现，有测试 |
| 工具调用，模拟后转标准 `tool_calls` | 已实现，有测试 |
| 模型清单，账号白名单加能力位 | 已实现 |
| 额度卡片 | 已实现 |
| 图片和文档附件 | 已实现，真机未实测 |
| MClaw 智能体 | 不做 |
| 网页版里使用 | 不支持 |

额度卡片读不到数据时，只报令牌有效期。

图片和文档附件已实现三步上传，再转成 `attachment`。假上游全覆盖，真机未实测。

本插件不做 MClaw 智能体。原因有三点：MClaw 是订阅制。MClaw 用 WebSocket 智能体协议。工具全部在服务端。

网页版没有 AI 入口。53 个 JS 文件全部扫描，0 命中。

## 十四、环境变量

| 环境变量 | 默认值 | 说明 |
|---|---|---|
| `MCLOUD_AI_BASE` | `https://ai.yun.139.com` | 对话网关。灰度环境用登录响应里的 `routerMap.ai` |
| `MCLOUD_USER_BASE` | `https://user-njs.yun.139.com` | 换 userId 的网关 |
| `MCLOUD_BENEFIT_BASE` | `https://ypqy.mcloud.139.com` | 权益和额度 |
| `MCLOUD_SOURCE_CHANNEL` | `101` | 渠道号。App 13.4.1 在云盘里上报 `10104` |
| `MCLOUD_H5_VERSION` | `2.4.2` | `versionInfo.h5Version`。App 13.4.1 内嵌 `3.5.0` |
| `MCLOUD_PERSONAL_BASE` | `https://personal-kd-njs.yun.139.com` | 个人云盘，用于附件上传 |
