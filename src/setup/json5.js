// Zero-dependency JSON5 parser with exact UTF-16 source spans and surgical span editors.
// Never includes raw document excerpts or secret values in error returns.

const MAX_DEPTH = 128
const ID_START = /^[\p{ID_Start}$_]$/u
const ID_CONTINUE = /^[\p{ID_Continue}$_\u200c\u200d]$/u
const SPACE_SEPARATOR = /^\p{Zs}$/u
const HEX_DIGIT = /^[0-9a-fA-F]$/
const DEC_DIGIT = /^[0-9]$/

function isWhitespace(ch) {
  return (
    ch === ' ' ||
    ch === '\t' ||
    ch === '\r' ||
    ch === '\n' ||
    ch === '\v' ||
    ch === '\f' ||
    ch === '\u00a0' ||
    ch === '\ufeff' ||
    ch === '\u2028' ||
    ch === '\u2029' ||
    SPACE_SEPARATOR.test(ch)
  )
}

function isLineTerminator(ch) {
  return ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029'
}

export function parseJson5(source) {
  if (typeof source !== 'string') return { ok: false }
  const len = source.length
  const comments = []
  let pos = 0

  function fail() {
    throw new Error('JSON5_SYNTAX_ERROR')
  }

  function skipTrivia() {
    while (pos < len) {
      const ch = source[pos]
      if (isWhitespace(ch)) {
        pos++
        continue
      }
      if (ch === '/' && source[pos + 1] === '/') {
        const start = pos
        pos += 2
        while (pos < len && !isLineTerminator(source[pos])) pos++
        comments.push({ type: 'line', start, end: pos, text: source.slice(start, pos) })
        continue
      }
      if (ch === '/' && source[pos + 1] === '*') {
        const start = pos
        pos += 2
        let closed = false
        while (pos + 1 < len) {
          if (source[pos] === '*' && source[pos + 1] === '/') {
            pos += 2
            closed = true
            break
          }
          pos++
        }
        if (!closed) fail()
        comments.push({ type: 'block', start, end: pos, text: source.slice(start, pos) })
        continue
      }
      break
    }
  }

  function readHex(count) {
    if (pos + count > len) fail()
    const slice = source.slice(pos, pos + count)
    for (let i = 0; i < count; i++) {
      if (!HEX_DIGIT.test(slice[i])) fail()
    }
    pos += count
    return Number.parseInt(slice, 16)
  }

  function readString() {
    const start = pos
    const quote = source[pos]
    if (quote !== '"' && quote !== "'") fail()
    pos++
    let value = ''

    while (pos < len) {
      const ch = source[pos]
      if (ch === quote) {
        pos++
        return { type: 'string', start, end: pos, value, quote }
      }
      if (ch === '\n' || ch === '\r') fail()
      if (ch === '\\') {
        pos++
        if (pos >= len) fail()
        const esc = source[pos]
        if (esc === '\r') {
          pos++
          if (source[pos] === '\n') pos++
          continue
        }
        if (esc === '\n' || esc === '\u2028' || esc === '\u2029') {
          pos++
          continue
        }
        pos++
        switch (esc) {
          case "'": value += "'"; break
          case '"': value += '"'; break
          case '\\': value += '\\'; break
          case 'b': value += '\b'; break
          case 'f': value += '\f'; break
          case 'n': value += '\n'; break
          case 'r': value += '\r'; break
          case 't': value += '\t'; break
          case 'v': value += '\v'; break
          case '0':
            if (pos < len && DEC_DIGIT.test(source[pos])) fail()
            value += '\0'
            break
          case 'x':
            value += String.fromCharCode(readHex(2))
            break
          case 'u':
            value += String.fromCharCode(readHex(4))
            break
          default:
            if (esc >= '1' && esc <= '9') fail()
            value += esc
            break
        }
        continue
      }
      value += ch
      pos++
    }
    fail()
  }

  function readIdentifierName() {
    const start = pos
    let value = ''
    let first = true

    while (pos < len) {
      let decoded
      if (source[pos] === '\\' && source[pos + 1] === 'u') {
        pos += 2
        decoded = String.fromCharCode(readHex(4))
      } else {
        const cp = source.codePointAt(pos)
        decoded = String.fromCodePoint(cp)
        const ok = first ? ID_START.test(decoded) : ID_CONTINUE.test(decoded)
        if (!ok) break
        pos += decoded.length
        value += decoded
        first = false
        continue
      }

      const ok = first ? ID_START.test(decoded) : ID_CONTINUE.test(decoded)
      if (!ok) fail()
      value += decoded
      first = false
    }

    if (first) fail()
    return { value, start, end: pos }
  }

  function readNumber() {
    const start = pos
    let sign = 1
    if (source[pos] === '+') {
      pos++
    } else if (source[pos] === '-') {
      sign = -1
      pos++
    }
    if (pos >= len) fail()

    if (source.startsWith('Infinity', pos)) {
      pos += 8
      ensureNumberBoundary()
      return { type: 'primitive', start, end: pos, value: sign * Infinity }
    }
    if (source.startsWith('NaN', pos)) {
      pos += 3
      ensureNumberBoundary()
      return { type: 'primitive', start, end: pos, value: NaN }
    }

    if (source[pos] === '0' && (source[pos + 1] === 'x' || source[pos + 1] === 'X')) {
      pos += 2
      const hexStart = pos
      while (pos < len && HEX_DIGIT.test(source[pos])) pos++
      if (pos === hexStart) fail()
      ensureNumberBoundary()
      const raw = Number.parseInt(source.slice(hexStart, pos), 16)
      return { type: 'primitive', start, end: pos, value: sign * raw }
    }

    let hasInt = false
    let hasFrac = false
    if (source[pos] === '0') {
      hasInt = true
      pos++
      if (pos < len && DEC_DIGIT.test(source[pos])) fail()
    } else if (DEC_DIGIT.test(source[pos])) {
      hasInt = true
      while (pos < len && DEC_DIGIT.test(source[pos])) pos++
    }

    if (source[pos] === '.') {
      pos++
      const fracStart = pos
      while (pos < len && DEC_DIGIT.test(source[pos])) pos++
      hasFrac = pos > fracStart
      if (!hasInt && !hasFrac) fail()
    }

    if (!hasInt && !hasFrac) fail()

    if (source[pos] === 'e' || source[pos] === 'E') {
      pos++
      if (source[pos] === '+' || source[pos] === '-') pos++
      const expStart = pos
      while (pos < len && DEC_DIGIT.test(source[pos])) pos++
      if (pos === expStart) fail()
    }

    ensureNumberBoundary()
    const num = Number(source.slice(start, pos))
    if (!Number.isFinite(num)) fail()
    return { type: 'primitive', start, end: pos, value: num }
  }

  function ensureNumberBoundary() {
    if (pos >= len) return
    const cp = source.codePointAt(pos)
    const ch = String.fromCodePoint(cp)
    if (ID_CONTINUE.test(ch) || ch === '.') fail()
  }

  function readObject(depth) {
    if (depth > MAX_DEPTH) fail()
    const start = pos
    pos++ // '{'
    const properties = []
    skipTrivia()

    if (source[pos] === '}') {
      pos++
      return { type: 'object', start, end: pos, properties }
    }

    while (pos < len) {
      skipTrivia()
      if (source[pos] === '}') {
        pos++
        return { type: 'object', start, end: pos, properties }
      }

      let keyNode
      if (source[pos] === '"' || source[pos] === "'") {
        keyNode = readString()
      } else {
        keyNode = readIdentifierName()
      }
      skipTrivia()
      if (source[pos] !== ':') fail()
      pos++
      skipTrivia()
      const value = readValue(depth + 1)
      skipTrivia()

      let commaIndex = -1
      if (source[pos] === ',') {
        commaIndex = pos
        pos++
      }

      properties.push({
        key: keyNode.value,
        keyStart: keyNode.start,
        keyEnd: keyNode.end,
        value,
        start: keyNode.start,
        end: value.end,
        commaIndex,
      })

      skipTrivia()
      if (source[pos] === '}') {
        pos++
        return { type: 'object', start, end: pos, properties }
      }
      if (commaIndex === -1) fail()
    }
    fail()
  }

  function readArray(depth) {
    if (depth > MAX_DEPTH) fail()
    const start = pos
    pos++ // '['
    const elements = []
    skipTrivia()

    if (source[pos] === ']') {
      pos++
      return { type: 'array', start, end: pos, elements }
    }

    while (pos < len) {
      skipTrivia()
      if (source[pos] === ']') {
        pos++
        return { type: 'array', start, end: pos, elements }
      }

      const value = readValue(depth + 1)
      skipTrivia()

      let commaIndex = -1
      if (source[pos] === ',') {
        commaIndex = pos
        pos++
      }

      elements.push({
        value,
        start: value.start,
        end: value.end,
        commaIndex,
      })

      skipTrivia()
      if (source[pos] === ']') {
        pos++
        return { type: 'array', start, end: pos, elements }
      }
      if (commaIndex === -1) fail()
    }
    fail()
  }

  function readValue(depth) {
    if (depth > MAX_DEPTH) fail()
    skipTrivia()
    if (pos >= len) fail()
    const ch = source[pos]

    if (ch === '{') return readObject(depth)
    if (ch === '[') return readArray(depth)
    if (ch === '"' || ch === "'") return readString()
    if (ch === '+' || ch === '-' || ch === '.' || DEC_DIGIT.test(ch)) return readNumber()

    const ident = readIdentifierName()
    if (ident.value === 'true') return { type: 'primitive', start: ident.start, end: ident.end, value: true }
    if (ident.value === 'false') return { type: 'primitive', start: ident.start, end: ident.end, value: false }
    if (ident.value === 'null') return { type: 'primitive', start: ident.start, end: ident.end, value: null }
    if (ident.value === 'Infinity') return { type: 'primitive', start: ident.start, end: ident.end, value: Infinity }
    if (ident.value === 'NaN') return { type: 'primitive', start: ident.start, end: ident.end, value: NaN }
    fail()
  }

  try {
    skipTrivia()
    const value = readValue(0)
    skipTrivia()
    if (pos !== len) fail()
    return { ok: true, value, comments }
  } catch {
    return { ok: false }
  }
}

