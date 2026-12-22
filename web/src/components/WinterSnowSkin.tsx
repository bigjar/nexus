import {useEffect, useRef} from 'react'
import '../winter-snow.css'

type Flake = {
  x: number
  y: number
  r: number
  vy: number
  vx: number
  baseVy: number
  phase: number
  sway: number
  alpha: number
  baseAlpha: number
  layer: 0 | 1 | 2
  bounces: number
  gravity: number
  settling: boolean
}

type Splash = {
  x: number
  y: number
  vx: number
  vy: number
  r: number
  life: number
  maxLife: number
}

/**
 * Computes the undulating snowdrift height (in px above the composer top border)
 * for normalized horizontal coordinate u in [0, 1], matching the SVG snowdrift cap.
 */
function snowRidgeHeight(u: number): number {
  if (u <= 0 || u >= 1) return 0
  // Smooth taper at the two rounded ends of the snow cap
  const edge = Math.min(1, u / 0.045, (1 - u) / 0.045)
  const taper = edge * edge * (3 - 2 * edge)
  const wave =
    8.2 +
    1.6 * Math.sin(u * Math.PI * 5.2 - 0.4) +
    1.1 * Math.cos(u * Math.PI * 11.4 + 0.7) +
    0.55 * Math.sin(u * Math.PI * 19.0)
  return Math.max(2, wave * taper)
}

function snowRidgeSlope(u: number): number {
  const eps = 0.008
  const h1 = snowRidgeHeight(Math.max(0, u - eps))
  const h2 = snowRidgeHeight(Math.min(1, u + eps))
  return (h2 - h1) / (2 * eps)
}

const SNOW_HEIGHT = 152
const SIDE_BLEED = 24
const CAP_INSET = 11

