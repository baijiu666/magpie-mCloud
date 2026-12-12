import assert from "node:assert/strict"
import fileSystem from "node:fs"
import operatingSystem from "node:os"
import path from "node:path"
import test from "node:test"

import {
  browserCandidatePaths,
  browserCandidates,
  credentialCandidatesFromPageProbe,
  environmentRecordFromBlock,
  findBrowser,
  isUsableBrowserPath,
  launchArgs,
  launchEnvironment,
  pickDesktopSession,
  startLoginWindow,
} from "../src/cdp-login.mjs"

const USER_DATA_DIRECTORY_PREFIX = "--user-data-dir="

const temporaryLoginProfileOf = (launchArguments) => {
  const profileArgument = launchArguments.find((launchArgument) => launchArgument.startsWith(USER_DATA_DIRECTORY_PREFIX))
  return profileArgument ? profileArgument.slice(USER_DATA_DIRECTORY_PREFIX.length) : ""
}

test("启动参数：独立 profile + 调试端口 + 登录页，且不影响用户日常浏览器", () => {
  const args = launchArgs({ port: 9222, profile: "C:\\tmp\\p", url: "https://yun.139.com/w/#/" })
  assert.ok(args.includes("--remote-debugging-port=9222"))
  assert.ok(args.includes("--remote-allow-origins=*"))
  assert.ok(args.some((launchArgument) => launchArgument.startsWith("--user-data-dir=C:\\tmp\\p")), "必须用独立 profile")
  assert.ok(!args.includes("--disable-blink-features=AutomationControlled"), "不能带会触发 Chrome 不受支持标记横幅的开关")
  assert.ok(args.includes("--exclude-switches=enable-automation"), "必须排除自动化开关")
  assert.ok(!args.includes("--enable-automation"), "不能打开自动化标志")
  assert.ok(args.includes("--no-first-run"))
  assert.ok(args.includes("--no-default-browser-check"))
  assert.equal(args.at(-1), "https://yun.139.com/w/#/", "URL 放最后，Chrome 才当页面打开")
})

test("登录窗口：临时 profile 建在系统临时目录，启动失败后删除", async () => {
  const temporaryRoot = fileSystem.mkdtempSync(path.join(operatingSystem.tmpdir(), "mcloud-login-window-"))
  const browserExecutable = path.join(temporaryRoot, "chrome.exe")
  fileSystem.writeFileSync(browserExecutable, "fake browser")
  let launchedArguments = []
  let profileExistedAtLaunch = false
  try {
    await assert.rejects(
      () =>
        startLoginWindow({
          env: { MCLOUD_BROWSER_EXE: browserExecutable },
          spawnBrowser: (command, commandArguments) => {
            if (command === browserExecutable) {
              launchedArguments = commandArguments
              const profilePath = temporaryLoginProfileOf(commandArguments)
              profileExistedAtLaunch = Boolean(profilePath) && fileSystem.existsSync(profilePath)
            }
            return {
              pid: 4242,
              kill() {},
              on(eventName, eventListener) {
                if (eventName === "exit") setTimeout(eventListener, 10)
              },
            }
          },
        }),
      /浏览器调试端口没起来：浏览器进程已退出/,
    )
    assert.ok(profileExistedAtLaunch, "启动浏览器前必须建好临时 profile")
    const profilePath = temporaryLoginProfileOf(launchedArguments)
    assert.ok(profilePath.startsWith(operatingSystem.tmpdir()), "profile 必须建在系统临时目录")
    await new Promise((resolveTimer) => setTimeout(resolveTimer, 1700))
    assert.equal(fileSystem.existsSync(profilePath), false, "启动失败后必须删除临时 profile")
  } finally {
    fileSystem.rmSync(temporaryRoot, { recursive: true, force: true })
  }
})

test("登录窗口：浏览器进程启动失败时删除临时 profile 并保留错误", async () => {
  const temporaryRoot = fileSystem.mkdtempSync(path.join(operatingSystem.tmpdir(), "mcloud-login-spawn-failure-"))
  const browserExecutable = path.join(temporaryRoot, "chrome.exe")
  fileSystem.writeFileSync(browserExecutable, "fake browser")
  let profilePath = ""
  try {
    await assert.rejects(
      () =>
        startLoginWindow({
          env: { MCLOUD_BROWSER_EXE: browserExecutable },
          spawnBrowser: (command, commandArguments) => {
            profilePath = temporaryLoginProfileOf(commandArguments)
            throw new Error("测试进程启动失败")
          },
        }),
      /测试进程启动失败/,
    )
    assert.ok(profilePath.startsWith(operatingSystem.tmpdir()), "profile 必须建在系统临时目录")
    assert.equal(fileSystem.existsSync(profilePath), false, "启动失败后必须删除临时 profile")
  } finally {
    fileSystem.rmSync(temporaryRoot, { recursive: true, force: true })
  }
})

