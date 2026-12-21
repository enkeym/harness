import handoffRpc from "./handoff-rpc.mjs"
import {
  deepseekCostBreakdownAt,
  isPeakAt,
  nextOffPeakAt
} from "./cost-policy.mjs"
import { OPENCODE_GO_PROVIDER_ID } from "./opencode-go-tuning/tuning.mjs"
import { requestedEffortFor } from "./subagent-profiles.mjs"
import setupRpc from "./setup-offers-rpc.mjs"
import { cycleTheme } from "./theme-cycle.mjs"

const SETUP_RPC_RETRY_MS = [250, 500, 1000, 2000, 4000]

const sessionMessages = (context, sessionID) =>
  context.data?.session?.message?.list?.(sessionID) ??
  context.state?.session?.messages?.(sessionID) ??
  []

const money = (value) => `$${value.toFixed(6)}`
export const costText = (value) =>
  typeof value === "number" && Number.isFinite(value) && value > 0
    ? money(value)
    : ""
export const isPlanModel = (model) =>
  model?.providerID === OPENCODE_GO_PROVIDER_ID
const modelOf = (message) => message.model?.id ?? message.modelID
const moscowTime = (date) =>
  date.toLocaleTimeString("ru-RU", {
    timeZone: "Europe/Moscow",
    hour: "2-digit",
    minute: "2-digit"
  })

function windowSummary(now = new Date()) {
  if (!isPeakAt(now)) return "сейчас непик: тариф вдвое ниже пикового"
  return `сейчас пик: непик с ${moscowTime(nextOffPeakAt(now))} MSK, тариф вдвое ниже`
}

function summarizeCost(messages) {
  const totals = {
    total: 0,
    input: 0,
    cacheRead: 0,
    output: 0,
    native: 0,
    nativeKnown: true,
    priced: 0,
    unpriced: 0
  }
  const groups = new Map()
  for (const message of messages) {
    if (message.role !== "assistant") continue
    if (typeof message.cost === "number" && Number.isFinite(message.cost))
      totals.native += message.cost
    else totals.nativeKnown = false
    const modelId = modelOf(message)
    const key = `${modelId ?? "модель неизвестна"} / ${message.agent ?? "агент неизвестен"}`
    const group = groups.get(key) ?? { messages: 0, priced: 0, total: 0 }
    groups.set(key, group)
    group.messages++
    const breakdown = deepseekCostBreakdownAt(
      modelId,
      {
        input: message.tokens?.input,
        cacheRead: message.tokens?.cache?.read,
        output: message.tokens?.output,
        reasoning: message.tokens?.reasoning
      },
      message.time?.created
    )
    if (!breakdown) {
      totals.unpriced++
      continue
    }
    totals.total += breakdown.total
    totals.input += breakdown.input
    totals.cacheRead += breakdown.cacheRead
    totals.output += breakdown.output
    totals.priced++
    group.priced++
    group.total += breakdown.total
  }
  return { totals, groups }
}

function formatCost({ totals, groups }, now = new Date()) {
  if (!totals.priced)
    return `Нет сообщений с известным тарифом; без тарифа: ${totals.unpriced}.`
  const parts = [
    `Всего ${money(totals.total)}`,
    `input ${money(totals.input)}`,
    `cacheRead ${money(totals.cacheRead)}`,
    `output ${money(totals.output)}`,
    `панель ${totals.nativeKnown ? money(totals.native) : "неизвестно"}`,
    `без тарифа: ${totals.unpriced}`,
    windowSummary(now)
  ]
  for (const [name, group] of groups) {
    const perMessage = group.priced
      ? `${money(group.total / group.priced)} за сообщение`
      : "цена сообщения неизвестна"
    const unpriced = group.messages - group.priced
    parts.push(
      `${name}: ${group.messages} сообщ., ${money(group.total)}, ${perMessage}${unpriced ? `, без тарифа: ${unpriced}` : ""}`
    )
  }
  return parts.join("; ")
}

const activeSubagents = (context, sessionID) =>
  context.data.session
    .list()
    .filter(
      (session) =>
        session.parentID === sessionID &&
        (context.data.session.status(session.id) === "running" ||
          (context.data.job?.list(session.id)?.length ?? 0) > 0)
    )
    .sort((a, b) => (a.time?.created ?? 0) - (b.time?.created ?? 0))

const subagentVariant = (model) =>
  model?.variant && model.variant !== "default" ? model.variant : undefined

