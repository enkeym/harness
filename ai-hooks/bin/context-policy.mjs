export const contextPolicy = Object.freeze({
  startTokens: 90000,
  maxTokens: 120000,
  maxOutputTokens: 8192,
  opencode: Object.freeze({
    startTokens: 150000,
    maxTokens: 175000,
    keepTokens: 10000,
    resumeEditBudget: 12,
    softReads: 20,
    hardReads: 40,
    stopReads: 60,
    verificationReads: 4,
    toolOutputBytes: 6 * 1024,
    artifactFullOutputBytes: 24 * 1024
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
  "Summarize this conversation for continuation. Keep the open task and its exact next check, the source of any blocker, needed permissions and new user instructions for this task, plus brief evidence for closed results needed by the final reconciliation. Return only the summary, in at most 3000 characters, without tools. Refer to files by path; never copy file contents, environment assignments, credentials, tokens or secrets. Do not restate project rules; they are reloaded separately."

export const readHandoffPrompt = () => continuationSummaryPrompt