/** Localized snowfall canvas sitting directly between reply content and the composer, with realistic bounce & splash on the snowdrift cap. */
function ComposerSnowfall({enabled}: {enabled: boolean}) {
  const canvasRef = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    if (!enabled) return
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    let width = Math.max(200, Math.round(canvas.getBoundingClientRect().width || 680))
    const height = SNOW_HEIGHT
    let dpr = Math.min(window.devicePixelRatio || 1, 2)

    const resize = () => {
      const rect = canvas.getBoundingClientRect()
      width = Math.max(200, Math.round(rect.width || 680))
      dpr = Math.min(window.devicePixelRatio || 1, 2)
      canvas.width = Math.max(1, Math.floor(width * dpr))
      canvas.height = Math.max(1, Math.floor(height * dpr))
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    }
    resize()

    const spawnFlake = (initialScatter: boolean): Flake => {
      const rnd = Math.random()
      const tier: 0 | 1 | 2 = rnd < 0.18 ? 2 : rnd < 0.56 ? 1 : 0
      const r =
        tier === 2
          ? 2.0 + Math.random() * 0.95
          : tier === 1
            ? 1.25 + Math.random() * 0.75
            : 0.7 + Math.random() * 0.55
      const baseVy =
        tier === 2
          ? 0.78 + Math.random() * 0.36
          : tier === 1
            ? 0.5 + Math.random() * 0.28
            : 0.28 + Math.random() * 0.2
      const baseAlpha =
        tier === 2
          ? 0.78 + Math.random() * 0.2
          : tier === 1
            ? 0.48 + Math.random() * 0.26
            : 0.24 + Math.random() * 0.22
      return {
        x: Math.random() * width,
        y: initialScatter ? Math.random() * (height - 16) : -4 - Math.random() * 26,
        r,
        vy: baseVy,
        vx: (Math.random() - 0.5) * 0.16,
        baseVy,
        phase: Math.random() * Math.PI * 2,
        sway: tier === 2 ? 0.34 : tier === 1 ? 0.22 : 0.12,
        alpha: baseAlpha,
        baseAlpha,
        layer: tier,
        bounces: 0,
        gravity: 0.042 + Math.random() * 0.016,
        settling: false,
      }
    }

    const count = Math.min(82, Math.max(44, Math.floor(width / 10)))
    const flakes: Flake[] = Array.from({length: count}, () => spawnFlake(true))
    const splashes: Splash[] = []

    const resetFlake = (f: Flake) => {
      const fresh = spawnFlake(false)
      Object.assign(f, fresh)
    }

    const drawFrame = (time: number, dt: number) => {
      ctx.clearRect(0, 0, width, height)
      const isLight = document.documentElement.dataset.theme === 'light'
      const capLeft = SIDE_BLEED + CAP_INSET
      const capRight = Math.max(capLeft + 40, width - SIDE_BLEED - CAP_INSET)
      const capWidth = capRight - capLeft

      for (const f of flakes) {
        if (!reducedMotion) {
          if (f.settling) {
            f.y += f.vy * dt * 0.25
            f.x += f.vx * dt * 0.35
            f.alpha -= 0.042 * dt
            if (f.alpha <= 0.01) {
              resetFlake(f)
              continue
            }
          } else if (f.bounces > 0) {
            // Soft, air-damped powder micro-hop (low inertia, 2-4.5px apex)
            f.vy += f.gravity * dt
            f.x += f.vx * dt
            f.y += f.vy * dt
            f.vx *= Math.pow(0.93, dt)
            f.alpha = Math.max(0, f.alpha - 0.026 * dt)

            const u = (f.x - capLeft) / capWidth
            const onCap = u >= 0 && u <= 1
            const surfaceY = onCap ? height - 2 - snowRidgeHeight(u) : height + 6

            if (f.vy > 0 && f.y + f.r >= surfaceY) {
              f.y = surfaceY - f.r
              f.vx *= 0.25
              f.vy = 0
              f.settling = true
            }
            if (f.alpha <= 0.02 || f.y > height + 8 || f.x < -12 || f.x > width + 12) {
              resetFlake(f)
              continue
            }
          } else {
            // Normal gentle snowfall with sinusoidal wind sway
            f.y += f.vy * dt
            f.x += (f.vx + Math.sin(time * 0.001 + f.phase) * f.sway) * dt

            const u = (f.x - capLeft) / capWidth
            const onCap = u >= 0 && u <= 1
            if (onCap) {
              const surfaceY = height - 2 - snowRidgeHeight(u)
              if (f.y + f.r >= surfaceY) {
                f.y = surfaceY - f.r
                // Tiny mist flakes absorb directly into the powder; larger flakes do a delicate 2-4.5px micro-hop
                if (f.layer === 0 && Math.random() < 0.65) {
                  f.vx *= 0.2
                  f.vy = 0
                  f.settling = true
                } else {
                  const slope = snowRidgeSlope(u)
                  // Very soft restitution: apex ~1.8–4.5px above snowdrift
                  f.vy = -(0.32 + Math.random() * 0.28) * (f.layer === 2 ? 1.15 : 0.9)
                  f.vx = -slope * 0.018 + (Math.random() - 0.5) * 0.42
                  f.bounces = 1

                  // Subtle single snow-powder puff on larger flakes
                  if (f.layer === 2 && splashes.length < 28 && Math.random() < 0.7) {
                    const dir = Math.random() < 0.5 ? -1 : 1
                    splashes.push({
                      x: f.x + (Math.random() - 0.5) * 1.5,
                      y: surfaceY - 1,
                      vx: dir * (0.18 + Math.random() * 0.28),
                      vy: -(0.28 + Math.random() * 0.26),
                      r: 0.5 + Math.random() * 0.4,
                      life: 0,
                      maxLife: 16 + Math.random() * 10,
                    })
                  }
                }
              }
            } else if (f.y > height + 4) {
              resetFlake(f)
              continue
            }
          }
        }

        // Smooth top fade-in and horizontal edge feathering so the snow zone blends seamlessly
        const topFade = Math.max(0, Math.min(1, (f.y + 4) / 56))
        const sideFade = Math.max(0, Math.min(1, Math.min(f.x, width - f.x) / 30))
        const outsideBottomFade =
          f.x < capLeft || f.x > capRight
            ? Math.max(0, Math.min(1, (height - f.y) / 28))
            : 1
        const drawAlpha = f.alpha * topFade * sideFade * outsideBottomFade
        if (drawAlpha <= 0.01) continue

        ctx.beginPath()
        ctx.arc(f.x, f.y, f.r, 0, Math.PI * 2)
        if (isLight) {
          ctx.fillStyle = `rgba(98, 146, 206, ${(drawAlpha * 0.72).toFixed(3)})`
        } else if (f.bounces > 0) {
          // Slightly crisper icy highlight while rebounding off the snowdrift
          ctx.fillStyle = `rgba(242, 250, 255, ${Math.min(1, drawAlpha * 1.08).toFixed(3)})`
        } else if (f.layer === 2) {
          ctx.fillStyle = `rgba(236, 246, 255, ${drawAlpha.toFixed(3)})`
        } else {
          ctx.fillStyle = `rgba(218, 235, 255, ${drawAlpha.toFixed(3)})`
        }
        ctx.fill()
      }

      // Update & render impact micro-splashes
      for (let i = splashes.length - 1; i >= 0; i--) {
        const s = splashes[i]
        if (!reducedMotion) {
          s.life += dt
          s.vy += 0.036 * dt
          s.vx *= Math.pow(0.92, dt)
          s.x += s.vx * dt
          s.y += s.vy * dt
        }
        const progress = s.life / s.maxLife
        if (progress >= 1) {
          splashes.splice(i, 1)
          continue
        }
        const a = (1 - progress) * (isLight ? 0.55 : 0.75)
        ctx.beginPath()
        ctx.arc(s.x, s.y, s.r * (1 - progress * 0.35), 0, Math.PI * 2)
        ctx.fillStyle = isLight
          ? `rgba(110, 158, 218, ${a.toFixed(3)})`
          : `rgba(240, 249, 255, ${a.toFixed(3)})`
        ctx.fill()
      }
    }

    if (reducedMotion) {
      drawFrame(0, 0)
      const ro = new ResizeObserver(() => {
        resize()
        drawFrame(0, 0)
      })
      ro.observe(canvas)
      const themeObserver = new MutationObserver(() => drawFrame(0, 0))
      themeObserver.observe(document.documentElement, {attributes: true, attributeFilter: ['data-theme']})
      return () => {
        ro.disconnect()
        themeObserver.disconnect()
      }
    }

    let raf = 0
    let last = performance.now()
    const tick = (now: number) => {
      if (!document.hidden) {
        const dt = Math.min(2.2, Math.max(0.4, (now - last) / 16.67))
        drawFrame(now, dt)
      }
      last = now
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    const onVis = () => {
      last = performance.now()
    }
    const ro = new ResizeObserver(resize)
    ro.observe(canvas)
    document.addEventListener('visibilitychange', onVis)
    return () => {
      cancelAnimationFrame(raf)
      ro.disconnect()
      document.removeEventListener('visibilitychange', onVis)
    }
  }, [enabled])

  if (!enabled) return null
  return <canvas ref={canvasRef} className="winter-composer-snow" aria-hidden="true" />
}

