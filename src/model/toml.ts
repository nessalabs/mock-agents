export type TomlValue = string | number | boolean | TomlValue[] | TomlTable
export interface TomlTable {
  [key: string]: TomlValue
}

const BARE_KEY = /[A-Za-z0-9_-]/
const ESCAPES: Readonly<Record<string, string>> = { b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", e: "\x1b", '"': '"', "\\": "\\" }
const HEX: Readonly<Record<string, number>> = { x: 2, u: 4, U: 8 }

function table(): TomlTable {
  return Object.create(null) as TomlTable
}

function put(into: TomlTable, key: string, value: TomlValue): void {
  Object.defineProperty(into, key, { value, enumerable: true, writable: true, configurable: true })
}

function isTable(value: TomlValue | undefined): value is TomlTable {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function ownTable(into: TomlTable, key: string): TomlTable {
  if (!Object.hasOwn(into, key)) put(into, key, table())
  const value = into[key]
  if (!isTable(value)) throw new Error(`config.toml: ${key} is not a table`)
  return value
}

export function parseToml(text: string): TomlTable {
  let at = 0
  const fail = (what: string): never => {
    throw new Error(`config.toml: ${what} on line ${text.slice(0, at).split("\n").length}`)
  }
  const newlineAt = (): number => (text[at] === "\n" ? 1 : text[at] === "\r" && text[at + 1] === "\n" ? 2 : 0)
  const space = (): void => {
    while (text[at] === " " || text[at] === "\t") at += 1
  }
  const comment = (): void => {
    if (text[at] !== "#") return
    while (at < text.length && !newlineAt()) at += 1
  }
  const gap = (): void => {
    for (;;) {
      space()
      comment()
      const width = newlineAt()
      if (!width) return
      at += width
    }
  }
  const endOfStatement = (): void => {
    space()
    comment()
    if (at >= text.length) return
    const width = newlineAt()
    if (!width) fail("unexpected text")
    at += width
  }
  const escaped = (): string => {
    const kind = text[at + 1] ?? ""
    const simple = ESCAPES[kind]
    if (simple !== undefined) {
      at += 2
      return simple
    }
    const width = HEX[kind]
    if (width === undefined) return fail("bad escape")
    const digits = text.slice(at + 2, at + 2 + width)
    if (digits.length !== width || !/^[0-9A-Fa-f]+$/.test(digits)) fail("bad escape")
    at += 2 + width
    return String.fromCodePoint(parseInt(digits, 16))
  }
  const lineEndingBackslash = (): boolean => {
    let ahead = at + 1
    while (text[ahead] === " " || text[ahead] === "\t") ahead += 1
    if (text[ahead] !== "\n" && !(text[ahead] === "\r" && text[ahead + 1] === "\n")) return false
    at = ahead
    while (at < text.length && " \t\r\n".includes(text[at] ?? "")) at += 1
    return true
  }
  const basic = (): string => {
    const multi = text.startsWith('"""', at)
    at += multi ? 3 : 1
    if (multi) at += newlineAt()
    let out = ""
    for (;;) {
      if (at >= text.length) fail("unterminated string")
      if (multi ? text.startsWith('"""', at) && text[at + 3] !== '"' : text[at] === '"') {
        at += multi ? 3 : 1
        return out
      }
      if (text[at] === "\\") {
        if (!(multi && lineEndingBackslash())) out += escaped()
        continue
      }
      if (!multi && newlineAt()) fail("unterminated string")
      out += text[at]
      at += 1
    }
  }
  const literal = (): string => {
    const multi = text.startsWith("'''", at)
    const close = multi ? "'''" : "'"
    at += close.length
    if (multi) at += newlineAt()
    let end = text.indexOf(close, at)
    while (multi && end >= 0 && text[end + 3] === "'") end += 1
    if (end < 0) fail("unterminated string")
    const value = text.slice(at, end)
    if (!multi && /[\r\n]/.test(value)) fail("unterminated string")
    at = end + close.length
    return value
  }
  const key = (): string[] => {
    const parts: string[] = []
    for (;;) {
      space()
      if (text[at] === '"') parts.push(basic())
      else if (text[at] === "'") parts.push(literal())
      else {
        const begin = at
        while (at < text.length && BARE_KEY.test(text[at] ?? "")) at += 1
        if (at === begin) fail("expected a key")
        parts.push(text.slice(begin, at))
      }
      space()
      if (text[at] !== ".") return parts
      at += 1
    }
  }
  const assign = (into: TomlTable, keys: string[]): void => {
    space()
    if (text[at] !== "=") fail("expected =")
    at += 1
    let target = into
    for (const part of keys.slice(0, -1)) target = ownTable(target, part)
    const last = keys[keys.length - 1] ?? ""
    if (Object.hasOwn(target, last)) fail(`${keys.join(".")} is defined twice`)
    put(target, last, value())
  }
  const value = (): TomlValue => {
    space()
    const c = text[at]
    if (c === '"') return basic()
    if (c === "'") return literal()
    if (c === "[") {
      at += 1
      const items: TomlValue[] = []
      for (;;) {
        gap()
        if (text[at] === "]") break
        items.push(value())
        gap()
        if (text[at] === ",") at += 1
        else if (text[at] !== "]") fail("expected , or ]")
      }
      at += 1
      return items
    }
    if (c === "{") {
      at += 1
      const inline = table()
      space()
      if (text[at] === "}") {
        at += 1
        return inline
      }
      for (;;) {
        assign(inline, key())
        space()
        if (text[at] === "}") break
        if (text[at] !== ",") fail("expected , or }")
        at += 1
      }
      at += 1
      return inline
    }
    const word = /^[A-Za-z0-9_.+:-]+/.exec(text.slice(at))?.[0]
    if (!word) return fail("expected a value")
    at += word.length
    if (word === "true") return true
    if (word === "false") return false
    const number = Number(word.replaceAll("_", ""))
    if (Number.isNaN(number)) fail(`unsupported value ${word}`)
    return number
  }

  const root = table()
  let current = root
  for (;;) {
    gap()
    if (at >= text.length) return root
    if (text[at] === "[") {
      const array = text[at + 1] === "["
      at += array ? 2 : 1
      const parts = key()
      if (!text.startsWith(array ? "]]" : "]", at)) fail("expected ]")
      at += array ? 2 : 1
      current = root
      for (const part of parts.slice(0, -1)) current = ownTable(current, part)
      const last = parts[parts.length - 1] ?? ""
      if (array) {
        if (!Object.hasOwn(current, last)) put(current, last, [])
        const list = current[last]
        if (!Array.isArray(list)) fail(`${parts.join(".")} is not an array of tables`)
        const entry = table()
        ;(list as TomlValue[]).push(entry)
        current = entry
      } else current = ownTable(current, last)
      endOfStatement()
      continue
    }
    assign(current, key())
    endOfStatement()
  }
}

export function tableAt(root: TomlTable, ...path: string[]): TomlTable | undefined {
  let at: TomlValue | undefined = root
  for (const part of path) {
    if (!isTable(at) || !Object.hasOwn(at, part)) return undefined
    at = at[part]
  }
  return isTable(at) ? at : undefined
}