test("页面探测：JSON 字符串里的 auth 出候选，手机号带分隔符也认", () => {
  const state = JSON.stringify({ auth: { token: "t".repeat(40), accountPhone: "178 1234 4697" } })
  const candidateList = credentialCandidatesFromPageProbe(state)
  assert.equal(candidateList.length, 1)
  assert.equal(candidateList[0].phone, "17812344697")
  const decodedAuthorization = Buffer.from(candidateList[0].authorization.slice(6), "base64").toString("utf8")
  assert.equal(decodedAuthorization, `mobile:17812344697:${"t".repeat(40)}`)
})

test("页面探测：没登录（空 token / 手机号不合法）→ 无候选", () => {
  assert.deepEqual(credentialCandidatesFromPageProbe({ auth: { token: "", accountPhone: "17812344697" } }), [])
  assert.deepEqual(credentialCandidatesFromPageProbe({ auth: { token: "y".repeat(40), accountPhone: "12345" } }), [])
})

test("页面探测：auth 里的 phone / mobile 字段也认", () => {
  for (const phoneKey of ["phone", "mobile"]) {
    const candidateList = credentialCandidatesFromPageProbe({
      auth: { token: "z".repeat(40), [phoneKey]: "17812344697" },
    })
    assert.equal(candidateList.length, 1)
    assert.equal(candidateList[0].phone, "17812344697")
  }
})

test("找浏览器：目录不算浏览器，可执行文件才算", async () => {
  const fsModule = await import("node:fs")
  const osModule = await import("node:os")
  const pathModule = await import("node:path")
  const temporaryDirectory = fsModule.mkdtempSync(pathModule.join(osModule.tmpdir(), "browser-path-"))
  const fakeBrowserFile = pathModule.join(temporaryDirectory, "google-chrome")
  fsModule.writeFileSync(fakeBrowserFile, "#!/bin/sh\n", { mode: 0o755 })
  assert.equal(isUsableBrowserPath(temporaryDirectory), false, "目录不能当浏览器")
  assert.equal(isUsableBrowserPath(fakeBrowserFile), true, "文件本身可以用")
  fsModule.rmSync(temporaryDirectory, { recursive: true, force: true })
})

test("找浏览器：macOS 从 PATH 找 chromium", () => {
  const foundBrowser = findBrowser(
    { PATH: "/opt/homebrew/bin:/usr/local/bin" },
    {
      platform: "darwin",
      homeDirectory: "/Users/user",
      fileExists: (candidatePath) => candidatePath === path.join("/opt/homebrew/bin", "chromium"),
    },
  )
  assert.equal(foundBrowser, path.join("/opt/homebrew/bin", "chromium"))
})

test("找浏览器：Windows 查安装目录里的 Chrome 和 Edge", () => {
  const candidatePaths = browserCandidatePaths({
    platformName: "win32",
    env: {
      ProgramFiles: "C:\\Program Files",
      "ProgramFiles(x86)": "C:\\Program Files (x86)",
      LOCALAPPDATA: "C:\\Users\\user\\AppData\\Local",
      Path: "",
    },
    homeDirectory: "C:\\Users\\user",
    lookup: () => "",
  }).map((candidatePath) => candidatePath.replaceAll("\\", "/"))
  assert.ok(candidatePaths.some((candidatePath) => candidatePath.endsWith("Google/Chrome/Application/chrome.exe")))
  assert.ok(candidatePaths.some((candidatePath) => candidatePath.endsWith("Microsoft/Edge/Application/msedge.exe")))
  assert.ok(candidatePaths.some((candidatePath) => candidatePath.endsWith("360ChromeX/Chrome/Application/360ChromeX.exe")))
  assert.ok(candidatePaths.some((candidatePath) => candidatePath.endsWith("Tencent/QQBrowser/Application/QQBrowser.exe")))
})

test("找浏览器：Windows 注册表路径优先于安装目录", () => {
  const candidateList = browserCandidates({
    platform: "win32",
    env: { LOCALAPPDATA: "C:\\Users\\user\\AppData\\Local", Path: "" },
    homeDirectory: "C:\\Users\\user",
    lookup: (executableName) => (executableName === "QQBrowser.exe" ? "D:\\QQ\\QQBrowser.exe" : ""),
  })
  assert.equal(candidateList[0].path, "D:\\QQ\\QQBrowser.exe")
})

test("找浏览器：macOS 查系统和用户 Applications", () => {
  const candidatePaths = browserCandidatePaths({
    platformName: "darwin",
    env: {},
    homeDirectory: "/Users/user",
  })
  assert.ok(candidatePaths.includes("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"))
  assert.ok(candidatePaths.includes("/Applications/Chromium.app/Contents/MacOS/Chromium"))
  assert.ok(
    candidatePaths.includes(
      path.join("/Users/user", "Applications", "Google Chrome.app", "Contents", "MacOS", "Google Chrome"),
    ),
  )
})

test("找浏览器：Linux 查系统和用户 Flatpak", () => {
  const candidatePaths = browserCandidatePaths({
    platformName: "linux",
    env: {},
    homeDirectory: "/home/user",
  })
  assert.ok(candidatePaths.includes("/var/lib/flatpak/exports/bin/com.google.Chrome"))
  assert.ok(
    candidatePaths.includes(
      path.join("/home/user", ".local", "share", "flatpak", "exports", "bin", "com.google.Chrome"),
    ),
  )
})

