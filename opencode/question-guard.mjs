const MENU_TOOLS = new Set(["question"])

const FENCE_RE = /^\s*(```|~~~)/
const QUOTE_RE = /^\s*>/
const INLINE_CODE_RE = /`[^`\n]*`/g
const HEADING_RE = /^#{1,6}\s/
const QUESTION_END_RE = /\?[:!\s*_)\]»"'“”\p{Extended_Pictographic}\u{FE0F}\u{200D}]*$/u
const QUESTION_MID_RE = /\?[*_)\]»"'“”]*\s+[\p{Lu}]/u
const OPEN_RE = /(?<![\p{L}\p{N}])(?:открыт\p{L}*\s+(?:[\p{L}\p{N}]+\s+){0,2}вопрос|вопрос\p{L}*\s+(?:[\p{L}\p{N}]+\s+){0,2}открыт|open questions?(?![\p{L}\p{N}])|остал\p{L}*\s+(?:\p{L}+\s+)?вопрос(?:ов|а|ы)(?![\p{L}\p{N}]))/iu
const OPEN_CLOSED_RE = /(?<![\p{L}\p{N}])(?:нет|не остал\p{L}*|закрыл\p{L}*|закрыт\p{L}*|снят\p{L}*|решён|решен\p{L}*|none)(?![\p{L}\p{N}])/iu
const BLOCKED_RE = /(?:delegat\p{L}*|делегирован\p{L}*)[^.]{0,120}(?:blocked|заблокирован\p{L}*|невозможн\p{L}*|недоступн\p{L}*)|(?:blocked|заблокирован\p{L}*)[^.]{0,120}(?:OPENCODE_DEFAULT_MODEL|executor|исполнител\p{L}*)/iu
const TAIL_LINES = 16
const OPEN_PARAS = 2
const QUOTED_RE = /«[^»]*»|„[^“”]*[“”]|"[^"]*"|“[^”]*”/g
const AWAIT_RE = new RegExp('(?<![\\p{L}\\p{N}])(?:'
  + 'как скажете|скажите|скажи слово|напишите|дайте знать|подтвердите'
  + '|дай(?:те)? добро|разреши(?:те)? приступить'
  + '|жду (?:вашего|вашей|ваш|ответа|решения|подтверждения|отмашки|команды|добра|ок)'
  + '|жд[её]м (?:вашего|вашей|ваш|ответа|решения|подтверждения|команды)'
  + '|если (?:согласны|хотите|не против|скажете)'
  + '|если (?:нужно|надо)[^.]*могу'
  + '|если (?:план|подход|вариант|разбор) (?:ок|устраивает|подходит|годится)'
  + '|что (?:дальше|делаем|выбираем|берём|берем)|как (?:дальше|поступим)|с чего начать'
  + '|какой (?:вариант|план|подход) (?:берём|берем|выбираем)'
  + '|решать вам|на ваше усмотрение|выбор за вами'
  + '|let me know|should i|shall i|want me to|do you want|would you like'
  + "|if you(?:'d)? (?:like|want|prefer|agree)"
  + ')(?![\\p{L}\\p{N}])', 'iu')
const OPTIONS_HEAD_RE = /^(?:варианты|на выбор|options)(?![\p{L}\p{N}])|^можно(?! было)\s.+\sили\s/iu
const LIST_ITEM_RE = /^\s*(?:\d+[.)]|[-*•]|[a-zа-я]\))\s+\S/i
const UAC_RE = /(?<![\p{L}\p{N}])uac(?![\p{L}\p{N}])/iu
const MIN_OPTIONS = 2
const HISTORY_LIMIT = 500
const OFFER_RE = new RegExp('(?<![\\p{L}\\p{N}])(?:'
  + 'это (?:разбор|предложения|анализ|план)'
  + '|предлагаю'
  + '|(?:могу|готов\\p{L}*)\\s+(?:выполнить|сделать|взяться|реализовать|исправить|'
  + 'поправить|починить|приступить|начать|убрать|добавить|разнести|покрыть|переписать|обновить)'
  + '|выполнить все пункты'
  + ')(?![\\p{L}\\p{N}])', 'iu')
