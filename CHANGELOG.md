# CHANGELOG

## 0.1.22 — 2026-12-12

额度判定补上「已用尽 / 无可用额度」两态（`src/usage.mjs` 的 `tokenWindowFromBenefit`）。

- 授予为 0、有已用 → 文字窗口「已用尽」；授予为 0、无已用 → 「无可用额度」。原实现先走余额分支，`granted === 0` 时输出 `balance: 0`，这两行永远不可达。
- 余额窗口只在没有总量、给了余额时出现；授予为 0 不再进余额分支。
- `tools/gen-package.mjs` 改为只重写 `package.json` 的 `magpie.icon`，版本号与 `magpie.providers` 等字段取现有清单（原脚本内嵌 0.1.19 的旧清单，跑一次会抹掉 providers 与版本）。
- 验证：`node --test` 154 项全绿（`tests/usage.test.mjs` 覆盖授予为 0 的两态与 500 组随机不变量）；`node tools/check.mjs` 全部通过。

## 0.1.21 — 2026-12-12

额度卡片按宿主窗口契约重写（`src/usage.mjs` 与 `index.mjs` 的 `usage` 钩子）。

- Token 画条窗口不再给 `display`（宿主不读画条窗口的 `display`），删除 `formatTokens` 文案函数。
- `readTokenBenefit` 保留缺失字段为 `null`，不再把缺失的 `benefitValue` / `benefitUsed` 写成 0。
- `used` 只 clamp 下限；超支时百分比可大于 100，不再截断。
- 有总量时一律画条，`amount` 缺失由 `granted - balance` 反推；总量与已用都缺时给文字窗口「未提供额度数据」。
- 没有总量、只有剩余时给余额窗口 `{ name, unit, balance, balanceText }`；授予为负给「未设上限」。
- 新增 `tests/usage.test.mjs`（8 项）。

## 0.1.20 — 2026-12-06

- 修复登录窗口误报「登录窗口没起来：浏览器进程已退出」：Chrome 启动器进程在 3–5 秒后退出不再判定为失败，以调试端口 `DevToolsActivePort` 可用为准。
- 登录窗关闭判定改为探测调试端口，连续两次不可用才返回「登录窗口被关闭了」。
- 已实测：Chrome 158 启动 348 ms 后调试端口就绪，启动器 4.6 秒后退出；修复后能正常启动并连上 CDP。

## 0.1.19 — 2026-12-05

- **历史从 `dialogue` 挪到 `prompt`**：`dialogue` 的字符上限按模型校验，数值等于该模型的 `maxInputLength`（DeepSeek-V4.1-Flash 39500 通过、40000 返回 `10030301`；九天大模型 8555 通过、12034 返回 `10030301`；Qwen3.8-Max 45000 通过）。`prompt` 不参与这个校验：13 个模型在 `prompt` 放 45000 字符时全部正常回答，包括只声明 9000 的九天大模型。`prompt` 也更快：同样 16000 字符，放 `dialogue` 要 13.6 秒，放 `prompt` 要 4.2 秒。
  - 300 轮历史（21463 字）：改动前 15.8 秒、关键事实丢失；改动后 4.1 秒、工具调用带走关键事实。
  - 11000 轮历史（814406 字 prompt）：11.0 秒、工具调用参数正确。
  - 20 轮以内没有明显收益。两边都是 2 到 3 秒。
- 新增 `buildTurnPayload()`、`buildHistoryText()`、`buildCurrentTurnText()`、`buildPromptText()`。
- 新增 `historyBudget` 参数，默认 840000。超出预算时保留最近的尾部、丢弃头部，所以最早的对话会丢（13000 轮时第 3 轮的事实被丢弃）。超长重试时一并减半：实测预算 50000 的单轮第一次被拒，减半到 25000 后成功，两轮共 5.7 秒。
- 当前轮的工具链路仍留在 `dialogue`。最后一条用户消息及其后的工具调用与工具结果不拆开。
- 服务端意图路由仍读 `dialogue`。当前轮仍在 `dialogue`，所以当前轮的功能推荐卡片照旧触发；历史不再参与路由判断。
- `prompt` 的顺序固定为：system 文本、历史、提醒文本。
- 测试 137 项。

## 0.1.18 — 2026-12-03

