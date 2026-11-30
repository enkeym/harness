export const researchProfiles = [
  "explore",
  "explore-high",
  "explore-max"
]

export const workerProfiles = [
  "general",
  "general-high",
  "general-max"
]

export const subagentProfiles = [...researchProfiles, ...workerProfiles]

export const profileAliases = {
  "harness-explore-high": "explore-high",
  "harness-explore-max": "explore-max",
  "harness-general-high": "general-high",
  "harness-general-max": "general-max"
}

export const profileEffort = {
  explore: "low",
  general: "low",
  "explore-high": "high",
  "general-high": "high",
  "explore-max": "max",
  "general-max": "max"
}

export const canonicalProfile = (id) => profileAliases[id] ?? id

export const requestedEffortFor = (id) =>
  profileEffort[canonicalProfile(id)] ?? null
