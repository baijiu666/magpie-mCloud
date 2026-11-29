// tools/gen-package.mjs —— 生成 package.json（图标是 data URI，得从 src/icon.mjs 取）
//
// 为什么不用手抄：图标字符串 900 多字符，手抄必然和代码里那份漂移，
// 而宿主两处都要用（插件卡 + provider 卡）。让脚本保证一致。

import fs from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..")
const { ICON } = await import(pathToFileURL(path.join(ROOT, "src", "icon.mjs")).href)

const pkg = {
  name: "magpie-yun139",
  version: "0.1.0",
  description:
    "magpie provider for 中国移动云盘「灵犀」AI：一条 Basic 令牌即可用，流式对话、深度思考/联网开关、工具调用（提示词约定 + 标准 tool_calls）。",
  type: "module",
  main: "./index.mjs",
  exports: "./index.mjs",
  files: ["index.mjs", "src/", "docs/", "README.md", "LICENSE"],
  keywords: [
    "magpie",
    "magpie-plugin",
    "opencode",
    "opencode-plugin",
    "opencode-auth",
    "provider",
    "yun139",
    "mcloud",
    "lingxi",
    "灵犀",
    "移动云盘",
  ],
  license: "MIT",
  engines: { node: "^22.19.0 || >=24.0.0" },
  magpie: { name: "移动云盘灵犀", icon: ICON, maxConcurrency: 2 },
  scripts: { test: "node --test", check: "node tools/check.mjs" },
  repository: { type: "git", url: "git+https://github.com/lzp665/magpie-yun139.git" },
}

fs.writeFileSync(path.join(ROOT, "package.json"), JSON.stringify(pkg, null, 2) + "\n", "utf8")
console.log("✓ package.json")
