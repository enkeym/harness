import fs from "node:fs"

export function readBriefPolicy(client, file = new URL("../brief-routing.json", import.meta.url)) {
  const policy = JSON.parse(fs.readFileSync(file, "utf8"))[client]
  if (client !== "opencode" || typeof policy?.enabled !== "boolean")
    throw new Error(`Invalid brief routing policy: ${client}`)
  return { enabled: policy.enabled }
}

export const planningInstructions = "Planning phase. Read task-brief, project instructions and applicable skills. Preserve the objective, authorization, latest steering, evidence and existing plan path. Investigate only as needed and produce an executable plan with affected contracts, decisions, steps and acceptance checks. Resolve material open questions through the client's interactive question tool, with concrete options and a recommended choice; a Markdown question list is insufficient. Dismissal, silence or a generic continue does not answer them. Wait for answers before dependent implementation or stage=implement, unless the user explicitly delegates those choices. Include the answers and decisions in the plan. Do not implement code. For analysis-only requests, finish with the analysis; do not request implementation."
