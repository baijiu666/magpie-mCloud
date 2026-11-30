import fileSystem from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

import { CODES, UPSTREAM } from "../src/errors.mjs"

const REPOSITORY_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..")
const readRepositoryFile = (relativePath) => fileSystem.readFileSync(path.join(REPOSITORY_ROOT, relativePath), "utf8")
const repositoryPathExists = (relativePath) => fileSystem.existsSync(path.join(REPOSITORY_ROOT, relativePath))

const LINE_COMMENT_MARK = "/" + "/"
const BLOCK_COMMENT_OPEN = "/" + "*"
const BLOCK_COMMENT_CLOSE = "*" + "/"

let failureCount = 0
const checkPassed = (title) => console.log(`✓ ${title}`)
const checkFailed = (title) => {
  failureCount++
  console.log(`✗ ${title}`)
}

const sourceModuleFiles = fileSystem
  .readdirSync(path.join(REPOSITORY_ROOT, "src"))
  .filter((sourceFileName) => sourceFileName.endsWith(".mjs"))
  .map((sourceFileName) => `src/${sourceFileName}`)

{
  const packageManifest = JSON.parse(readRepositoryFile("package.json"))
  const packagedFiles = packageManifest.files || []
  const unpackagedModules = sourceModuleFiles.filter(
    (modulePath) => !packagedFiles.some((packagedEntry) => packagedEntry === "src/" || packagedEntry === modulePath),
  )
  if (unpackagedModules.length) checkFailed(`package.json.files 没覆盖：${unpackagedModules.join(", ")}`)
  else checkPassed(`打包清单覆盖 src/ 下 ${sourceModuleFiles.length} 个模块`)
  for (const requiredFile of ["index.mjs", "README.md", "LICENSE"]) {
    if (!packagedFiles.includes(requiredFile)) checkFailed(`files 少了 ${requiredFile}`)
  }
}

{
  const packageManifest = JSON.parse(readRepositoryFile("package.json"))
  const { ICON: iconDataUri } = await import(pathToFileURL(path.join(REPOSITORY_ROOT, "src", "icon.mjs")).href)
  if (packageManifest.magpie?.icon !== iconDataUri) {
    checkFailed("package.json 的 magpie.icon 与 src/icon.mjs 不一致：跑 node tools/gen-package.mjs")
  } else checkPassed("插件卡图标与 provider 图标一致")
}

