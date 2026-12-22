import katex from 'katex'
import 'katex/dist/katex.min.css'
import Markdown, {defaultUrlTransform, type Components} from 'react-markdown'
import remarkGfm from 'remark-gfm'
import {Children, isValidElement, memo, useContext, useEffect, useMemo, useRef, useState, type ReactNode} from 'react'
import {Check, CodeXml, Copy, File, WrapText} from 'lucide-react'
import {MermaidDiagram} from './MermaidDiagram'
import {FileDeliveryContext} from './FileDelivery'
import {devApi} from '../lib/developer'
import {fileReference} from '../lib/file-reference'
import {highlightCode} from '../lib/code-highlight'
import {preprocessMathMarkdown, remarkMathLite} from '../lib/remark-math-lite'
import '../chat-polish.css'

const FileAnchor: NonNullable<Components['a']> = ({href, children}) => {
  const context = useContext(FileDeliveryContext)
  const reference = href ? fileReference(href) : null
  const label = <FileDeliveryContext.Provider value={null}>{children}</FileDeliveryContext.Provider>
  if (reference && context) {
    const exact = context.files.find(file => file.path === reference.path)
    const matches = reference.path.includes('/') ? [] : context.files.filter(file => file.name === reference.path)
    const resolved = {...reference, path: exact?.path ?? (matches.length === 1 ? matches[0].path : reference.path)}
    const ambiguous = !exact && matches.length > 1
    return (
      <button
        type="button"
        className="inline-file-reference"
        disabled={context.disabled || ambiguous}
        onClick={() => context.open(resolved)}
        title={ambiguous ? '多个交付文件同名，请从交付文件列表打开' : `打开 ${resolved.path}`}
      >
        <File aria-hidden="true" size={14} />
        {label}
      </button>
    )
  }
  if (reference) return <span>{label}</span>
  if (!href) return <span>{label}</span>
  return (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {label}
    </a>
  )
}