const NO_CHANGE_RE = /(?<![\p{L}\p{N}])(?:код|файлы|правки|изменения)?\s*не (?:менял|трогал|вносил|правил)(?![\p{L}\p{N}])/iu
const QUESTION_LABEL_RE = /(?<![\p{L}\p{N}])(?:вопрос\p{L}*|questions?)\s*[№#]?\s*\d(?![\p{L}\p{N}])/iu
const PLAN_RE = /(?<![\p{L}\p{N}])(?:план\p{L}*|предложен\p{L}*|оптимизац\p{L}*|улучшен\p{L}*|todo|next steps?|что (?:оптимизировать|улучшить|делать|дальше|исправить|поправить|починить|сделать|переделать))(?![\p{L}\p{N}])/iu
const PLAN_PRIORITY_RE = /^\s*(?:[-*•]\s+)?(?:[PpРр]\d{1,2}|[Qq]\d{1,2}|(?:шаг|этап|фаза|пункт)\s*\d{1,2})(?![\p{L}\p{N}])/iu
const PLAN_ITEM_RE = /^\s*(?:[PpРр]\d{1,2}(?![\p{L}\p{N}])|[Qq]\d{1,2}(?![\p{L}\p{N}])|(?:шаг|этап|фаза|пункт)\s*\d{1,2}(?![\p{L}\p{N}])|\d+[.)]\s+|[-*•]\s+|[a-zа-я]\)\s+)\s*[—–:-]?\s*\S/iu
const DONE_RE = /(?<![\p{L}\p{N}])(?:сделал\p{L}*|сделано|готово|исправил\p{L}*|исправлен\p{L}*|поправил\p{L}*|поправлен\p{L}*|добавил\p{L}*|добавлен\p{L}*|удалил\p{L}*|удалён\p{L}*|удален\p{L}*|изменил\p{L}*|изменён\p{L}*|изменен\p{L}*|внёс|внесено|внесены|проверил\p{L}*|проверен\p{L}*|прошли|зелён\p{L}*|зелен\p{L}*|закоммитил\p{L}*|запушил\p{L}*|done|fixed|implemented)(?![\p{L}\p{N}])/iu
const ALL_ITEMS = "The reply offers several fixes or steps: put «Выполнить все пункты» first in options as the "
  + "recommended one, it applies every listed item in order, and keep the narrower options after it."

export const REASON = "The reply ends with a question to the user or waits for their decision in text. "
  + "core.md rule: a question goes only through the question tool, choices in options, "
  + "the recommended one first. Ask it now through the question tool. A rhetorical question "
  + "that expects no answer — rewrite the ending without it. An offer of more work or a wait "
  + "for the user's action — an option in the menu, or drop it."

function proseLines(text) {
  const out = []
  let fenced = false
  let para = 0
  for (const line of String(text).split("\n")) {
    if (FENCE_RE.test(line)) {
      fenced = !fenced
      para++
      continue
    }
    if (fenced) continue
    if (!line.trim() || QUOTE_RE.test(line)) {
      para++
      continue
    }
    const prose = line.replace(INLINE_CODE_RE, "").trim()
    if (prose && !HEADING_RE.test(prose)) out.push({ text: prose, para })
  }
  return out
}

const asks = (line) => QUESTION_END_RE.test(line)
  || QUESTION_MID_RE.test(line)
  || (!UAC_RE.test(line) && AWAIT_RE.test(line.replace(QUOTED_RE, "")))
  || OPTIONS_HEAD_RE.test(line)

const tail = (lines) => lines.slice(-TAIL_LINES)
const proseOf = (line) => line.text.replace(QUOTED_RE, "")

function offerHit(lines) {
  return lines.find((line) => OFFER_RE.test(proseOf(line))) ?? null
}

