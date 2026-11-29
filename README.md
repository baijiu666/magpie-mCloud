# magpie-yun139

把中国移动云盘 App 里的「灵犀」AI 接进 magpie：一条 Basic 令牌，流式对话、深度思考/联网开关、
工具调用都能用。

## 功能

- **一条令牌登录**：粘贴云盘登录响应里的 `Basic …`，几周内不用管（过期重贴即可，不用重启）。
- **模型跟着账号走**：下拉里就是你这个号能切的模型；账号不支持思考的模型不会挂思考档位。
- **流式与思考**：SSE 逐字输出，思考内容单独给 `reasoning_content`。
- **工具调用**：上游没有 tools 协议，插件用提示词约定 + 文本标记，把模型的动作翻成标准
  `tool_calls` 交给客户端执行，结果再回灌 —— 也就是**真的能用**，不是摆设。
- **两个开关**：联网搜索、关闭深度思考（对应云盘 App 里那两个拨杆）。
- **额度**：读「本月 Token」余额（App 右上角那个「剩余 50万 T」）。

## 安装

```bash
magpie plugin add ./magpie-yun139
```

（推到 GitHub 之后可改用 `magpie plugin add github:lzp665/magpie-yun139`。）

## 取令牌

1. 浏览器打开 `https://yun.139.com` 并登录（**会顶掉云盘 App 里已登录的会话**，介意就先用 App 扫码）。
2. 打开开发者工具 → Network，随便点一个 `*.yun.139.com` 的请求 → 复制请求头里的
   `authorization: Basic …`（或登录响应里的 `token`，拼成 `Basic base64("mobile:手机号:令牌")`）。
3. 在 magpie 里为「移动云盘灵犀」添加账号，粘贴进去。

## 使用

provider 列表里选「移动云盘灵犀」，挑一个模型直接对话。想让它动手（读文件、跑命令）时，
用支持工具调用的客户端即可，插件负责把动作翻译过去。

## 自检

```bash
node --test
node tools/check.mjs
```

## License

MIT
