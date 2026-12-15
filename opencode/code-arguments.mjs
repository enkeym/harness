const quotes = new Set(['"', "'", "`"])

function stringAt(text, start) {
  const quote = text[start]
  if (!quotes.has(quote)) return null
  let value = ""
  for (let i = start + 1; i < text.length; i++) {
    const ch = text[i]
    if (ch === "\\") {
      const next = text[++i]
      if (next === undefined) return null
      value += next === "n" ? "\n" : next === "r" ? "\r" : next === "t" ? "\t" : next
      continue
    }
    if (quote === "`" && ch === "$" && text[i + 1] === "{") return null
    if (ch === quote) return { value, end: i + 1 }
    value += ch
  }
  return null
}

export function stringValueAt(text, start) {
  while (/\s/.test(text[start] ?? "")) start++
  const literal = stringAt(text, start)
  return literal && text.slice(literal.end).trim() === "" ? literal.value : null
}

export function objectLiteralAfter(text, start) {
  while (/\s/.test(text[start] ?? "")) start++
  if (text[start] !== "{") return null
  const open = start
  let depth = 0
  for (let i = start; i < text.length;) {
    const ch = text[i]
    if (quotes.has(ch)) {
      const literal = stringAt(text, i)
      if (!literal) return null
      i = literal.end
      continue
    }
    if (ch === "{") depth++
    else if (ch === "}" && --depth === 0) return text.slice(open, i + 1)
    i++
  }
  return null
}

export function objectProperties(object) {
  if (!object?.startsWith("{") || !object.endsWith("}")) return null
  const properties = new Map()
  let i = 1
  while (i < object.length - 1) {
    while (i < object.length - 1 && /[\s,]/.test(object[i])) i++
    if (i >= object.length - 1) break
    let key
    if (quotes.has(object[i])) {
      const literal = stringAt(object, i)
      if (!literal) return null
      key = literal.value
      i = literal.end
    } else {
      const match = /^[A-Za-z_$][\w$]*/.exec(object.slice(i))
      if (!match) return null
      key = match[0]
      i += key.length
    }
    while (/\s/.test(object[i] ?? "")) i++
    if (object[i] !== ":") return null
    const valueStart = ++i
    let depth = 0
    while (i < object.length - 1) {
      const ch = object[i]
      if (quotes.has(ch)) {
        const literal = stringAt(object, i)
        if (!literal) return null
        i = literal.end
        continue
      }
      if (ch === "{" || ch === "[" || ch === "(") depth++
      else if (ch === "}" || ch === "]" || ch === ")") {
        if (depth === 0) return null
        depth--
      } else if (ch === "," && depth === 0) break
      i++
    }
    properties.set(key, object.slice(valueStart, i).trim())
    if (object[i] === ",") i++
  }
  return properties
}
