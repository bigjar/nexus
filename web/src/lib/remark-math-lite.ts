/**
 * Lightweight mdast remark plugin + preprocessor that detects LaTeX math in markdown
 * while safely skipping fenced code blocks, inline backticks, escaped delimiters, and currency:
 *   - Display math: `$$...$$` or `\[...\]`
 *   - Inline math:  `$...$` (excluding currency like `$100`) or `\(...\)`
 *
 * `preprocessMathMarkdown` encodes math expressions into CommonMark-safe placeholders
 * before ReactMarkdown parses them (preventing CommonMark from consuming `\[`, `\_`, `\\`, etc.),
 * and `remarkMathLite` restores them into `nexusMath` nodes for KaTeX rendering.
 */

type MdastNode = {
  type: string
  value?: string
  children?: MdastNode[]
  data?: {
    hName?: string
    hProperties?: Record<string, string>
  }
}

const PLACEHOLDER_PREFIX = '\uE000NM'
const PLACEHOLDER_RE = /\uE000NM([DI]):([0-9a-f]+)\uE001/g
const MATH_RE =
  /\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|\\\((.+?)\\\)|(?<!\\)\$(?!\s)((?:\\.|[^$\\\n])+?)(?<!\s)\$/g

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

function encodeMathToken(expr: string, display: boolean): string {
  const bytes = textEncoder.encode(expr)
  let hex = ''
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0')
  }
  return `${PLACEHOLDER_PREFIX}${display ? 'D' : 'I'}:${hex}\uE001`
}

function decodeHexUtf8(hex: string): string {
  if (hex.length % 2 !== 0) return ''
  const bytes = new Uint8Array(hex.length / 2)
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  }
  return textDecoder.decode(bytes)
}

function countPrecedingBackslashes(text: string, index: number): number {
  let count = 0
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i--) count++
  return count
}

function looksLikeCurrency(expr: string, full: string, endIndex: number): boolean {
  const trimmed = expr.trim()
  // Pure number like `$100` or `$12.50` followed by space/punctuation (no math operators)
  if (/^\d+(?:[.,]\d+)?$/.test(trimmed)) {
    const next = full[endIndex]
    if (!next || /[\s,.;:!?，。；：！？)）\]\-/—–]/.test(next)) return true
  }
  // Range or ratio like `$100-$200` or `$50/$100` where closing `$` is immediately followed by a digit
  if (/^\d/.test(trimmed) && /^\d/.test(full[endIndex] || '')) {
    return true
  }
  // Currency followed by Chinese prose before a later `$...$` formula (e.g. `售价$100，公式$x+y=2$`)
  if (/^\d+(?:[.,]\d+)?[万千百亿kKmMbB]?[，。；：！？、]/.test(trimmed)) {
    return true
  }
  return false
}

function makeMathNode(expr: string, isDisplay: boolean): MdastNode {
  return {
    type: 'nexusMath',
    data: {
      hName: isDisplay ? 'div' : 'span',
      hProperties: {
        className: isDisplay ? 'nexus-math-display' : 'nexus-math-inline',
        'data-math': expr,
        'data-display': isDisplay ? 'true' : 'false',
      },
    },
  }
}

/**
 * Preprocess markdown before ReactMarkdown so LaTeX delimiters (`\[...\]`, `$$...$$`, `\(...\)`, `$...$`)
 * are protected from CommonMark escaping/emphasis rules while leaving fenced code and inline backticks intact.
 */
