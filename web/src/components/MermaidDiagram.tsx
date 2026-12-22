import { Check, Copy, Maximize2, Minimize2, RotateCcw, Workflow, ZoomIn, ZoomOut } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

type MermaidModule = typeof import('mermaid')['default']
let mermaidPromise: Promise<MermaidModule> | undefined
let sequence = 0
let lastConfiguredTheme: 'dark' | 'light' | null = null

function detectTheme(): 'dark' | 'light' {
  return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark'
}

function detectDiagramTitle(source: string): string {
  const first = source
    .split('\n')
    .map(line => line.trim())
    .find(line => line.length > 0 && !line.startsWith('%%'))
    ?.toLowerCase() ?? ''
  if (first.startsWith('flowchart') || first.startsWith('graph')) return 'Mermaid · 流程图'
  if (first.startsWith('sequencediagram')) return 'Mermaid · 时序图'
  if (first.startsWith('statediagram')) return 'Mermaid · 状态图'
  if (first.startsWith('classdiagram')) return 'Mermaid · 类图'
  if (first.startsWith('erdiagram')) return 'Mermaid · ER 图'
  if (first.startsWith('gantt')) return 'Mermaid · 甘特图'
  if (first.startsWith('mindmap')) return 'Mermaid · 思维导图'
  if (first.startsWith('architecture')) return 'Mermaid · 架构图'
  if (first.startsWith('pie')) return 'Mermaid · 饼图'
  return 'Mermaid 图表'
}

function parseRgb(raw?: string | null): [number, number, number] | null {
  if (!raw) return null
  const s = raw.trim().toLowerCase()
  if (!s || s === 'none' || s === 'transparent' || s.startsWith('url(')) return null
  const hex3 = s.match(/^#([0-9a-f]{3})$/)
  if (hex3) {
    const h = hex3[1]
    return [parseInt(h[0] + h[0], 16), parseInt(h[1] + h[1], 16), parseInt(h[2] + h[2], 16)]
  }
  const hex6 = s.match(/^#([0-9a-f]{6})(?:[0-9a-f]{2})?$/)
  if (hex6) {
    const h = hex6[1]
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)]
  }
  const rgb = s.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/)
  if (rgb) return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])]
  return null
}

function rgbLuminance([r, g, b]: [number, number, number]): number {
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255
}

function rgbToHsl([r0, g0, b0]: [number, number, number]): [number, number, number] {
  const r = r0 / 255
  const g = g0 / 255
  const b = b0 / 255
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const l = (max + min) / 2
  if (max === min) return [215, 0, l * 100]
  const d = max - min
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
  let h = 0
  if (max === r) h = (g - b) / d + (g < b ? 6 : 0)
  else if (max === g) h = (b - r) / d + 2
  else h = (r - g) / d + 4
  return [Math.round(h * 60), Math.round(s * 100), Math.round(l * 100)]
}

function getInlineColor(el: Element, prop: 'fill' | 'stroke'): [number, number, number] | null {
  const styleVal = (el as SVGElement).style?.[prop]
  return parseRgb(styleVal) ?? parseRgb(el.getAttribute(prop))
}

