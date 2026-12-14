import fs from "node:fs"

export function readBriefPolicy(client, file = new URL("../brief-routing.json", import.meta.url)) {
  const policy = JSON.parse(fs.readFileSync(file, "utf8"))[client]
  if (client !== "opencode" || typeof policy?.enabled !== "boolean")
    throw new Error(`Invalid brief routing policy: ${client}`)
  return { enabled: policy.enabled }
}

export const planningInstructions = "Planning phase. Follow task-brief and project instructions; load only missing or changed applicable instructions. Investigate and edit only the bound plan."