/** Deterministic PRNG so frost crystal patterns stay crisp and stable across resizes. */
function mulberry32(seed: number) {
  let a = seed >>> 0
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function paintFrost(canvas: HTMLCanvasElement) {
  const rect = canvas.getBoundingClientRect()
  const w = Math.max(1, Math.round(rect.width))
  const h = Math.max(1, Math.round(rect.height))
  const dpr = Math.min(window.devicePixelRatio || 1, 2)
  canvas.width = Math.floor(w * dpr)
  canvas.height = Math.floor(h * dpr)
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, w, h)

  const rand = mulberry32(20261216)
  const isLight = document.documentElement.dataset.theme === 'light'

  // Soft icy corner mist glows (bottom-left, top-right, bottom-right)
  const drawMist = (cx: number, cy: number, radius: number, strength: number) => {
    const grad = ctx.createRadialGradient(cx, cy, 0, cx, cy, radius)
    if (isLight) {
      grad.addColorStop(0, `rgba(116, 172, 236, ${(0.2 * strength).toFixed(3)})`)
      grad.addColorStop(0.45, `rgba(92, 152, 224, ${(0.09 * strength).toFixed(3)})`)
      grad.addColorStop(1, 'rgba(92, 152, 224, 0)')
    } else {
      grad.addColorStop(0, `rgba(218, 236, 255, ${(0.22 * strength).toFixed(3)})`)
      grad.addColorStop(0.45, `rgba(182, 212, 248, ${(0.1 * strength).toFixed(3)})`)
      grad.addColorStop(1, 'rgba(182, 212, 248, 0)')
    }
    ctx.fillStyle = grad
    ctx.fillRect(0, 0, w, h)
  }
  drawMist(w - 6, 12, Math.min(200, w * 0.28), 1.0)
  drawMist(w - 14, h - 8, Math.min(180, w * 0.25), 0.9)
  drawMist(8, h - 8, Math.min(130, w * 0.19), 0.72)

  // Delicate frost dendrite needles branching inward from corners
  const drawDendrite = (
    x: number,
    y: number,
    angle: number,
    length: number,
    depth: number,
    alpha: number,
  ) => {
    if (depth <= 0 || length < 4) return
    const x2 = x + Math.cos(angle) * length
    const y2 = y + Math.sin(angle) * length
    ctx.beginPath()
    ctx.moveTo(x, y)
    ctx.lineTo(x2, y2)
    ctx.strokeStyle = isLight
      ? `rgba(82, 140, 212, ${(alpha * 1.15).toFixed(3)})`
      : `rgba(225, 240, 255, ${alpha.toFixed(3)})`
    ctx.lineWidth = depth === 3 ? 0.9 : depth === 2 ? 0.65 : 0.45
    ctx.stroke()

    const branches = depth >= 2 ? 2 : 1
    for (let i = 0; i < branches; i++) {
      const t = 0.42 + rand() * 0.45
      const bx = x + (x2 - x) * t
      const by = y + (y2 - y) * t
      const spread = (0.35 + rand() * 0.42) * (i % 2 === 0 ? 1 : -1)
      drawDendrite(bx, by, angle + spread, length * (0.48 + rand() * 0.18), depth - 1, alpha * 0.72)
    }
  }

  // Right-side crystalline frost cluster (matching screenshot's prominent right corner frost)
  for (let i = 0; i < 20; i++) {
    const startY = rand() * h
    const startX = w - rand() * 14
    const angle = Math.PI + (rand() - 0.5) * 1.15
    const len = 18 + rand() * Math.min(72, w * 0.11)
    drawDendrite(startX, startY, angle, len, 3, 0.14 + rand() * 0.16)
  }
  for (let i = 0; i < 12; i++) {
    const startX = w - rand() * Math.min(140, w * 0.22)
    const startY = rand() < 0.5 ? rand() * 8 : h - rand() * 8
    const angle = startY < h / 2 ? Math.PI * 0.62 + (rand() - 0.5) * 0.7 : -Math.PI * 0.62 + (rand() - 0.5) * 0.7
    drawDendrite(startX, startY, angle, 16 + rand() * 44, 2, 0.12 + rand() * 0.14)
  }

  // Bottom-left subtle crystalline frost cluster
  for (let i = 0; i < 11; i++) {
    const startX = rand() * Math.min(58, w * 0.1)
    const startY = h - rand() * Math.min(52, h * 0.48)
    const angle = -Math.PI * 0.25 + (rand() - 0.5) * 0.9
    drawDendrite(startX, startY, angle, 12 + rand() * 34, 2, 0.11 + rand() * 0.13)
  }

  // Fine rime ice speckling concentrated near right edge and bottom-left corner
  const drawRimeSpeckles = (cx: number, cy: number, rx: number, ry: number, count: number) => {
    for (let i = 0; i < count; i++) {
      const u = Math.pow(rand(), 1.8)
      const theta = rand() * Math.PI * 2
      const px = cx + Math.cos(theta) * rx * u
      const py = cy + Math.sin(theta) * ry * u
      if (px < 0 || px > w || py < 0 || py > h) continue
      const r = 0.45 + rand() * 0.95
      const alpha = (1 - u) * (0.28 + rand() * 0.42)
      ctx.fillStyle = isLight
        ? `rgba(96, 152, 222, ${(alpha * 0.82).toFixed(3)})`
        : `rgba(232, 244, 255, ${alpha.toFixed(3)})`
      ctx.fillRect(px, py, r, r)
    }
  }
  drawRimeSpeckles(w - 4, h * 0.45, Math.min(170, w * 0.24), h * 0.85, 520)
  drawRimeSpeckles(6, h - 4, Math.min(95, w * 0.14), h * 0.65, 220)
}