function adaptDarkInlineColors(svgEl: SVGSVGElement) {
  // Remap LLM-authored light pastel subgraph fills (e.g. #e3f2fd, #e8f5e9, #fff8e1, #fce4ec)
  // into harmonious deep tinted dark-mode glass layers while preserving semantic hue.
  svgEl.querySelectorAll('g.cluster').forEach(cluster => {
    const rect = cluster.querySelector(':scope > rect') as SVGRectElement | null
    if (!rect) return
    const fillRgb = getInlineColor(rect, 'fill')
    let titleColor = '#b9ccec'
    if (fillRgb && rgbLuminance(fillRgb) > 0.46) {
      const [h, s] = rgbToHsl(fillRgb)
      if (s < 10) {
        rect.style.fill = '#131a27'
        rect.style.stroke = '#344766'
        titleColor = '#cad7ec'
      } else {
        rect.style.fill = `hsl(${h}, ${Math.min(s, 36)}%, 13%)`
        rect.style.stroke = `hsl(${h}, ${Math.min(s, 55)}%, 40%)`
        titleColor = `hsl(${h}, ${Math.min(s, 72)}%, 80%)`
      }
      rect.style.strokeWidth = '1.25px'
      rect.style.strokeDasharray = 'none'
    } else {
      const strokeRgb = getInlineColor(rect, 'stroke')
      if (strokeRgb && rgbLuminance(strokeRgb) < 0.25) {
        rect.style.stroke = '#385075'
      }
    }
    cluster.querySelectorAll(':scope > g.cluster-label text, :scope > g.cluster-label tspan').forEach(t => {
      ;(t as SVGElement).style.fill = titleColor
    })
  })

  // Remap bright pastel node fills & dark text inside nodes
  svgEl.querySelectorAll('g.node').forEach(node => {
    node.querySelectorAll('rect, polygon, circle, ellipse, path').forEach(shape => {
      const fillRgb = getInlineColor(shape, 'fill')
      if (fillRgb && rgbLuminance(fillRgb) > 0.48) {
        const [h, s] = rgbToHsl(fillRgb)
        const sFill = s < 10 ? 18 : Math.min(s, 42)
        const sStroke = s < 10 ? 34 : Math.min(s, 62)
        const hue = s < 10 ? 216 : h
        ;(shape as SVGElement).style.fill = `hsl(${hue}, ${sFill}%, 19%)`
        ;(shape as SVGElement).style.stroke = `hsl(${hue}, ${sStroke}%, 52%)`
      }
      const strokeRgb = getInlineColor(shape, 'stroke')
      if (strokeRgb && rgbLuminance(strokeRgb) < 0.26) {
        ;(shape as SVGElement).style.stroke = '#5377ad'
      }
    })
    node.querySelectorAll('text, tspan').forEach(t => {
      const textRgb = getInlineColor(t, 'fill')
      if (!textRgb || rgbLuminance(textRgb) < 0.55) {
        ;(t as SVGElement).style.fill = '#edf3ff'
      }
    })
  })

  // Brighten overly dark inline edge strokes
  svgEl.querySelectorAll('.edgePath path, .flowchart-link').forEach(edge => {
    const strokeRgb = getInlineColor(edge, 'stroke')
    if (strokeRgb && rgbLuminance(strokeRgb) < 0.28) {
      ;(edge as SVGElement).style.stroke = '#6d8bb8'
    }
  })
}

function themeConfig(mode: 'dark' | 'light') {
  const font = '-apple-system, BlinkMacSystemFont, "PingFang SC", "SF Pro Text", system-ui, sans-serif'
  if (mode === 'light') {
    return {
      theme: 'base' as const,
      themeVariables: {
        darkMode: false,
        background: 'transparent',
        fontFamily: font,
        fontSize: '13.5px',
        primaryColor: '#f3f7ff',
        primaryTextColor: '#162235',
        primaryBorderColor: '#4c82d8',
        secondaryColor: '#eef4fc',
        secondaryTextColor: '#1e2f4a',
        secondaryBorderColor: '#7ea4dc',
        tertiaryColor: '#f8fafd',
        tertiaryTextColor: '#3a4f70',
        tertiaryBorderColor: '#c5d4ea',
        mainBkg: '#f3f7ff',
        nodeBorder: '#4c82d8',
        clusterBkg: '#f7fafe',
        clusterBorder: '#c2d3eb',
        titleColor: '#162235',
        lineColor: '#5c78a3',
        edgeLabelBackground: '#ffffff',
        textColor: '#1e2d45',
        actorBkg: '#f3f7ff',
        actorBorder: '#4c82d8',
        actorTextColor: '#162235',
        actorLineColor: '#91a9cc',
        signalColor: '#4a6896',
        signalTextColor: '#162235',
        labelBoxBkgColor: '#eef4fc',
        labelBoxBorderColor: '#8baede',
        labelTextColor: '#1e2f4a',
        noteBkgColor: '#fff9eb',
        noteBorderColor: '#e2b862',
        noteTextColor: '#3c2e12',
      },
    }
  }
  return {
    theme: 'base' as const,
    themeVariables: {
      darkMode: true,
      background: 'transparent',
      fontFamily: font,
      fontSize: '13.5px',
      primaryColor: '#182234',
      primaryTextColor: '#edf3ff',
      primaryBorderColor: '#4e83d6',
      secondaryColor: '#141d2c',
      secondaryTextColor: '#d9e6fb',
      secondaryBorderColor: '#395784',
      tertiaryColor: '#111826',
      tertiaryTextColor: '#9fb6d8',
      tertiaryBorderColor: '#2d3f5e',
      mainBkg: '#182234',
      nodeBorder: '#4e83d6',
      clusterBkg: '#111724',
      clusterBorder: '#2f4363',
      titleColor: '#f0f5ff',
      lineColor: '#6f8fbe',
      edgeLabelBackground: '#101520',
      textColor: '#e2ecfc',
      actorBkg: '#182234',
      actorBorder: '#4e83d6',
      actorTextColor: '#edf3ff',
      actorLineColor: '#486086',
      signalColor: '#85a4d4',
      signalTextColor: '#e5effe',
      labelBoxBkgColor: '#151e2e',
      labelBoxBorderColor: '#3b5784',
      labelTextColor: '#dce8fc',
      noteBkgColor: '#1d2638',
      noteBorderColor: '#5478b0',
      noteTextColor: '#e4eeff',
    },
  }
}

