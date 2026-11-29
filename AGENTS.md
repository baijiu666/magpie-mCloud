# AGENTS.md —— magpie-yun139

移动云盘「灵犀」AI 的 magpie provider。协议笔记在 [docs/AI空间.md](./docs/AI空间.md)，开工前先读。

## 铁律

- **一切以证据为准**：改协议相关代码前，先在 `docs/AI空间.md` 找到对应条目；没有证据的行为不要写，
  标注成「未验证」比编一个强。证据来自 APK 内嵌前端 + 线上探测 + 假上游回归。
- **不引第三方实现**：这个仓库的每一行都是自己写的。不要把别处的代理/server 代码拷进来，
  也不要在注释里写「某项目怎么怎么样」——读者只需要知道协议事实。
- **运行目录就是本仓库**（`magpie plugin add <路径>` 是原地引用，不复制到 node_modules）。
  在这里写文件会触发 magpie 热重载、打断正在跑的请求。改代码先建 worktree：
  `git worktree add .agents/worktrees/<tag> -b <tag>`，改完 `git merge --ff-only` 回主树。
- **没有全局可变状态参与请求构造**。多账号并发靠参数传（`authorization`/`userId` 一路带下去），
  模块级只有「省往返」的缓存（`src/account.mjs`）。加新的缓存前先想清楚会不会串号。
- **能力只写能确认的**：`limit.context/output` 一律 0（上游长度是账号级动态额度，标称值不可信）；
  额度读不到就只报令牌有效期，不编「已用 0 / 无限」。

## 结构

| 文件 | 干什么 |
|---|---|
| `index.mjs` | 只做装配：`config` / `auth`（登录、usage、两个开关）/ `loader`（请求接管、SSE 出口）/ `provider.models` |
| `src/protocol.mjs` | 帧解析：累计全文 → 增量，错误帧，`[DONE]` |
| `src/api.mjs` | HTTP 与端点：对话、`config/get`、切模型、`getUser`；错误统一成 `UpstreamError` |
| `src/prompt.mjs` | messages → 一段 `dialogue`；系统提示与工具清单走 `dialogueInput.prompt` |
| `src/tools.mjs` | 工具清单渲染、流式安全切割（别把标记漏给用户）、标记解析与参数校验 |
| `src/chat.mjs` | 一轮的编排：超长降级重试、工具解析、token 估算 |
| `src/account.mjs` | userId / 模型白名单 / 当前模型，带按令牌分键的缓存 |
| `src/models.mjs` | magpie 模型条目与兜底表 |
| `src/usage.mjs` | 额度查询（权益平台 RHR135）与「万/亿」格式化 |
| `src/errors.mjs` | status + code + message 三件套（406+01000002 → 401 这条别改回去） |
| `tests/helpers/fake-upstream.mjs` | 假上游：按真实帧形状回包，不需要令牌 |

## 常用命令

```bash
node --test                 # 71 项离线测试（假上游）
node tools/check.mjs        # 交付自检
node tools/gen-package.mjs  # 改了 src/icon.mjs 后重新生成 package.json 里的图标
```

## 已知边界

- **真令牌已验证**（2026-11-29，普通个人账号）：浏览器登录、13 个模型切换、流式正文、思考内容、
  工具两轮往返（吐调用 → 执行 → 回灌 → 作答）、额度卡片。**图片/文档附件尚未在真机跑过**。
- **帧是增量**：`outContent`/`reasoningContent` 每帧只带一小段，按累计处理会丢字、还会把工具标记
  切碎（表现为「模型不肯调用工具」）。这条是踩过的，别改回去。
- **图片/文档附件未实现**：需要先把文件传进个人云盘换 `fileId`（`hcy/file/create` → `PUT uploadUrl`
  → `hcy/file/complete`），然后 `dialogueInput.attachment = {attachmentTypeList:[3|5], fileList:[…]}`。
- **MClaw 不做**：订阅制 + WebSocket 智能体协议 + 工具全在服务端，接进来既不合规也没意义。
- 流式请求一旦以 200 开头，失败只能用 SSE 错误帧（带 `code` + `status`）表达，HTTP 状态码改不了。

