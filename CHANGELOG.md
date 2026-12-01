# CHANGELOG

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
