import fs from "node:fs"
import path from "node:path"
import { createRequire } from "node:module"
import { installTabRouting } from "./playwright-tabs.mjs"
import catalog from "../../mcp/playwright-tools.json" with { type: "json" }

const executable = process.env.PATH.split(path.delimiter)
  .map(dir => path.join(dir, "playwright-mcp"))
  .find(file => fs.existsSync(file))
if (!executable) throw new Error("Playwright MCP executable missing")
const cli = fs.realpathSync(executable)
const manifest = JSON.parse(fs.readFileSync(path.join(path.dirname(cli), "package.json"), "utf8"))
if (manifest.name !== "@playwright/mcp" || !catalog.args.includes(`${manifest.name}@${manifest.version}`))
  throw new Error("Playwright MCP version mismatch")
const require = createRequire(cli)
const { tools } = require("playwright-core/lib/coreBundle")
installTabRouting(tools.BrowserBackend)
process.argv[1] = cli
require(cli)