const FileCode: NonNullable<Components['code']> = ({children, className}) => {
  const context = useContext(FileDeliveryContext)
  const text = String(children)
  const matches = !className && !text.includes('\n') ? context?.files.filter(file => file.path === text || file.name === text) : []
  const file = matches?.find(file => file.path === text) ?? (matches?.length === 1 ? matches[0] : null)
  const legacy =
    !className &&
    !text.includes('\n') &&
    !matches?.length &&
    /\.(?:pptx?|docx?|xlsx?|pdf|csv|tsv|ipynb|html?|tex|md|txt|py|rs|tsx?|jsx?|json|ya?ml|toml|sh|go|java|c|cpp|h|css|png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i.test(
      text,
    )
      ? fileReference(text)
      : null
  const reference = file ? {path: file.path} : legacy
  return reference && context ? (
    <button
      type="button"
      className="inline-file-reference"
      disabled={context.disabled}
      title={`打开 ${reference.path}`}
      onClick={() => context.open(reference)}
    >
      <code>{children}</code>
    </button>
  ) : (
    <code className={className}>{children}</code>
  )
}

const MathSpan = memo(function MathSpan({expr, display}: {expr: string; display: boolean}) {
  const html = useMemo(() => {
    try {
      return katex.renderToString(expr, {displayMode: display, throwOnError: false, strict: false, trust: false})
    } catch {
      return null
    }
  }, [expr, display])
  if (!html) return display ? <div className="nexus-math-display">{expr}</div> : <span className="nexus-math-inline">{expr}</span>
  return display ? (
    <div className="nexus-math-display" dangerouslySetInnerHTML={{__html: html}} />
  ) : (
    <span className="nexus-math-inline" dangerouslySetInnerHTML={{__html: html}} />
  )
})

const codeLanguageNames = new Map(
  Object.entries({
    bash: 'Bash',
    sh: 'Shell',
    zsh: 'Zsh',
    shell: 'Shell',
    javascript: 'JavaScript',
    js: 'JavaScript',
    jsx: 'JSX',
    typescript: 'TypeScript',
    ts: 'TypeScript',
    tsx: 'TSX',
    python: 'Python',
    py: 'Python',
    rust: 'Rust',
    rs: 'Rust',
    swift: 'Swift',
    go: 'Go',
    java: 'Java',
    sql: 'SQL',
    yaml: 'YAML',
    yml: 'YAML',
    json: 'JSON',
    xml: 'XML',
    html: 'HTML',
    css: 'CSS',
    c: 'C',
    cpp: 'C++',
    text: '纯文本',
  }),
)

function ChatCodeBlock({language, source}: {language?: string; source: string}) {
  const [wrap, setWrap] = useState(false)
  const [copy, setCopy] = useState<'done' | 'failed' | null>(null)
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(() => () => clearTimeout(timerRef.current), [])

  const tokens = useMemo(() => highlightCode(source, language), [source, language])
  const label = language ? (codeLanguageNames.get(language.toLowerCase()) ?? language) : '代码'

  async function copyCode() {
    clearTimeout(timerRef.current)
    try {
      await navigator.clipboard.writeText(source.replace(/\n$/, ''))
      setCopy('done')
    } catch {
      setCopy('failed')
    }
    timerRef.current = setTimeout(() => setCopy(null), 2000)
  }

  return (
    <div className="chat-code-block" data-wrap={wrap}>
      <header>
        <CodeXml size={15} />
        <span>{label}</span>
        <button
          type="button"
          aria-label="代码自动换行"
          title="代码自动换行"
          aria-pressed={wrap}
          onClick={() => setWrap(value => !value)}
        >
          <WrapText size={15} />
        </button>
        <button
          type="button"
          aria-label="复制代码"
          title={copy === 'done' ? '已复制' : '复制代码'}
          onClick={() => void copyCode()}
        >
          {copy === 'done' ? <Check size={15} /> : <Copy size={15} />}
        </button>
      </header>
      <pre>
        <code className={language ? `language-${language}` : undefined}>
          {tokens.map((tok, idx) =>
            tok.cls ? (
              <span key={idx} className={tok.cls}>
                {tok.text}
              </span>
            ) : (
              tok.text
            ),
          )}
        </code>
      </pre>
      {copy === 'failed' ? <small role="status">无法复制代码</small> : null}
    </div>
  )
}

function renderFence(children: ReactNode, document: boolean) {
  const code = Children.toArray(children)[0]
  const element = isValidElement<{className?: string; children?: ReactNode}>(code) ? code : null
  const language = element?.props.className?.match(/(?:^|\s)language-([\w.+#-]+)/)?.[1]
  const rawFull = String(element?.props.children ?? '')
  const raw = rawFull.replace(/\n$/, '')
  if (language === 'mermaid') return <MermaidDiagram source={raw} />
  if (!document) {
    return <ChatCodeBlock language={language} source={rawFull} />
  }
  return (
    <div className="markdown-document-code">
      {language ? <span className="markdown-code-language">{language}</span> : null}
      <pre>{children}</pre>
    </div>
  )
}

type MathElProps = {
  'data-math'?: string
  'data-display'?: string
  className?: string
  children?: ReactNode
}

const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i
const DATA_IMAGE_URL_RE =
  /^data:image\/(?:png|jpe?g|gif|webp|bmp|avif|x-icon|svg\+xml)(?:;charset=[^;,]+)?;base64,[A-Za-z0-9+/=\s]+$/i

function normalizeRelativeImagePath(relative: string, basePath?: string): string | null {
  let rootPrefix = ''
  let baseRel = basePath || ''
  if (baseRel.startsWith('@root/')) {
    const rest = baseRel.slice('@root/'.length)
    const slash = rest.indexOf('/')
    if (slash < 0) {
      rootPrefix = `@root/${rest}`
      baseRel = ''
    } else {
      rootPrefix = `@root/${rest.slice(0, slash)}`
      baseRel = rest.slice(slash + 1)
    }
  }
  const baseDir = baseRel.includes('/') ? baseRel.slice(0, baseRel.lastIndexOf('/')) : ''
  const stack = baseDir ? baseDir.split('/').filter(s => s && s !== '.') : []
  for (const segment of relative.split('/')) {
    if (!segment || segment === '.') continue
    if (segment === '..') {
      if (!stack.length) return null
      stack.pop()
    } else {
      stack.push(segment)
    }
  }
  if (!stack.length) return null
  const joined = stack.join('/')
  return rootPrefix ? `${rootPrefix}/${joined}` : joined
}

function resolveMarkdownImagePath(
  rawSrc: string,
  basePath?: string,
  files?: {path: string; name: string}[],
): string | null {
  const trimmed = rawSrc.trim()
  if (!trimmed) return null
  const stripped = trimmed.split('#')[0].split('?')[0]
  const ref = fileReference(stripped)
  if (!ref || !IMAGE_EXT_RE.test(ref.path)) return null
  const path = ref.path
  if (path.startsWith('/') || path.startsWith('@root/')) return path
  if (basePath) return normalizeRelativeImagePath(path, basePath)
  const normalized = normalizeRelativeImagePath(path)
  if (!normalized) return null
  if (files?.length) {
    const exact = files.find(file => file.path === normalized)
    if (exact) return exact.path
    if (!normalized.includes('/')) {
      const matches = files.filter(file => file.name === normalized)
      if (matches.length === 1) return matches[0].path
    }
  }
  return normalized
}

const FileImage: NonNullable<Components['img']> = ({src, alt, title}) => {
  const context = useContext(FileDeliveryContext)
  const raw = typeof src === 'string' ? src.trim() : ''
  const isDirect = /^https?:\/\//i.test(raw) || DATA_IMAGE_URL_RE.test(raw)
  const resolvedPath = useMemo(
    () =>
      !raw || isDirect || !context?.scope
        ? null
        : resolveMarkdownImagePath(raw, context.basePath, context.files),
    [raw, isDirect, context?.scope, context?.basePath, context?.files],
  )
  const projectId = context?.scope?.projectId
  const threadId = context?.scope?.threadId ?? null
  const [state, setState] = useState<{path: string; url: string | null; failed: boolean}>({
    path: '',
    url: null,
    failed: false,
  })

  useEffect(() => {
    if (!resolvedPath || !projectId) return
    let active = true
    let objectUrl: string | null = null
    const scope = {projectId, threadId}
    setState({path: resolvedPath, url: null, failed: false})
    void (async () => {
      try {
        const target = await devApi(scope, 'file-target', undefined, {path: resolvedPath})
        if (!active) return
        const mime = String(target.mime_type || '')
        if (target.kind !== 'image' && !mime.startsWith('image/')) {
          throw Error('非图片文件')
        }
        const file = await devApi(scope, 'file-download', undefined, {
          path: target.path || resolvedPath,
          version: target.version,
        })
        if (!active) return
        const bytes = Uint8Array.from(atob(file.data), c => c.charCodeAt(0))
        objectUrl = URL.createObjectURL(
          new Blob([bytes], {type: file.mime_type || mime || 'application/octet-stream'}),
        )
        setState({path: resolvedPath, url: objectUrl, failed: false})
      } catch {
        if (active) setState({path: resolvedPath, url: null, failed: true})
      }
    })()
    return () => {
      active = false
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [projectId, threadId, resolvedPath])

  if (!raw) return null
  if (isDirect) {
    return <img src={raw} alt={alt || ''} title={title} loading="lazy" />
  }
  if (!resolvedPath) {
    return alt ? <span className="markdown-image-fallback">{alt}</span> : null
  }
  if (state.path === resolvedPath && state.url) {
    return <img src={state.url} alt={alt || ''} title={title} loading="lazy" />
  }
  if (state.path === resolvedPath && state.failed) {
    return (
      <span className="markdown-image-fallback" role="note">
        {alt || resolvedPath}
      </span>
    )
  }
  return <span className="markdown-image-loading">{alt || '正在加载图片…'}</span>
}

const components: Components = {
  pre: ({children}) => renderFence(children, false),
  a: FileAnchor,
  code: FileCode,
  img: FileImage,
  table: ({children}) => (
    <div className="markdown-table" role="region" aria-label="表格" tabIndex={0}>
      <table>{children}</table>
    </div>
  ),
  span: ({children, ...props}) => {
    const p = props as MathElProps
    if (p['data-math']) return <MathSpan expr={p['data-math']} display={false} />
    return <span {...props}>{children}</span>
  },
  div: ({children, ...props}) => {
    const p = props as MathElProps
    if (p['data-math']) return <MathSpan expr={p['data-math']} display={true} />
    return <div {...props}>{children}</div>
  },
}

const documentComponents: Components = {
  ...components,
  pre: ({children}) => renderFence(children, true),
  table: ({children}) => (
    <div className="markdown-table" role="region" aria-label="表格" tabIndex={0}>
      <table>{children}</table>
    </div>
  ),
}

export const MarkdownMessage = memo(function MarkdownMessage({
  content,
  document = false,
}: {
  content: string
  document?: boolean
}) {
  const fileContext = useContext(FileDeliveryContext)
  const preparedContent = useMemo(() => preprocessMathMarkdown(content), [content])
  return (
    <div className={document ? 'markdown-document' : 'result-text markdown-message'}>
      <Markdown
        remarkPlugins={
          document
            ? [
                [remarkGfm, {singleTilde: false}],
                [remarkMathLite, {preprocessed: true}],
              ]
            : [remarkGfm, [remarkMathLite, {preprocessed: true}]]
        }
        skipHtml
        components={document ? documentComponents : components}
        urlTransform={(href, key) => {
          if (key === 'href' && fileContext && fileReference(href)) return href
          if (key === 'src') {
            const trimmed = href.trim()
            if (DATA_IMAGE_URL_RE.test(trimmed)) return trimmed
            if (
              fileContext?.scope &&
              resolveMarkdownImagePath(trimmed, fileContext.basePath, fileContext.files)
            ) {
              return trimmed
            }
          }
          return defaultUrlTransform(href)
        }}
      >
        {preparedContent}
      </Markdown>
    </div>
  )
})