{
  const errorCodeVocabulary = new Set([...Object.values(CODES), ...Object.values(UPSTREAM)])
  const codeOffences = []
  for (const sourceFilePath of ["index.mjs", ...sourceModuleFiles]) {
    const sourceText = readRepositoryFile(sourceFilePath)
    for (const codeReference of sourceText.matchAll(/CODES\.(\w+)/g)) {
      if (!(codeReference[1] in CODES)) codeOffences.push(`${sourceFilePath}: CODES.${codeReference[1]}`)
    }
    for (const literalCode of sourceText.matchAll(/code:\s*["']([a-z_]+)["']/g)) {
      if (!errorCodeVocabulary.has(literalCode[1])) codeOffences.push(`${sourceFilePath}: code "${literalCode[1]}"`)
    }
  }
  if (codeOffences.length) codeOffences.forEach(checkFailed)
  else checkPassed(`错误码全部在词表内（${errorCodeVocabulary.size} 个）`)
}

{
  const scannedFilePaths = ["index.mjs", "README.md", "AGENTS.md", "docs/protocol.md", ...sourceModuleFiles]
  const credentialOffences = []
  for (const scannedFilePath of scannedFilePaths) {
    const scannedText = readRepositoryFile(scannedFilePath)
    if (/Basic\s+[A-Za-z0-9+/]{40,}/.test(scannedText)) credentialOffences.push(`${scannedFilePath}: 看起来写进了真实令牌`)
    if (/eyJ[A-Za-z0-9_-]{20,}\./.test(scannedText)) credentialOffences.push(`${scannedFilePath}: 看起来写进了 JWT`)
    if (/\b1[3-9]\d{9}\b/.test(scannedText) && !/13800|13900|1380013|placeholder/i.test(scannedText)) {
      credentialOffences.push(`${scannedFilePath}: 出现完整手机号`)
    }
  }
  if (credentialOffences.length) credentialOffences.forEach(checkFailed)
  else checkPassed("没有真实凭据 / 完整手机号")
}

{
  const brokenLinks = []
  for (const documentPath of ["README.md", "AGENTS.md", "docs/protocol.md"]) {
    for (const linkMatch of readRepositoryFile(documentPath).matchAll(/\]\(\.\/([^)#]+)\)/g)) {
      if (!repositoryPathExists(linkMatch[1])) brokenLinks.push(`${documentPath}: ./${linkMatch[1]} 不存在`)
    }
  }
  if (brokenLinks.length) brokenLinks.forEach(checkFailed)
  else checkPassed("文档里的相对链接都能打开")
}

{
  const thirdPartySuspects = []
  for (const sourceFilePath of ["index.mjs", ...sourceModuleFiles]) {
    const sourceText = readRepositoryFile(sourceFilePath)
    if (/mcloud-ai-proxy|server\.mjs|sync-upstream|VENDOR|vendored/i.test(sourceText)) thirdPartySuspects.push(sourceFilePath)
  }
  if (thirdPartySuspects.length) {
    thirdPartySuspects.forEach((sourceFilePath) => checkFailed(`${sourceFilePath}: 出现了第三方实现的痕迹（本仓库要求全部自写）`))
  } else checkPassed("没有混入第三方实现")
}

{
  const entryModuleText = readRepositoryFile("index.mjs")
  const foundForbiddenTokens = ["http.createServer", "server.listen", "writeFileSync"].filter((forbiddenToken) =>
    entryModuleText.includes(forbiddenToken),
  )
  if (foundForbiddenTokens.length) {
    foundForbiddenTokens.forEach((forbiddenToken) => checkFailed(`index.mjs 的代码里出现了 ${forbiddenToken}`))
  } else checkPassed("插件不监听端口、不写文件")
}

{
  const codeFilePaths = [
    "index.mjs",
    ...sourceModuleFiles,
    ...fileSystem
      .readdirSync(path.join(REPOSITORY_ROOT, "tools"))
      .filter((toolFileName) => toolFileName.endsWith(".mjs"))
      .map((toolFileName) => `tools/${toolFileName}`),
    ...fileSystem
      .readdirSync(path.join(REPOSITORY_ROOT, "tests"))
      .filter((testFileName) => testFileName.endsWith(".mjs"))
      .map((testFileName) => `tests/${testFileName}`),
    ...fileSystem
      .readdirSync(path.join(REPOSITORY_ROOT, "tests", "helpers"))
      .filter((helperFileName) => helperFileName.endsWith(".mjs"))
      .map((helperFileName) => `tests/helpers/${helperFileName}`),
  ]

  const commentOffences = []
  for (const codeFilePath of codeFilePaths) {
    for (const [lineIndex, sourceLine] of readRepositoryFile(codeFilePath).split("\n").entries()) {
      const lineNumber = lineIndex + 1
      if (/^\s*(\/\/|\/\*|\*)/.test(sourceLine)) {
        commentOffences.push(`${codeFilePath}:${lineNumber} 有注释行`)
        continue
      }
      const strippedLine = sourceLine
        .replace(/[a-zA-Z][a-zA-Z0-9+.-]*:[\\/]{2}/g, "")
        .replace(/\\\//g, "")
      if (strippedLine.includes(LINE_COMMENT_MARK)) commentOffences.push(`${codeFilePath}:${lineNumber} 行尾有行注释`)
      if (strippedLine.includes(BLOCK_COMMENT_OPEN) || strippedLine.includes(BLOCK_COMMENT_CLOSE)) {
        commentOffences.push(`${codeFilePath}:${lineNumber} 有块注释标记`)
      }
    }
  }
  if (commentOffences.length) commentOffences.forEach(checkFailed)
  else checkPassed("代码里没有注释")
}

{
  const shortNamePatterns = [
    /\b(?:const|let|var|function|class)\s+([A-Za-z_$][A-Za-z0-9_$]?)\b/g,
    /\bfunction\s*\(\s*([A-Za-z_$][A-Za-z0-9_$]?)\s*[,)]/g,
    /\(\s*([A-Za-z_$][A-Za-z0-9_$]?)\s*\)\s*=>/g,
    /\bcatch\s*\(\s*([A-Za-z_$][A-Za-z0-9_$]?)\s*\)/g,
  ]
  const scannedPaths = ["index.mjs", ...sourceModuleFiles]
  const shortNameOffences = []
  for (const sourceFilePath of scannedPaths) {
    for (const [lineIndex, sourceLine] of readRepositoryFile(sourceFilePath).split("\n").entries()) {
      for (const shortNamePattern of shortNamePatterns) {
        shortNamePattern.lastIndex = 0
        for (const nameMatch of sourceLine.matchAll(shortNamePattern)) {
          shortNameOffences.push(`${sourceFilePath}:${lineIndex + 1} 用了过短的名称 "${nameMatch[1]}"`)
        }
      }
    }
  }
  if (shortNameOffences.length) shortNameOffences.forEach(checkFailed)
  else checkPassed("变量与函数名都表明用途（无单字母/双字母名）")
}

console.log(failureCount ? `\n${failureCount} 项未通过` : "\n全部通过")
process.exit(failureCount ? 1 : 0)