async function loadRenderer(mode: 'dark' | 'light'): Promise<MermaidModule> {
  mermaidPromise ??= import('mermaid')
    .then(({ default: mermaid }) => mermaid)
    .catch(error => {
      mermaidPromise = undefined
      throw error
    })
  const mermaid = await mermaidPromise
  if (lastConfiguredTheme !== mode) {
    const cfg = themeConfig(mode)
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      suppressErrorRendering: true,
      maxTextSize: 50000,
      maxEdges: 500,
      fontFamily: cfg.themeVariables.fontFamily,
      theme: cfg.theme,
      themeVariables: cfg.themeVariables,
      flowchart: {
        htmlLabels: false,
        curve: 'basis',
        padding: 18,
        nodeSpacing: 44,
        rankSpacing: 50,
        wrappingWidth: 220,
      },
      sequence: {
        mirrorActors: false,
        actorMargin: 56,
        messageMargin: 36,
        boxMargin: 12,
      },
    })
    lastConfiguredTheme = mode
  }
  return mermaid
}

function polishMermaidSvg(svgEl: SVGSVGElement, mode: 'dark' | 'light'): { width?: number; height?: number } {
  const vb = svgEl.getAttribute('viewBox')?.trim().split(/[\s,]+/).map(Number)
  let width: number | undefined
  let height: number | undefined
  if (vb && vb.length === 4 && Number.isFinite(vb[2]) && Number.isFinite(vb[3]) && vb[2] > 0 && vb[3] > 0) {
    width = Math.ceil(vb[2])
    height = Math.ceil(vb[3])
    svgEl.setAttribute('width', String(width))
    svgEl.setAttribute('height', String(height))
    svgEl.style.maxWidth = `${width}px`
  } else {
    const attrW = parseFloat(svgEl.getAttribute('width') || '')
    const attrH = parseFloat(svgEl.getAttribute('height') || '')
    if (Number.isFinite(attrW) && attrW > 0) width = Math.ceil(attrW)
    if (Number.isFinite(attrH) && attrH > 0) height = Math.ceil(attrH)
  }
  svgEl.style.background = 'transparent'

  svgEl.querySelectorAll('g.node rect, g.actor rect').forEach(node => {
    const rect = node as SVGRectElement
    if (!rect.getAttribute('rx')) {
      rect.setAttribute('rx', '10')
      rect.setAttribute('ry', '10')
    }
  })
  svgEl.querySelectorAll('g.cluster rect').forEach(node => {
    const rect = node as SVGRectElement
    rect.setAttribute('rx', '12')
    rect.setAttribute('ry', '12')
  })

  if (mode === 'dark') {
    adaptDarkInlineColors(svgEl)
  }

  const style = document.createElementNS('http://www.w3.org/2000/svg', 'style')
  const strokeSubtle = mode === 'light' ? 'rgba(76, 130, 216, 0.42)' : 'rgba(116, 166, 245, 0.34)'
  const labelBg = mode === 'light' ? 'rgba(255, 255, 255, 0.94)' : 'rgba(13, 18, 28, 0.94)'
  style.textContent = `
    * { filter: none !important; }
    text, tspan { font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "SF Pro Text", system-ui, sans-serif; }
    .node rect, .node polygon, .node circle, .node ellipse, .node path { stroke-width: 1.3px; }
    .cluster rect { stroke-width: 1.15px; stroke: ${strokeSubtle}; }
    .cluster-label text, .cluster-label tspan { font-weight: 600; font-size: 12.5px; letter-spacing: 0.25px; }
    .edgePath .path { stroke-width: 1.45px; }
    .edgeLabel rect { rx: 6; ry: 6; fill: ${labelBg}; }
  `
  svgEl.insertBefore(style, svgEl.firstChild)
  return { width, height }
}