/** Organic snowdrift cap on top of Composer + localized snowfall with bounce + procedural crystalline frost corners inside Composer. */
export function ComposerWinterDecor({enabled}: {enabled: boolean}) {
  const frostRef = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    if (!enabled) return
    const canvas = frostRef.current
    if (!canvas) return
    paintFrost(canvas)
    const ro = new ResizeObserver(() => paintFrost(canvas))
    ro.observe(canvas)
    const themeObserver = new MutationObserver(() => paintFrost(canvas))
    themeObserver.observe(document.documentElement, {attributes: true, attributeFilter: ['data-theme']})
    return () => {
      ro.disconnect()
      themeObserver.disconnect()
    }
  }, [enabled])

  if (!enabled) return null

  return (
    <>
      <ComposerSnowfall enabled={enabled} />
      <div className="winter-snow-cap" aria-hidden="true">
        <svg viewBox="0 0 800 18" preserveAspectRatio="none">
          <defs>
            <linearGradient id="nexus-snow-cap-grad" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#f5f9ff" />
              <stop offset="55%" stopColor="#dceaf9" />
              <stop offset="100%" stopColor="#bdd4ee" />
            </linearGradient>
          </defs>
          <path
            d="M0,18 C6,13 15,9 28,9 C44,9 54,11 72,10 C92,9 108,6 130,7 C154,8 168,11 192,10 C216,9 234,6 258,7 C282,8 302,10 326,9 C352,8 370,5 396,6 C422,7 440,10 466,9 C490,8 510,5 536,6 C562,7 580,10 606,9 C632,8 652,6 678,7 C704,8 724,10 748,9 C768,8 784,10 793,14 L800,18 Z"
            fill="url(#nexus-snow-cap-grad)"
          />
        </svg>
      </div>
      <div className="winter-frost-wrap" aria-hidden="true">
        <canvas ref={frostRef} className="winter-frost-canvas" />
      </div>
    </>
  )
}
