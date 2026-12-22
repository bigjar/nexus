import {goLanguage} from '@codemirror/lang-go'
import {javaLanguage} from '@codemirror/lang-java'
import {javascriptLanguage, jsxLanguage, tsxLanguage, typescriptLanguage} from '@codemirror/lang-javascript'
import {jsonLanguage} from '@codemirror/lang-json'
import {markdownLanguage} from '@codemirror/lang-markdown'
import {pythonLanguage} from '@codemirror/lang-python'
import {rustLanguage} from '@codemirror/lang-rust'
import {yamlLanguage} from '@codemirror/lang-yaml'
import {classHighlighter, highlightTree} from '@lezer/highlight'

export type HighlightToken = {
  text: string
  cls?: string
}

type ParserLike = {
  parse: (input: string) => Parameters<typeof highlightTree>[0]
}

const PARSERS: Record<string, ParserLike> = {
  js: javascriptLanguage.parser,
  javascript: javascriptLanguage.parser,
  mjs: javascriptLanguage.parser,
  cjs: javascriptLanguage.parser,
  jsx: jsxLanguage.parser,
  ts: typescriptLanguage.parser,
  typescript: typescriptLanguage.parser,
  tsx: tsxLanguage.parser,
  py: pythonLanguage.parser,
  python: pythonLanguage.parser,
  rs: rustLanguage.parser,
  rust: rustLanguage.parser,
  go: goLanguage.parser,
  golang: goLanguage.parser,
  java: javaLanguage.parser,
  json: jsonLanguage.parser,
  jsonc: jsonLanguage.parser,
  yaml: yamlLanguage.parser,
  yml: yamlLanguage.parser,
  md: markdownLanguage.parser,
  markdown: markdownLanguage.parser,
}

const FALLBACK_KEYWORDS: Record<string, Set<string>> = {
  shell: new Set([
    'if', 'then', 'else', 'elif', 'fi', 'for', 'in', 'do', 'done', 'while', 'case', 'esac',
    'function', 'return', 'export', 'local', 'readonly', 'set', 'unset', 'shift', 'exit',
    'echo', 'printf', 'cd', 'ls', 'cat', 'grep', 'rg', 'find', 'sed', 'awk', 'curl', 'git',
    'npm', 'npx', 'node', 'python3', 'cargo', 'swift', 'docker', 'kubectl', 'sudo', 'rm', 'cp', 'mv', 'mkdir',
  ]),
  swift: new Set([
    'import', 'struct', 'class', 'enum', 'protocol', 'extension', 'func', 'var', 'let',
    'if', 'else', 'guard', 'switch', 'case', 'default', 'for', 'in', 'while', 'repeat',
    'return', 'throw', 'throws', 'try', 'catch', 'async', 'await', 'public', 'private',
    'internal', 'fileprivate', 'static', 'final', 'mutating', 'override', 'init', 'deinit',
    'self', 'Self', 'true', 'false', 'nil', 'some', 'any', 'where', 'as', 'is',
  ]),
  sql: new Set([
    'SELECT', 'FROM', 'WHERE', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'ON', 'AS',
    'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE', 'CREATE', 'TABLE', 'INDEX',
    'DROP', 'ALTER', 'ORDER', 'BY', 'GROUP', 'HAVING', 'LIMIT', 'OFFSET', 'AND', 'OR',
    'NOT', 'NULL', 'IN', 'IS', 'DISTINCT', 'UNION', 'ALL', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END',
  ]),
  c: new Set([
    'int', 'long', 'short', 'char', 'float', 'double', 'void', 'bool', 'const', 'static',
    'struct', 'enum', 'union', 'typedef', 'sizeof', 'return', 'if', 'else', 'for', 'while',
    'switch', 'case', 'break', 'continue', 'default', 'class', 'namespace', 'template',
    'typename', 'public', 'private', 'protected', 'virtual', 'auto', 'nullptr', 'true', 'false',
  ]),
}

function fallbackFamily(lang: string): keyof typeof FALLBACK_KEYWORDS | null {
  const l = lang.toLowerCase()
  if (['sh', 'bash', 'zsh', 'shell'].includes(l)) return 'shell'
  if (l === 'swift') return 'swift'
  if (l === 'sql') return 'sql'
  if (['c', 'cpp', 'c++', 'cc', 'h', 'hpp', 'objc'].includes(l)) return 'c'
  return null
}

function highlightFallback(code: string, family: keyof typeof FALLBACK_KEYWORDS): HighlightToken[] {
  const keywords = FALLBACK_KEYWORDS[family]
  const commentChar = family === 'shell' ? '#' : family === 'sql' ? '--' : '//'
  const tokens: HighlightToken[] = []
  const re =
    family === 'shell'
      ? /(#[^\n]*)|("(?:\\.|[^"\\])*"|'(?:[^'])*')|(\$[A-Za-z_]\w*|\$\{[^}]+\})|(\b\d+(?:\.\d+)?\b)|(\b[A-Za-z_][A-Za-z0-9_-]*\b)/g
      : family === 'sql'
        ? /(--[^\n]*)|('(?:''|[^'])*')|(\b\d+(?:\.\d+)?\b)|(\b[A-Za-z_]\w*\b)/g
        : /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(@[A-Za-z_]\w*)|(\b\d+(?:\.\d+)?\b)|(\b[A-Za-z_]\w*\b)/g

  let pos = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(code)) !== null) {
    if (m.index > pos) tokens.push({text: code.slice(pos, m.index)})
    const full = m[0]
    let cls: string | undefined
    if (m[1]) {
      cls = 'tok-comment'
    } else if (m[2]) {
      cls = 'tok-string'
    } else if (family === 'shell' && m[3]) {
      cls = 'tok-variableName'
    } else if (family !== 'shell' && family !== 'sql' && m[3]) {
      cls = 'tok-meta'
    } else if ((family === 'sql' ? m[3] : m[4])) {
      cls = 'tok-number'
    } else {
      const check = family === 'sql' ? full.toUpperCase() : full
      if (keywords.has(check)) cls = 'tok-keyword'
      else if (family === 'swift' && /^[A-Z]/.test(full)) cls = 'tok-typeName'
      else if (commentChar && full.startsWith(commentChar)) cls = 'tok-comment'
    }
    tokens.push(cls ? {text: full, cls} : {text: full})
    pos = re.lastIndex
  }
  if (pos < code.length) tokens.push({text: code.slice(pos)})
  return tokens
}

/** Syntax-highlights code using Lezer parsers (zero external runtime) with safe size cap. */
export function highlightCode(code: string, language?: string): HighlightToken[] {
  if (!language || !code || code.length > 40_000) {
    return [{text: code}]
  }
  const normalized = language.trim().toLowerCase()
  const parser = PARSERS[normalized]
  if (parser) {
    try {
      const tree = parser.parse(code)
      const tokens: HighlightToken[] = []
      let pos = 0
      highlightTree(tree, classHighlighter, (from, to, classes) => {
        if (from > pos) tokens.push({text: code.slice(pos, from)})
        tokens.push({text: code.slice(from, to), cls: classes})
        pos = to
      })
      if (pos < code.length) tokens.push({text: code.slice(pos)})
      return tokens
    } catch {
      return [{text: code}]
    }
  }
  const family = fallbackFamily(normalized)
  if (family) {
    return highlightFallback(code, family)
  }
  return [{text: code}]
}