export function preprocessMathMarkdown(markdown: string): string {
  if (!markdown || (!markdown.includes('$') && !markdown.includes('\\'))) {
    return markdown
  }

  const len = markdown.length
  let out = ''
  let i = 0
  let atLineStart = true

  while (i < len) {
    // 1. Fenced code block at start of line (including inside blockquotes)
    if (atLineStart) {
      const lineEnd = markdown.indexOf('\n', i)
      const line = lineEnd === -1 ? markdown.slice(i) : markdown.slice(i, lineEnd)
      const fenceMatch = line.match(/^([ \t>]*)([`~]{3,})/)
      if (fenceMatch) {
        const fenceChar = fenceMatch[2][0]
        const fenceLen = fenceMatch[2].length
        // CommonMark: backtick info string cannot contain backticks
        const info = line.slice(fenceMatch[0].length)
        if (fenceChar !== '`' || !info.includes('`')) {
          const closeRe = new RegExp(`^[ \\t>]*${fenceChar}{${fenceLen},}[ \\t]*\\r?$`)
          let pos = lineEnd === -1 ? len : lineEnd + 1
          while (pos < len) {
            const nextEnd = markdown.indexOf('\n', pos)
            const curLine = nextEnd === -1 ? markdown.slice(pos) : markdown.slice(pos, nextEnd)
            pos = nextEnd === -1 ? len : nextEnd + 1
            if (closeRe.test(curLine)) break
          }
          out += markdown.slice(i, pos)
          i = pos
          atLineStart = true
          continue
        }
      }
    }

    const ch = markdown[i]

    if (ch === '\n') {
      out += ch
      i++
      atLineStart = true
      continue
    }

    // Track whether we're still in leading whitespace/blockquote markers
    if (atLineStart && (ch === ' ' || ch === '\t' || ch === '>')) {
      out += ch
      i++
      continue
    }
    atLineStart = false

    // 2. Inline code spans (exact matching run of N backticks)
    if (ch === '`') {
      let ticks = 1
      while (i + ticks < len && markdown[i + ticks] === '`') ticks++
      let search = i + ticks
      let found = -1
      while (search < len) {
        if (markdown[search] === '`') {
          let run = 1
          while (search + run < len && markdown[search + run] === '`') run++
          if (run === ticks) {
            found = search + run
            break
          }
          search += run
        } else {
          search++
        }
      }
      if (found !== -1) {
        out += markdown.slice(i, found)
        i = found
        continue
      }
      out += markdown.slice(i, i + ticks)
      i += ticks
      continue
    }

    // 3. Preserve link destination URLs like `](https://...)` untouched
    if (ch === ']' && markdown[i + 1] === '(') {
      const rest = markdown.slice(i + 2, i + 12)
      if (/^(?:https?:\/\/|mailto:|\/|\.\.?\/)/i.test(rest)) {
        let j = i + 2
        let depth = 1
        while (j < len && depth > 0) {
          const c = markdown[j]
          if (c === '\n' || c === ' ' || c === '\t') break
          if (c === '\\' && j + 1 < len) {
            j += 2
            continue
          }
          if (c === '(') depth++
          else if (c === ')') depth--
          j++
        }
        if (depth === 0) {
          out += markdown.slice(i, j)
          i = j
          continue
        }
      }
    }

    // 4. Backslash escapes & LaTeX \[...\] / \(...\)
    if (ch === '\\' && i + 1 < len) {
      const next = markdown[i + 1]
      if (next === '\\' || next === '$') {
        out += markdown.slice(i, i + 2)
        i += 2
        continue
      }
      if (next === '[') {
        let j = i + 2
        let closeStart = -1
        while (j < len) {
          if (markdown[j] === ']' && countPrecedingBackslashes(markdown, j) % 2 === 1) {
            closeStart = j - 1
            break
          }
          j++
        }
        if (closeStart !== -1) {
          const expr = markdown.slice(i + 2, closeStart).trim()
          if (expr) {
            out += encodeMathToken(expr, true)
            i = closeStart + 2
            continue
          }
        }
      } else if (next === '(') {
        let j = i + 2
        let closeStart = -1
        while (j < len) {
          if (markdown[j] === '\n' && markdown[j + 1] === '\n') break
          if (markdown[j] === ')' && countPrecedingBackslashes(markdown, j) % 2 === 1) {
            closeStart = j - 1
            break
          }
          j++
        }
        if (closeStart !== -1) {
          const expr = markdown.slice(i + 2, closeStart).trim()
          if (expr) {
            out += encodeMathToken(expr, false)
            i = closeStart + 2
            continue
          }
        }
      }
      out += ch
      i++
      continue
    }

    // 5. Display math `$$...$$`
    if (ch === '$' && markdown[i + 1] === '$') {
      let j = i + 2
      let closeIdx = -1
      while (j < len - 1) {
        if (markdown[j] === '$' && markdown[j + 1] === '$' && countPrecedingBackslashes(markdown, j) % 2 === 0) {
          closeIdx = j
          break
        }
        j++
      }
      if (closeIdx !== -1) {
        const expr = markdown.slice(i + 2, closeIdx).trim()
        if (expr) {
          out += encodeMathToken(expr, true)
          i = closeIdx + 2
          continue
        }
      }
      out += '$$'
      i += 2
      continue
    }

    // 6. Inline math `$...$` (single line, no leading/trailing space, skip currency like `$100`)
    if (ch === '$') {
      if (i + 1 < len && !/\s/.test(markdown[i + 1]) && markdown[i + 1] !== '$') {
        let j = i + 1
        let matchedEnd = -1
        while (j < len && markdown[j] !== '\n') {
          if (markdown[j] === '$') {
            if (countPrecedingBackslashes(markdown, j) % 2 === 1) {
              j++
              continue
            }
            if (markdown[j + 1] === '$') break
            if (j > i + 1 && !/\s/.test(markdown[j - 1])) {
              const expr = markdown.slice(i + 1, j)
              if (expr.trim() && !looksLikeCurrency(expr, markdown, j + 1)) {
                matchedEnd = j
              }
            }
            break
          }
          j++
        }
        if (matchedEnd !== -1) {
          const expr = markdown.slice(i + 1, matchedEnd).trim()
          out += encodeMathToken(expr, false)
          i = matchedEnd + 1
          continue
        }
      }
      out += ch
      i++
      continue
    }

    out += ch
    i++
  }

  return out
}

function splitPlaceholders(text: string): MdastNode[] | null {
  PLACEHOLDER_RE.lastIndex = 0
  let match: RegExpExecArray | null
  let last = 0
  const out: MdastNode[] = []

  while ((match = PLACEHOLDER_RE.exec(text)) !== null) {
    const isDisplay = match[1] === 'D'
    const expr = decodeHexUtf8(match[2]).trim()
    if (!expr) continue

    if (match.index > last) {
      out.push({type: 'text', value: text.slice(last, match.index)})
    }
    out.push(makeMathNode(expr, isDisplay))
    last = PLACEHOLDER_RE.lastIndex
  }

  if (out.length === 0) return null
  if (last < text.length) out.push({type: 'text', value: text.slice(last)})
  return out
}

function splitTextWithMath(text: string): MdastNode[] | null {
  MATH_RE.lastIndex = 0
  let match: RegExpExecArray | null
  let last = 0
  const out: MdastNode[] = []

  while ((match = MATH_RE.exec(text)) !== null) {
    const displayExpr = match[1] ?? match[2]
    const inlineExpr = match[3] ?? match[4]
    const expr = (displayExpr ?? inlineExpr ?? '').trim()
    if (!expr) continue

    if (match[4] !== undefined && looksLikeCurrency(expr, text, MATH_RE.lastIndex)) {
      continue
    }

    if (match.index > last) {
      out.push({type: 'text', value: text.slice(last, match.index)})
    }

    out.push(makeMathNode(expr, displayExpr !== undefined))
    last = MATH_RE.lastIndex
  }

  if (out.length === 0) return null
  if (last < text.length) out.push({type: 'text', value: text.slice(last)})
  return out
}

const SKIP_PARENTS = new Set(['code', 'inlineCode', 'link', 'definition', 'html'])

function walk(node: MdastNode, preprocessed: boolean) {
  if (!node.children || SKIP_PARENTS.has(node.type)) return
  const next: MdastNode[] = []
  let changed = false

  for (const child of node.children) {
    if (child.type === 'text' && typeof child.value === 'string') {
      if (child.value.includes(PLACEHOLDER_PREFIX)) {
        const parts = splitPlaceholders(child.value)
        if (parts) {
          next.push(...parts)
          changed = true
          continue
        }
      } else if (!preprocessed && (child.value.includes('$') || child.value.includes('\\'))) {
        const parts = splitTextWithMath(child.value)
        if (parts) {
          next.push(...parts)
          changed = true
          continue
        }
      }
    }
    walk(child, preprocessed)
    next.push(child)
  }

  if (changed) node.children = next
}

export function remarkMathLite(options?: {preprocessed?: boolean}) {
  const preprocessed = options?.preprocessed === true
  return (tree: MdastNode) => {
    walk(tree, preprocessed)
  }
}