export const subagentModelLabel = (session) => {
  const model = session.model ?? {}
  const providerID = model.providerID ?? session.providerID
  const id = model.id ?? model.modelID ?? session.modelID
  const variant = subagentVariant(model)
  const requested = requestedEffortFor(session.agent)
  const base = providerID && id
    ? `${providerID}/${id}${variant ? `#${variant}` : " · вариант по умолчанию"}`
    : "модель уточняется"
  return requested && variant !== requested
    ? `${base} · запрошен ${requested}`
    : base
}

export const subagentMetadata = (context, sessionID) => {
  const session = context.data.session.get(sessionID)
  if (!session?.parentID) return
  const location = session.location
  const model = session.model
  const providerID = model?.providerID ?? session.providerID
  const id = model?.id ?? model?.modelID ?? session.modelID
  const models = context.data.location?.model?.list?.(location) ?? []
  const providers = context.data.location?.provider?.list?.(location) ?? []
  const modelName = model
    ? models.find((item) => item.providerID === providerID && item.id === id)?.name ?? id
    : undefined
  const providerName = model
    ? providers.find((item) => item.id === providerID)?.name ?? providerID
    : undefined
  return {
    model: modelName,
    provider: providerName,
    variant: subagentVariant(model)
  }
}

const cycleSubagent = (context, direction) => {
  const current = context.ui.router.current()
  if (current.type !== "session") return
  const parentID = context.data.session.get(current.sessionID)?.parentID
  const sessions = activeSubagents(context, parentID ?? current.sessionID)
  if (!sessions.length) return
  const index = sessions.findIndex(
    (session) => session.id === current.sessionID
  )
  const next =
    index === -1
      ? sessions[direction > 0 ? 0 : sessions.length - 1]
      : sessions[(index + direction + sessions.length) % sessions.length]
  if (next.id !== current.sessionID)
    context.ui.router.navigate({ type: "session", sessionID: next.id })
}

const cycleHarnessTheme = async (context, direction) => {
  try {
    const name = await cycleTheme({
      direction,
      projectDirectory: context.location?.directory
    })
    if (!name) return
    context.ui?.toast?.show?.({
      title: "Theme",
      message: name,
      variant: "info",
      duration: 1200
    })
  } catch (error) {
    context.ui?.toast?.show?.({
      title: "Theme",
      message: `Не удалось переключить тему: ${error?.message ?? error}`,
      variant: "error",
      duration: 5000
    })
  }
}

