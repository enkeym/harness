import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const tokenKeys = ["GITLAB_TOKEN", "GLAB_TOKEN", "GITLAB_ACCESS_TOKEN"]
export const gitNetworkCommands = new Set(["clone", "fetch", "pull", "push", "ls-remote"])
const askpassScript = [
  "#!/bin/sh",
  'case "$1" in',
  '  *Username*|*Password*)',
  '    case "$AUTOPILOT_GIT_HOST" in',
  '      "") exit 1 ;;',
  "    esac",
  '    case "$1" in',
  '      *"://$AUTOPILOT_GIT_HOST/"*|*"://$AUTOPILOT_GIT_HOST:"*|*"://$AUTOPILOT_GIT_HOST\'"*|*"@$AUTOPILOT_GIT_HOST/"*|*"@$AUTOPILOT_GIT_HOST:"*|*"@$AUTOPILOT_GIT_HOST\'"*) ;;',
  "      *) exit 1 ;;",
  "    esac",
  '    case "$1" in',
  '      *Username*) printf "%s\\n" "$AUTOPILOT_GIT_USERNAME" ;;',
  '      *) printf "%s\\n" "$AUTOPILOT_GIT_TOKEN" ;;',
  "    esac",
  "    ;;",
  "  *) exit 1 ;;",
  "esac",
  ""
].join("\n")

function configuredHost(env) {
  for (const key of ["GANTUS_GIT_REMOTE", "GITLAB_HOST"]) {
    const value = env[key]
    if (typeof value !== "string" || value.length === 0) continue
    if (value.includes("://")) {
      try {
        return new URL(value).hostname
      } catch {
        continue
      }
    }
    const scp = /^[^@\s]+@([A-Za-z0-9.-]+):[^\s]+$/.exec(value)
    if (scp) return scp[1]
    try {
      return new URL("https://" + value).hostname
    } catch {
      continue
    }
  }
  return null
}

/**
 * Add a private askpass helper for the profile GitLab token.
 * Only HTTPS Git reads credentials; the helper refuses prompts for other hosts,
 * and callers always call cleanup while the token is still needed.
 */
export function gitAuthEnvironment(env = process.env, { root = os.tmpdir() } = {}) {
  const token = tokenKeys.map(key => env[key]).find(value => typeof value === "string" && value.length > 0)
  if (!token) return { env, cleanup() {} }
  const directory = fs.mkdtempSync(path.join(root, "autopilot-git-auth-"))
  try {
    fs.chmodSync(directory, 0o700)
    const file = path.join(directory, "askpass.sh")
    fs.writeFileSync(file, askpassScript, { mode: 0o700 })
    const host = configuredHost(env)
    return {
      env: {
        ...env,
        GIT_ASKPASS: file,
        AUTOPILOT_GIT_USERNAME: env.GITLAB_USERNAME ?? "oauth2",
        AUTOPILOT_GIT_TOKEN: token,
        AUTOPILOT_GIT_HOST: host ?? ""
      },
      cleanup: () => fs.rmSync(directory, { recursive: true, force: true })
    }
  } catch (error) {
    fs.rmSync(directory, { recursive: true, force: true })
    throw error
  }
}