test("找浏览器：MCLOUD_BROWSER_EXE 指向不存在的路径就当没有", () => {
  assert.equal(findBrowser({ MCLOUD_BROWSER_EXE: "C:\\没有\\这个.exe" }), "")
})

test("找浏览器：Linux 认已安装的 google-chrome，不看 Windows 路径", () => {
  const foundBrowser = findBrowser(
    {},
    {
      platform: "linux",
      homeDirectory: "/home/user",
      fileExists: (candidatePath) => candidatePath === "/usr/bin/google-chrome",
    },
  )
  assert.equal(foundBrowser, "/usr/bin/google-chrome")
})

test("找浏览器：PATH 里的 google-chrome 也能用", () => {
  const foundBrowser = findBrowser(
    { PATH: "/opt/custom/bin" },
    {
      platform: "linux",
      homeDirectory: "/home/user",
      fileExists: (candidatePath) => candidatePath === path.join("/opt/custom/bin", "google-chrome"),
    },
  )
  assert.equal(foundBrowser, path.join("/opt/custom/bin", "google-chrome"))
})

test("桌面环境：服务没有 DISPLAY 时借用桌面会话", () => {
  const sessionRecord = environmentRecordFromBlock("PATH=/usr/bin\0DISPLAY=:1\0XAUTHORITY=/home/user/.Xauthority\0HOME=/home/user")
  assert.equal(sessionRecord.DISPLAY, ":1")
  assert.equal(sessionRecord.HOME, undefined, "只留下开窗口要用的变量")
  const pickedSession = pickDesktopSession([
    { DISPLAY: ":99" },
    { DISPLAY: ":1", XAUTHORITY: "/home/user/.Xauthority", isDesktopSession: true },
  ])
  assert.equal(pickedSession.DISPLAY, ":1")
  const launchRecord = launchEnvironment({ PATH: "/usr/bin" }, pickedSession)
  assert.equal(launchRecord.DISPLAY, ":1")
  assert.equal(launchRecord.XAUTHORITY, "/home/user/.Xauthority")
  assert.equal(launchEnvironment({ DISPLAY: ":0", PATH: "/usr/bin" }, pickedSession).DISPLAY, ":0", "进程自己有显示器时不改")
})

test("页面探测：三路（Vuex / localStorage / cookie）都能出候选", () => {
  const probeToken = "A".repeat(48)

  const vuexCandidates = credentialCandidatesFromPageProbe({ auth: { token: probeToken, accountPhone: "17812344697" } })
  assert.equal(vuexCandidates.length, 1)
  assert.equal(vuexCandidates[0].phone, "17812344697")

  const localStorageCandidates = credentialCandidatesFromPageProbe({
    ls: [["login_tokenInfo", JSON.stringify({ token: probeToken, account: "17812344697" })]],
  })
  assert.ok(
    localStorageCandidates.some((candidateEntry) => candidateEntry.phone === "17812344697"),
    "localStorage 里的 JSON 也要能配出来",
  )

  const cookieCandidates = credentialCandidatesFromPageProbe({ cookie: `token=${probeToken}; accountPhone=17812344697; other=1` })
  assert.ok(
    cookieCandidates.some((candidateEntry) => candidateEntry.token === probeToken && candidateEntry.phone === "17812344697"),
    "cookie 里要能交叉组合",
  )
})

test("页面探测：垃圾输入不产生候选", () => {
  assert.deepEqual(credentialCandidatesFromPageProbe(""), [])
  assert.deepEqual(credentialCandidatesFromPageProbe("不是 JSON"), [])
  assert.deepEqual(credentialCandidatesFromPageProbe({}), [])
  assert.deepEqual(credentialCandidatesFromPageProbe({ auth: { token: "short", accountPhone: "17812344697" } }), [], "token 太短不算")
  assert.deepEqual(credentialCandidatesFromPageProbe({ cookie: "token=abc" }), [], "没有手机号配不出来")
})

test("页面探测：同一组不重复", () => {
  const probeToken = "B".repeat(40)
  const candidateList = credentialCandidatesFromPageProbe({
    auth: { token: probeToken, accountPhone: "17812344697" },
    cookie: `token=${probeToken}; accountPhone=17812344697`,
  })
  assert.equal(candidateList.length, 1)
})

test("没有浏览器可开 → 明确报错，不静默", async () => {
  const savedBrowserExe = process.env.MCLOUD_BROWSER_EXE
  process.env.MCLOUD_BROWSER_EXE = "C:\\没有\\这个.exe"
  try {
    const browserExe = findBrowser(process.env)
    if (!browserExe) {
      await assert.rejects(() => startLoginWindow(), /没找到 Chrome\/Edge/)
    } else {
      assert.ok(launchArgs({ port: 1, profile: "x" }).length > 3)
    }
  } finally {
    if (savedBrowserExe === undefined) delete process.env.MCLOUD_BROWSER_EXE
    else process.env.MCLOUD_BROWSER_EXE = savedBrowserExe
  }
})
