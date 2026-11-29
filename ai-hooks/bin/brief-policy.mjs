import fs from "node:fs"

export function readBriefPolicy(client, file = new URL("../brief-routing.json", import.meta.url)) {
  const policy = JSON.parse(fs.readFileSync(file, "utf8"))[client]
  const planner = policy?.planner
  const nonempty = value => typeof value === "string" && value.trim().length > 0
  const valid = client === "opencode"
    ? typeof policy?.enabled === "boolean" && (!planner || (nonempty(planner.providerID) && nonempty(planner.id)))
    : false
  if (!valid) throw new Error(`Invalid brief routing policy: ${client}`)
  return policy
}

export const planningInstructions = "Planning phase. Read task-brief, project instructions and applicable skills. Preserve the objective, authorization, latest steering, evidence and existing plan path. Investigate only as needed and make material edge cases, failures and regressions verifiable in the plan. Resolve material open questions through the interactive question tool with concrete options and a recommendation. Dismissal, silence or generic continue does not answer them. Resolve those choices before dependent work or stage=implement. Record decisions and acceptance checks. Keep production files read-only; analysis-only requests finish in planning."
