import fileSystem from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const REPOSITORY_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..")
const { ICON: iconDataUri } = await import(pathToFileURL(path.join(REPOSITORY_ROOT, "src", "icon.mjs")).href)
const packagePath = path.join(REPOSITORY_ROOT, "package.json")
const packageManifest = JSON.parse(fileSystem.readFileSync(packagePath, "utf8"))

packageManifest.magpie = { ...packageManifest.magpie, icon: iconDataUri }

fileSystem.writeFileSync(packagePath, JSON.stringify(packageManifest, null, 2) + "\n", "utf8")
console.log("✓ package.json")