export function applyTextEdits(source, edits) {
  const ordered = [...edits].sort((a, b) => b.start - a.start || b.end - a.end)
  let out = source
  for (const edit of ordered) {
    out = out.slice(0, edit.start) + edit.text + out.slice(edit.end)
  }
  return out
}

export function insertIntoContainer(source, container, entryText, markerText) {
  const items = container.type === 'object' ? container.properties : container.elements
  const eol = source.includes('\r\n') ? '\r\n' : '\n'
  const isMultiLine = source.slice(container.start, container.end).includes('\n')

  if (isMultiLine) {
    const closePos = container.end - 1
    const closeLineStart = source.lastIndexOf('\n', closePos) + 1
    const beforeClose = source.slice(closeLineStart, closePos)
    const closeAloneOnLine = /^[ \t]*$/.test(beforeClose)
    const closeIndent = beforeClose.match(/^[ \t]*/)[0]

    let itemIndent = closeIndent + '  '
    if (items.length > 0) {
      const last = items[items.length - 1]
      const lastLineStart = source.lastIndexOf('\n', last.start) + 1
      const lastPrefix = source.slice(lastLineStart, last.start)
      if (/^[ \t]*$/.test(lastPrefix)) itemIndent = lastPrefix
    }

    const edits = []
    const hasItems = items.length > 0
    const last = hasItems ? items[items.length - 1] : null
    const useTrailingComma = Boolean(last && last.commaIndex >= 0)

    if (last && last.commaIndex === -1) {
      edits.push({ start: last.end, end: last.end, text: ',' })
    }

    const commaSuffix = useTrailingComma ? ',' : ''
    const lineContent = `${itemIndent}${entryText}${commaSuffix} // ${markerText}`
    if (closeAloneOnLine) {
      edits.push({ start: closeLineStart, end: closeLineStart, text: `${lineContent}${eol}` })
    } else {
      edits.push({ start: closePos, end: closePos, text: `${eol}${lineContent}${eol}${closeIndent}` })
    }

    return applyTextEdits(source, edits)
  }

  // Single-line container: use inline block comment so closing delimiter is never commented out.
  const closePos = container.end - 1
  if (items.length === 0) {
    const insertion = `${entryText} /* ${markerText} */`
    return applyTextEdits(source, [{ start: closePos, end: closePos, text: insertion }])
  }

  const last = items[items.length - 1]
  if (last.commaIndex >= 0) {
    const insertion = ` ${entryText}, /* ${markerText} */`
    return applyTextEdits(source, [{ start: closePos, end: closePos, text: insertion }])
  }

  const insertion = `, ${entryText} /* ${markerText} */`
  return applyTextEdits(source, [{ start: last.end, end: last.end, text: insertion }])
}

