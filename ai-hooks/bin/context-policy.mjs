export const contextPolicy = Object.freeze({
  startTokens: 90000,
  maxTokens: 120000,
  maxOutputTokens: 8192,
  opencode: Object.freeze({
    startTokens: 150000,
    maxTokens: 175000,
    keepTokens: 10000,
    indexSyncDelayMs: 1000,
    toolOutputBytes: 6 * 1024,
    artifactFullOutputBytes: 24 * 1024,
    researchActionAfter: 2,
    researchStopAfter: 5,
    researchRecoveryLimit: 2
  })
})
export const observationWaitMs = () => {
  const override = Number(process.env.HARNESS_OBSERVATION_WAIT_MS)
  return Number.isFinite(override) && override >= 0 ? override : 20000
}
export const observationTimeoutMs = () => {
  const override = Number(process.env.HARNESS_OBSERVATION_TIMEOUT_MS)
  return Number.isFinite(override) && override > 0 ? override : 300000
}
export const lifecycleMetricsEnabled = () =>
  process.env.HARNESS_LIFECYCLE_METRICS !== "off"

export const continuationSummaryPrompt =
  "Summarize this conversation for continuation. Replace earlier summaries with current state. Keep only the open task, relevant decisions, permissions, outstanding user instructions, verified facts with source anchors, blockers and exact next action. Remove completed steps, finished plans and superseded work state; never copy sections about finished work from earlier summaries. For completed work retain only durable decisions or useful verified outcomes needed for a later request; do not reopen it. Do not infer completion from a successful turn alone. If no task is open, say there is no pending action. Keep needed check command, directory, scope and result or log. Return only the summary, at most 3000 characters, without tools. Do not copy project rules, skill bodies, old summaries, cache references, file contents, logs, environment assignments, credentials or secrets. Rules and current cache references are supplied separately."