function planHit(lines) {
  if (lines.some((line) => DONE_RE.test(proseOf(line)))) return null
  const items = lines
    .map((line, index) => ({ line, index }))
    .filter(({ line }) => PLAN_ITEM_RE.test(line.text))
  if (items.length < MIN_OPTIONS) return null
  const priorities = items.filter(({ line }) => PLAN_PRIORITY_RE.test(line.text))
  if (priorities.length >= MIN_OPTIONS) return priorities[0].line
  const header = lines
    .slice(Math.max(0, items[0].index - 2), items[0].index)
    .find((line) => {
      const prose = proseOf(line).trim()
      return PLAN_RE.test(prose) && (prose.endsWith(":") || prose.split(/\s+/).length <= 8)
    })
  if (header) return header
  return lines.find((line) => NO_CHANGE_RE.test(proseOf(line))) ?? null
}

export function planOffer(text) {
  const lines = proseLines(text)
  if (!lines.length) return null
  return planHit(tail(lines))?.text ?? null
}

export function pendingQuestion(text) {
  const lines = proseLines(text)
  if (!lines.length) return null
  const lastPara = lines[lines.length - 1].para
  const hit = lines.find((line) => line.para === lastPara && asks(line.text))
  if (hit) return hit.text
  const tailLines = tail(lines)
  const tailParas = [...new Set(lines.map((line) => line.para))].slice(-OPEN_PARAS)
  const open = lines.find((line) => {
    const prose = proseOf(line)
    return tailParas.includes(line.para)
      && (OPEN_RE.test(prose) || QUESTION_LABEL_RE.test(prose))
      && !OPEN_CLOSED_RE.test(prose)
  })
  if (open) return open.text
  const blocked = lines.find((line) => tailParas.includes(line.para) && BLOCKED_RE.test(proseOf(line)))
  if (blocked) return blocked.text
  const awaiting = tailLines.find((line) => !UAC_RE.test(line.text) && AWAIT_RE.test(proseOf(line)))
  if (awaiting) return awaiting.text
  const offer = offerHit(tailLines)
  if (offer) return offer.text
  const plan = planHit(tailLines)
  if (plan) return plan.text
  let i = lines.length
  while (i > 0 && LIST_ITEM_RE.test(lines[i - 1].text)) i--
  if (lines.length - i >= MIN_OPTIONS && i > 0 && asks(lines[i - 1].text)) return lines[i - 1].text
  return null
}

export function lastTurn(messages) {
  const list = Array.isArray(messages) ? messages : []
  let start = list.length
  for (let i = list.length - 1; i >= 0; i--)
    if (list[i]?.type === "user") {
      start = i
      break
    }
  const human = start < list.length ? list[start].id ?? `index:${start}` : null
  let text = null
  let menu = false
  let tools = false
  for (let i = start + 1; i < list.length; i++) {
    const message = list[i]
    if (message?.type !== "assistant") continue
    const parts = Array.isArray(message.content) ? message.content : []
    for (const part of parts) {
      if (part?.type !== "tool") continue
      tools = true
      if (MENU_TOOLS.has(part.name)) menu = true
    }
    const texts = parts.filter((part) => part?.type === "text" && typeof part.text === "string" && part.text.trim())
    if (texts.length) text = texts[texts.length - 1].text
  }
  const first = start >= list.length || !list.slice(0, start).some((message) => message?.type === "assistant")
  return { human, text, menu, tools, first }
}

export async function registerQuestionGuard(context) {
  const guarded = new Map()
  const check = async (sessionID, source) => {
    if (!sessionID) return null
    if (source?.parentID) return null
    const messages = await context.session.context({ sessionID })
    const { human, text, menu, tools, first } = lastTurn(messages)
    if (human === null || guarded.get(sessionID) === human) return null
    if (menu || !text) return null
    if (first && !tools && proseLines(text).length === 1) return null
    const line = pendingQuestion(text)
    if (!line) return null
    guarded.set(sessionID, human)
    if (guarded.size > HISTORY_LIMIT) guarded.delete(guarded.keys().next().value)
    const notice = `${REASON}${planOffer(text) ? ` ${ALL_ITEMS}` : ""} Triggered by the line: «${line.slice(0, 200)}».`
    try {
      await context.session.synthetic({ sessionID, text: notice })
    } catch (error) {
      guarded.delete(sessionID)
      throw error
    }
    return line
  }
  return { check }
}