export function removeFromContainer(source, container, itemIndex, marker) {
  const items = container.type === 'object' ? container.properties : container.elements
  const item = items[itemIndex]
  const prev = itemIndex > 0 ? items[itemIndex - 1] : null
  const next = itemIndex + 1 < items.length ? items[itemIndex + 1] : null

  const rawEnd = Math.max(
    item.end,
    item.commaIndex >= 0 ? item.commaIndex + 1 : item.end,
    marker ? marker.end : item.end,
  )

  const lineStart = source.lastIndexOf('\n', item.start) + 1
  const prefixOnLine = source.slice(lineStart, item.start)
  const ownLineStart = /^[ \t]*$/.test(prefixOnLine)

  let afterEnd = rawEnd
  while (afterEnd < source.length && (source[afterEnd] === ' ' || source[afterEnd] === '\t')) {
    afterEnd++
  }
  const endsWithCrlf = source.startsWith('\r\n', afterEnd)
  const endsWithLf = !endsWithCrlf && source[afterEnd] === '\n'
  const ownLineEnd = endsWithCrlf || endsWithLf || afterEnd === source.length

  const edits = []

  if (ownLineStart && ownLineEnd) {
    const removeEnd = endsWithCrlf ? afterEnd + 2 : endsWithLf ? afterEnd + 1 : afterEnd
    edits.push({ start: lineStart, end: removeEnd, text: '' })
    if (!next && prev && item.commaIndex === -1 && prev.commaIndex >= 0) {
      edits.push({ start: prev.commaIndex, end: prev.commaIndex + 1, text: '' })
    }
    return applyTextEdits(source, edits)
  }

  // Inline / single-line removal
  if (!next && prev && item.commaIndex === -1 && prev.commaIndex >= 0) {
    const between = source.slice(prev.commaIndex + 1, item.start)
    if (/^[ \t]*$/.test(between)) {
      edits.push({ start: prev.commaIndex, end: rawEnd, text: '' })
    } else {
      edits.push({ start: prev.commaIndex, end: prev.commaIndex + 1, text: '' })
      edits.push({ start: item.start, end: rawEnd, text: '' })
    }
    return applyTextEdits(source, edits)
  }

  if (!next && prev && item.commaIndex >= 0 && prev.commaIndex >= 0) {
    const between = source.slice(prev.commaIndex + 1, item.start)
    const removeStart = /^[ \t]*$/.test(between) ? prev.commaIndex + 1 : item.start
    edits.push({ start: removeStart, end: rawEnd, text: '' })
    return applyTextEdits(source, edits)
  }

  if (next) {
    let removeEnd = rawEnd
    const between = source.slice(rawEnd, next.start)
    if (/^[ \t]+$/.test(between)) removeEnd = next.start
    edits.push({ start: item.start, end: removeEnd, text: '' })
    return applyTextEdits(source, edits)
  }

  // Sole inline element
  edits.push({ start: item.start, end: rawEnd, text: '' })
  return applyTextEdits(source, edits)
}