export function MermaidDiagram({ source }: { source: string }) {
  const [themeMode, setThemeMode] = useState<'dark' | 'light'>(detectTheme)
  const [result, setResult] = useState<{
    source: string
    theme: 'dark' | 'light'
    svg?: string
    width?: number
    height?: number
    failed?: boolean
  }>()
  const [zoom, setZoom] = useState(1)
  const [lightboxOpen, setLightboxOpen] = useState(false)
  const [lightboxZoom, setLightboxZoom] = useState(1)
  const [copyState, setCopyState] = useState<'idle' | 'done' | 'failed'>('idle')
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const lightboxBodyRef = useRef<HTMLDivElement>(null)
  const lightboxCloseRef = useRef<HTMLButtonElement>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)

  useEffect(() => () => clearTimeout(copyTimer.current), [])

  useEffect(() => {
    const observer = new MutationObserver(() => {
      const next = detectTheme()
      setThemeMode(prev => (prev === next ? prev : next))
    })
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (!lightboxOpen) return
    const raf = requestAnimationFrame(() => {
      lightboxCloseRef.current?.focus({ preventScroll: true })
    })
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        setLightboxOpen(false)
      }
      if ((event.metaKey || event.ctrlKey) && (event.key === '=' || event.key === '+')) {
        event.preventDefault()
        setLightboxZoom(z => Math.min(3.2, Number((z + 0.2).toFixed(2))))
      }
      if ((event.metaKey || event.ctrlKey) && event.key === '-') {
        event.preventDefault()
        setLightboxZoom(z => Math.max(0.5, Number((z - 0.2).toFixed(2))))
      }
    }
    const body = lightboxBodyRef.current
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.metaKey) {
        event.preventDefault()
        setLightboxZoom(z =>
          Math.min(3.5, Math.max(0.5, Number((z + (event.deltaY < 0 ? 0.15 : -0.15)).toFixed(2)))),
        )
      }
    }
    window.addEventListener('keydown', onKey)
    body?.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      cancelAnimationFrame(raf)
      window.removeEventListener('keydown', onKey)
      body?.removeEventListener('wheel', onWheel)
      if (previousFocusRef.current?.isConnected) {
        previousFocusRef.current.focus({ preventScroll: true })
      }
      previousFocusRef.current = null
    }
  }, [lightboxOpen])

  useEffect(() => {
    let cancelled = false
    const timer = window.setTimeout(async () => {
      let container: HTMLDivElement | undefined
      try {
        if (source.length > 50000) throw new Error('Diagram too large')
        const mermaid = await loadRenderer(themeMode)
        if (cancelled) return
        container = document.createElement('div')
        container.style.cssText = 'position:fixed;left:-100000px;top:0;width:1100px;visibility:hidden;pointer-events:none'
        document.body.append(container)
        const { svg } = await mermaid.render(`workspace-mermaid-${++sequence}`, source, container)
        const template = document.createElement('template')
        template.innerHTML = svg
        const element = template.content.querySelector('svg')
        if (!element) throw new Error('Missing SVG')
        const dims = polishMermaidSvg(element, themeMode)
        const xml = new XMLSerializer().serializeToString(element)
        if (!cancelled) setResult({ source, theme: themeMode, svg: xml, width: dims.width, height: dims.height })
      } catch {
        if (!cancelled) setResult({ source, theme: themeMode, failed: true })
      } finally {
        container?.remove()
      }
    }, 260)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [source, themeMode])

  const current = result?.source === source && result?.theme === themeMode ? result : undefined
  const imgSrc = current?.svg ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(current.svg)}` : undefined
  const title = detectDiagramTitle(source)

  async function handleCopy() {
    clearTimeout(copyTimer.current)
    try {
      await navigator.clipboard.writeText(source)
      setCopyState('done')
    } catch {
      setCopyState('failed')
    }
    copyTimer.current = setTimeout(() => setCopyState('idle'), 2400)
  }

  function openFullscreen() {
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setLightboxZoom(1)
    setLightboxOpen(true)
  }

  const inlineImgStyle =
    zoom === 1
      ? undefined
      : current?.width
        ? {
            width: `${Math.max(120, Math.round(current.width * zoom))}px`,
            maxWidth: 'none',
            maxHeight: 'none',
            height: 'auto',
          }
        : {
            width: `${Math.round(zoom * 100)}%`,
            maxWidth: 'none',
            maxHeight: 'none',
            height: 'auto',
          }

  return (
    <section className="mermaid-diagram" aria-label="Mermaid 图表">
      <header className="mermaid-header">
        <div className="mermaid-title">
          <Workflow size={14} />
          <span>{title}</span>
        </div>
        <div className="mermaid-controls">
          {imgSrc ? (
            <>
              <button
                type="button"
                aria-label="缩小图表"
                title="缩小"
                onClick={() => setZoom(z => Math.max(0.6, Number((z - 0.15).toFixed(2))))}
              >
                <ZoomOut size={14} />
              </button>
              <button
                type="button"
                className="mermaid-zoom-label"
                aria-label="重置缩放"
                title="重置缩放"
                onClick={() => setZoom(1)}
              >
                {Math.round(zoom * 100)}%
              </button>
              <button
                type="button"
                aria-label="放大图表"
                title="放大"
                onClick={() => setZoom(z => Math.min(2.2, Number((z + 0.15).toFixed(2))))}
              >
                <ZoomIn size={14} />
              </button>
              <button
                type="button"
                aria-label="全屏查看图表"
                title="全屏放大查看"
                onClick={openFullscreen}
              >
                <Maximize2 size={14} />
              </button>
            </>
          ) : null}
          <button
            type="button"
            aria-label="复制 Mermaid 源码"
            title={copyState === 'done' ? '已复制' : copyState === 'failed' ? '复制失败' : '复制源码'}
            onClick={() => void handleCopy()}
          >
            {copyState === 'done' ? <Check size={14} /> : <Copy size={14} />}
          </button>
        </div>
      </header>
      {copyState === 'failed' ? (
        <small className="mermaid-copy-error" role="status">
          无法复制 Mermaid 源码，请展开下方源码手动复制。
        </small>
      ) : null}

      {imgSrc ? (
        <>
          <div className="mermaid-preview">
            <img
              className="mermaid-preview-img"
              alt="Mermaid 图表"
              title="点击放大查看完整图表"
              onClick={openFullscreen}
              onError={() => setResult({ source, theme: themeMode, failed: true })}
              src={imgSrc}
              style={inlineImgStyle}
            />
            <button
              type="button"
              className="mermaid-zoom-hint"
              aria-label="全屏查看图表"
              onClick={openFullscreen}
            >
              <Maximize2 size={11} aria-hidden="true" />
              <span>点击放大</span>
            </button>
          </div>
          <details className="mermaid-source">
            <summary>查看 Mermaid 源码</summary>
            <pre><code>{source}</code></pre>
          </details>
        </>
      ) : (
        <div className="mermaid-fallback">
          <small>{current?.failed ? '图表暂无法渲染，显示源码（可能尚未输出完整或语法有误）。' : '正在生成图表…'}</small>
          <pre><code>{source}</code></pre>
        </div>
      )}

      {lightboxOpen && imgSrc
        ? createPortal(
            <div className="mermaid-lightbox" role="dialog" aria-modal="true" aria-label="Mermaid 全屏预览" onClick={() => setLightboxOpen(false)}>
              <div className="mermaid-lightbox-card" onClick={e => e.stopPropagation()}>
                <header className="mermaid-header">
                  <div className="mermaid-title">
                    <Workflow size={14} />
                    <span>{title}</span>
                  </div>
                  <div className="mermaid-controls">
                    <button type="button" aria-label="缩小" onClick={() => setLightboxZoom(z => Math.max(0.5, Number((z - 0.25).toFixed(2))))}>
                      <ZoomOut size={15} />
                    </button>
                    <button
                      type="button"
                      className="mermaid-zoom-label"
                      aria-label="重置缩放"
                      title="重置缩放"
                      onClick={() => setLightboxZoom(1)}
                    >
                      {Math.round(lightboxZoom * 100)}%
                    </button>
                    <button type="button" aria-label="放大" title="放大" onClick={() => setLightboxZoom(z => Math.min(3.5, Number((z + 0.25).toFixed(2))))}>
                      <ZoomIn size={15} />
                    </button>
                    <button type="button" aria-label="重置缩放" title="重置缩放" onClick={() => setLightboxZoom(1)}>
                      <RotateCcw size={14} />
                    </button>
                    <button ref={lightboxCloseRef} type="button" aria-label="关闭全屏" title="关闭全屏（Esc）" onClick={() => setLightboxOpen(false)}>
                      <Minimize2 size={15} />
                    </button>
                  </div>
                </header>
                <div ref={lightboxBodyRef} className="mermaid-lightbox-body">
                  <img
                    alt="Mermaid 图表全屏预览"
                    src={imgSrc}
                    style={
                      lightboxZoom === 1
                        ? { maxWidth: '100%', maxHeight: '100%', width: 'auto', height: 'auto' }
                        : { width: `${Math.round(lightboxZoom * 100)}%`, maxWidth: 'none', height: 'auto' }
                    }
                  />
                </div>
              </div>
            </div>,
            document.body,
          )
        : null}
    </section>
  )
}