- **撤销插件层的工具参数 schema 校验**：只要求参数是 JSON 对象；必填、类型、嵌套条件全部交给工具属主（客户端）校验。修复 `memory` 这类「传 `entries` 时忽略顶层 `target`」的批量写法被插件误判为缺少必填参数、整轮失败的问题。
- 非法 JSON 的拒绝原因改为「工具名：工具调用内容不是合法 JSON：片段」，不再只有正文前 120 字符。
- 未知工具与非法 JSON 仍回灌一次；最终失败返回明确错误。
- 测试 130 项。

## 0.1.17 — 2026-12-03

- **未知模型返回 404**：`gpt-not-exist` 这类不在账号目录里的模型不再回落到默认模型；模型目录读取失败返回 502，不再静默换模型。
- **空 messages 返回 400**：不再发上游请求。
- **tool_choice=none**：模型仍输出工具标记时，从流式正文和最终正文里删除，不再流出 68 字符标记。
- **属性式 tool_call**：`<tool_call name="bash">` 不再把标签当正文流给客户端。
- **多调用部分非法**：一个合法调用加一个被拒调用时，回灌一次拒绝原因；仍失败就报错，不返回部分 `tool_calls`。
- **只有思考没有正文**：直接报错，不再触发空流重试。
- **卡片/非回答指令**：不进入空流重试，一次请求就返回明确错误。
- **围栏工具调用**：解析后不残留空围栏或开围栏。

## 0.1.16 — 2026-12-03

- **撤销模型切换校验**：用户选择的模型与上游实际 `flowResult.modelType` 不一致时，不再返回 502，继续返回上游回答；响应 `model` 用上游实际模型。
- 0.1.15 的其余修复保留：卡片/非回答指令报错、上下文预算、工具拒绝回灌、重试上限、兼容性处理。

## 0.1.15 — 2026-12-03

- **模型切换校验**：对话返回的 `flowResult.modelType` 与请求模型不一致时返回 502「模型切换未生效」，不再用请求 id 掩盖实际模型。
- **卡片/非回答指令**：流式与非流式都不再返回空正文 + `stop`；卡片或 `outputCommand !== "000"` 且无正文时返回明确错误。
- **上下文预算**：按账号 `maxInputLength` 的 70% 计算预算（40000 → 28000，800000 → 56000，9000 → 6300），保留首条任务、最后一条用户消息与最新工具结果；超长内容按消息中间截断并加标记。
- **工具调用失败**：参数被拒时把原因回灌一次；最终仍失败返回错误，不再空 `stop`。空流只重试一次。
- **兼容性**：读取 `tool_choice:"none"`；校验嵌套对象/数组的必填与类型；解析 `<invoke>` / `<parameter>` 与带 `name` 属性的 `<tool_call>`；`usage.prompt_tokens` 计入对话正文；`images/generations` 遵循 `n`。
- 测试增至 120 个，全部通过。

## 0.1.14 — 2026-12-02

- **模型目录改读 `agent/list`**：登录后从 `/api/adapter/assistant/agent/list` 取本号模型清单，`config/get` 补充图片/视频模型；不再只依赖 `config/get`。
- **倍率自动发现**：`agent/list` 的 `tokenRatio` 映射到 magpie `rate`，优先于静态值。当前个人账号所有模型 `tokenRatio` 都是 `null`，因此使用旧逆向表里的静态倍率；有值时自动覆盖。
- **静态倍率**：补回旧逆向数据 `_research/A-upstream.md` 与 `_tmp/mcloud-ai-proxy` 的 `ratio`：Qwen3.8-Max 1.5、Qwen3.8-Flash 0.18、Qwen3.7-Plus 1.5、Qwen3.6-Plus 1、Qwen3.5-Plus 0.6、DeepSeek-V4.1-Flash 1、DeepSeek-V4-Pro 2.5、DeepSeek-V4-Flash 1、GLM-5.3 3.5、GLM-5.2 1、豆包 1、九天 1。
- **上下文自动发现**：`maxInputLength` 映射到 `limit.context`。实测 Qwen3.8 系列 800000，DeepSeek/GLM/Kimi/豆包 40000，九天 9000。

## 0.1.13 — 2026-12-01

