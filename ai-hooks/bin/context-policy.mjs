export const contextPolicy = Object.freeze({
  startTokens: 90000,
  maxTokens: 120000,
  maxOutputTokens: 8192,
  opencode: Object.freeze({
    startTokens: 150000,
    maxTokens: 175000,
    keepTokens: 10000,
    toolOutputBytes: 6 * 1024,
    artifactFullOutputBytes: 24 * 1024,
    researchActionAfter: 8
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
  "Summarize this conversation for continuation. Keep the open task and its exact next check, the source of any blocker, needed permissions and outstanding user instructions for this task. If there is no task plan, retain the command, working directory, checked scope and result or log of completed checks that the next step needs. Do not list a completed check as the next step. Return only the summary, in at most 3000 characters, without tools. Refer to files by path; never copy file contents, environment assignments, credentials, tokens or secrets. Do not restate project rules; they are reloaded separately."

export const readHandoffPrompt = () => continuationSummaryPrompt