export default {
  id: "harness",
  setup: async (context) => {
    context.keymap?.layer?.(() => ({
      mode: "global",
      commands: [
        {
          id: "harness.cost",
          title: "Show session cost",
          group: "Harness",
          slash: { name: "cost" },
          run: async () => {
            const current = context.ui.router.current()
            if (current.type !== "session") {
              context.ui.toast.show({
                title: "Cost",
                message: "Откройте сессию, чтобы увидеть её стоимость.",
                variant: "info"
              })
              return
            }
            const summary = summarizeCost(
              await sessionMessages(context, current.sessionID)
            )
            context.ui.toast.show({
              title: "Cost",
              message: formatCost(summary),
              variant: summary.totals.unpriced ? "warning" : "info",
              duration: 8000
            })
          }
        },
        {
          id: "harness.subagents",
          title: "Subagents",
          group: "Harness",
          slash: { name: "subagents" },
          run: async () => {
            const current = context.ui.router.current()
            if (current.type !== "session") return
            const parentID = context.data.session.get(current.sessionID)?.parentID
            const sessions = activeSubagents(
              context,
              parentID ?? current.sessionID
            )
            if (!sessions.length) {
              context.ui.toast.show({
                title: "Subagents",
                message: "Нет активных субагентов.",
                variant: "info"
              })
              return
            }
            const selected = await context.ui.dialog.select({
              title: "Subagents",
              options: sessions.map((session) => ({
                title: `${session.agent ?? session.id}: ${subagentModelLabel(session)}`,
                value: session.id,
                description: session.id
              }))
            })
            if (selected)
              context.ui.router.navigate({
                type: "session",
                sessionID: selected
              })
          }
        },
        {
          id: "harness.agent.next",
          title: "Next subagent",
          group: "Harness",
          palette: true,
          bind: "alt+[",
          run: () => cycleSubagent(context, 1)
        },
        {
          id: "harness.agent.previous",
          title: "Previous subagent",
          group: "Harness",
          palette: true,
          bind: "alt+]",
          run: () => cycleSubagent(context, -1)
        },
        {
          bind: "alt+х",
          run: () => cycleSubagent(context, 1)
        },
        {
          bind: "alt+ъ",
          run: () => cycleSubagent(context, -1)
        },
        {
          bind: "alt+{",
          run: () => cycleSubagent(context, 1)
        },
        {
          bind: "alt+}",
          run: () => cycleSubagent(context, -1)
        },
        {
          id: "harness.theme.next",
          title: "Next theme",
          group: "Harness",
          palette: true,
          bind: "alt+n",
          run: () => cycleHarnessTheme(context, 1)
        },
        {
          id: "harness.theme.previous",
          title: "Previous theme",
          group: "Harness",
          palette: true,
          bind: "alt+b",
          run: () => cycleHarnessTheme(context, -1)
        },
        {
          bind: "alt+т",
          run: () => cycleHarnessTheme(context, 1)
        },
        {
          bind: "alt+и",
          run: () => cycleHarnessTheme(context, -1)
        }
      ]
    }))
    const stopHandoff = context.client.rpc(handoffRpc).events.on("changed", ({ data }) => {
      const current = context.ui.router.current()
      if (current.type !== "session" || current.sessionID !== data.sessionID) return
      context.ui.toast.show({
        title: "Handoff",
        message: data.message,
        variant: data.status === "error" ? "error" : data.status === "ready" ? "success" : "info"
      })
      if (data.status === "ready" && data.targetID) {
        context.ui.router.navigate({ type: "session", sessionID: data.targetID })
      }
    })
    let disposed = false
    const offerImpactMap = async () => {
      if (!context.ui.dialog?.alert) return
      const location = context.location ?? context.data?.location?.default?.()
      if (!location) return
      for (let attempt = 0; !disposed; attempt++) {
        let offer
        try {
          offer = await context.client.rpc(setupRpc).claimImpactMap({}, { location })
        } catch (error) {
          const retryMs = SETUP_RPC_RETRY_MS[attempt]
          if (disposed || error?.type !== "rpc.unavailable" || retryMs === undefined) return
          await new Promise((resolve) => setTimeout(resolve, retryMs))
          continue
        }
        if (!disposed && offer.impactMap) await context.ui.dialog.alert({
          title: "Карта связей проекта",
          message: "Введите /impact-map, чтобы создать карту скрытых связей проекта."
        })
        return
      }
    }
    const impactMapOffer = offerImpactMap().catch(() => {})
    let offering = false
    const stopOffers = context.data?.on?.("session.execution.succeeded", async ({ data, location }) => {
      const current = context.ui.router.current()
      if (offering || current.type !== "session" || current.sessionID !== data.sessionID ||
          !context.ui.dialog?.select || context.data.session.get(data.sessionID)?.parentID) return

      offering = true
      try {
        await impactMapOffer
        const active = context.ui.router.current()
        if (disposed || active.type !== "session" || active.sessionID !== data.sessionID) return
        const rpc = context.client.rpc(setupRpc)
        const request = { location: location ?? context.location }
        const offer = await rpc.claimModel({}, request).catch(() => null)
        if (!offer || disposed) return
        const { models } = offer
        if (!models.length) return
        const value = await context.ui.dialog.select({
          title: "Модель по умолчанию для субагентов и compaction/handoff",
          options: [
            {
              title: "Модель текущей сессии",
              value: "",
              description: "Фолбек: compaction и /handoff используют модель сессии"
            },
            ...models.map((model) => ({
              ...model,
              description: `${model.value} — субагенты и compaction/handoff`
            }))
          ]
        })
        if (value === undefined || value === null) return
        if (value === "") {
          context.ui.toast.show({
            title: "Модель по умолчанию",
            message: "Оставлена модель текущей сессии: субагенты и compaction/handoff будут использовать её.",
            variant: "info"
          })
          return
        }
        const { saved, applied } = await rpc.saveModel({ value }, request)
        const message = !saved
          ? "Выбранная модель не сохранена: настройка или список моделей изменились."
          : applied
            ? "Модель сохранена и применена."
            : "Модель сохранена. Выполните /reload, чтобы обновить профили."
        context.ui.toast.show({
          title: "Модель по умолчанию",
          message,
          variant: applied ? "success" : "warning"
        })
      } catch {
        context.ui.toast.show({
          title: "Настройка Harness",
          message: "Не удалось проверить или сохранить настройки.",
          variant: "warning"
        })
      } finally {
        offering = false
      }
    })
    return () => {
      disposed = true
      stopOffers?.()
      stopHandoff()
    }
  }
}