- **去掉旧接口兜底**：模型列表与切换只走新版 `/api/adapter/assistant/agent/*`，不再回退 `/api/outer/assistant/chat/config*`。
- **默认并发改为 20**：实测 20 并发全部 200，`maxConcurrency` 默认与上限都改为 20。
- **图片/视频模型可见**：模型列表加入 2 个图片模型与 4 个视频模型（含旧配置才有的 `happyhorse-1.1-r2v`）；图片模型输出 `image`，视频模型输出 `video`。
- **新增 `/v1/images/generations`**：用 command `002` 生成图片并返回图片 URL；聊天接口收到图片/视频模型时明确提示不要走 `/chat/completions`。

## 0.1.12 — 2026-12-01

- **改用新版 Agent 配置接口**：模型列表从旧接口的 13 个增加到 14 个，补上 `moma_kimi_k3_1_pro`（Kimi-K3.1-Pro）；模型切换改走 `/api/adapter/assistant/agent/config/set`，Kimi 实测可对话。
- **识别视频/图片模型**：新版配置同时返回 3 个视频模型（HappyHorse1.1、Seedance2.0、wan3.0-video）与 2 个图片模型（Seedream-5.0-flash、Wan2.7-Image）。它们不在聊天模型列表中，插件不把视频/图片模型当聊天模型暴露。

## 0.1.11 — 2026-12-01

- **错误原样透传**：去掉 401、超长、404、图片、429 等兜底文案里的原因推测和建议；上游有 `message` 就原样保留，缺 `message` 只写 `上游返回 <status>`。
- **无权限码映射**：上游 `200 + success:false + 05050006` 映射为 `403 permission_denied`，保留原话「暂无权限！」。
- **不再丢弃上游错误文本**：`errorMessage` 只忽略明确表示成功的值，`quota exceeded`、`forbidden` 等不再被过滤。
- **流式错误保留状态**：`turnErrorResponse` 不再固定 502；上游有 `status` 时按原状态映射。
- **工具结果后自动继续**：最后一条是 `tool`/`function` 时补一句「请根据上面的工具结果回答我」，模型不再返回空正文。

## 0.1.10 — 2026-12-01

- **浏览器目录扩到常见 Chromium 内核**：Windows 先查注册表 `App Paths`，再查 Chrome、Chrome Canary、Chromium、Edge、Brave、Vivaldi、Opera、360、QQ、搜狗、2345、猎豹、Maxthon、UC、夸克、Yandex、Whale、Arc；macOS 增加 Brave、Vivaldi、Opera、Yandex、Whale、Arc；Linux 增加 Brave、Vivaldi、Opera、Yandex 的系统路径与 Flatpak。

## 0.1.9 — 2026-12-01

- **补齐跨平台浏览器查找**：macOS 增加 Chrome、Chrome Canary、Edge、Chromium 的 `/Applications` 与 `~/Applications` 路径；Linux 增加 Flatpak 的系统与用户路径；macOS/Linux 的 `PATH` 查找增加 `google-chrome-stable`、`microsoft-edge-stable`、`chrome`、`msedge`。Windows、macOS、Linux 均可用 `MCLOUD_BROWSER_EXE` 覆盖。

## 0.1.8 — 2026-12-01

- **登录态改为从所有页面读取**：不再固定第一个 139 页面。每次轮询扫描全部 page target，并读取 `localStorage`、`sessionStorage`、Vuex auth 与浏览器 cookie。任意登录方式只要成功，就能取到状态。

## 0.1.7 — 2026-12-01

- **修复浏览器登录没有「继续」按钮**：`authorize` 返回的 `url` 从空串改为云盘登录页。宿主在拿到非空 `url` 时才渲染继续按钮；窗口仍由插件自己打开，不会重复弹浏览器。

## 0.1.6 — 2026-12-01

- **清理重复与死代码**：`AI_BASE` 只保留 `src/api.mjs` 一处，`models.mjs` 与 `index.mjs` 都从那里导入；删掉 `auth.options` 空数组与只能由测试调用的 `resetAccountCaches`、`clearUploadCache` 导出，以及 `UPSTREAM`、`THINK_VARIANTS`、`NO_VARIANTS`、`leadCopyText` 的多余导出。行为不变。

## 0.1.5 — 2026-12-01

- **额度窗口按百分比上报**：`used` 改为 0-100 的百分比；绝对已用量放在 `amount`，并补上 `unit: "Token"`。此前 `used` 直接给绝对 token 数，进度条会画错。
