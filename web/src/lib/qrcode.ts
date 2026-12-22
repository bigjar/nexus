/**
 * Minimal, zero-dependency ISO/IEC 18004 QR Code encoder (Byte mode, EC Level M, Versions 1–12).
 * Produces an SVG path string so WeChat iLink login QR URLs render crisply offline
 * without ever sending the login URL to a third-party image service.
 */

export interface QrMatrix {
  size: number
  modules: boolean[][]
}

// EC Level M capacity & RS block specs for Versions 1..=12 (ISO/IEC 18004 Table 9)
// [totalCodewords, ecPerBlock, group1Blocks, group1Data, group2Blocks, group2Data]
const VERSION_SPECS: ReadonlyArray<[number, number, number, number, number, number]> = [
  [26, 10, 1, 16, 0, 0],     // V1  (21x21)  - 14 bytes
  [44, 16, 1, 28, 0, 0],     // V2  (25x25)  - 26 bytes
  [70, 26, 1, 44, 0, 0],     // V3  (29x29)  - 42 bytes
  [100, 18, 2, 32, 0, 0],    // V4  (33x33)  - 62 bytes
  [134, 24, 2, 43, 0, 0],    // V5  (37x37)  - 84 bytes
  [172, 16, 4, 27, 0, 0],    // V6  (41x41)  - 106 bytes
  [196, 18, 4, 31, 0, 0],    // V7  (45x45)  - 122 bytes
  [242, 22, 2, 38, 2, 39],   // V8  (49x49)  - 152 bytes
  [292, 22, 3, 36, 2, 37],   // V9  (53x53)  - 180 bytes
  [346, 26, 4, 43, 1, 44],   // V10 (57x57)  - 213 bytes
  [404, 30, 1, 50, 4, 51],   // V11 (61x61)  - 251 bytes
  [466, 22, 6, 36, 2, 37],   // V12 (65x65)  - 287 bytes
]

const ALIGNMENT_POSITIONS: ReadonlyArray<ReadonlyArray<number>> = [
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
  [6, 30, 54],
  [6, 32, 58],
]

// GF(256) with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11D)
const GF_EXP = new Uint8Array(512)
const GF_LOG = new Uint8Array(256)
{
  let x = 1
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x
    GF_LOG[x] = i
    x = (x << 1) ^ (x & 0x80 ? 0x11d : 0)
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255]
  }
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0
  return GF_EXP[GF_LOG[a] + GF_LOG[b]]
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1])
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1)
    const factor = GF_EXP[i]
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j]
      next[j + 1] ^= gfMul(poly[j], factor)
    }
    poly = next
  }
  return poly
}

function rsRemainder(data: Uint8Array, ecLen: number): Uint8Array {
  const gen = rsGeneratorPoly(ecLen)
  const rem = new Uint8Array(ecLen)
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0]
    for (let j = 0; j < ecLen - 1; j++) {
      rem[j] = rem[j + 1] ^ gfMul(gen[j + 1], factor)
    }
    rem[ecLen - 1] = gfMul(gen[ecLen], factor)
  }
  return rem
}

function pushBits(bits: number[], value: number, len: number) {
  for (let i = len - 1; i >= 0; i--) {
    bits.push((value >>> i) & 1)
  }
}

function chooseVersion(byteLen: number): number {
  for (let v = 1; v <= VERSION_SPECS.length; v++) {
    const [, , g1b, g1d, g2b, g2d] = VERSION_SPECS[v - 1]
    const dataCodewords = g1b * g1d + g2b * g2d
    const countBits = v <= 9 ? 8 : 16
    const requiredBits = 4 + countBits + byteLen * 8
    if (requiredBits <= dataCodewords * 8) return v
  }
  throw new Error('二维码内容超出支持长度')
}

function encodeCodewords(bytes: Uint8Array, version: number): Uint8Array {
  const [, ecLen, g1b, g1d, g2b, g2d] = VERSION_SPECS[version - 1]
  const totalData = g1b * g1d + g2b * g2d
  const bits: number[] = []
  pushBits(bits, 0b0100, 4) // Byte mode
  pushBits(bits, bytes.length, version <= 9 ? 8 : 16)
  for (const b of bytes) pushBits(bits, b, 8)
  const maxBits = totalData * 8
  const terminator = Math.min(4, maxBits - bits.length)
  pushBits(bits, 0, terminator)
  while (bits.length % 8 !== 0) bits.push(0)
  const data = new Uint8Array(totalData)
  for (let i = 0; i < bits.length / 8; i++) {
    let val = 0
    for (let b = 0; b < 8; b++) val = (val << 1) | bits[i * 8 + b]
    data[i] = val
  }
  const pads = [0xec, 0x11]
  for (let i = bits.length / 8, p = 0; i < totalData; i++, p ^= 1) {
    data[i] = pads[p]
  }

  // Split into RS blocks & interleave
  const blocks: { data: Uint8Array; ec: Uint8Array }[] = []
  let offset = 0
  for (let i = 0; i < g1b; i++) {
    const slice = data.subarray(offset, offset + g1d)
    blocks.push({ data: slice, ec: rsRemainder(slice, ecLen) })
    offset += g1d
  }
  for (let i = 0; i < g2b; i++) {
    const slice = data.subarray(offset, offset + g2d)
    blocks.push({ data: slice, ec: rsRemainder(slice, ecLen) })
    offset += g2d
  }

  const maxDataLen = Math.max(g1d, g2d)
  const out: number[] = []
  for (let i = 0; i < maxDataLen; i++) {
    for (const blk of blocks) {
      if (i < blk.data.length) out.push(blk.data[i])
    }
  }
  for (let i = 0; i < ecLen; i++) {
    for (const blk of blocks) {
      out.push(blk.ec[i])
    }
  }
  return new Uint8Array(out)
}

function formatBits(mask: number): number {
  // EC Level M = 00
  const data = (0b00 << 3) | mask
  let rem = data
  for (let i = 0; i < 10; i++) {
    rem = (rem << 1) ^ ((rem >>> 9) * 0x537)
  }
  return ((data << 10) | rem) ^ 0x5412
}

function versionBits(version: number): number {
  let rem = version
  for (let i = 0; i < 12; i++) {
    rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25)
  }
  return (version << 12) | rem
}

function maskPredicate(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0: return (r + c) % 2 === 0
    case 1: return r % 2 === 0
    case 2: return c % 3 === 0
    case 3: return (r + c) % 3 === 0
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0
    default: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0
  }
}

function penaltyScore(modules: boolean[][]): number {
  const n = modules.length
  let score = 0
  // N1: adjacent modules in row/col with same color
  for (let r = 0; r < n; r++) {
    let run = 1
    for (let c = 1; c < n; c++) {
      if (modules[r][c] === modules[r][c - 1]) {
        run++
      } else {
        if (run >= 5) score += 3 + (run - 5)
        run = 1
      }
    }
    if (run >= 5) score += 3 + (run - 5)
  }
  for (let c = 0; c < n; c++) {
    let run = 1
    for (let r = 1; r < n; r++) {
      if (modules[r][c] === modules[r - 1][c]) {
        run++
      } else {
        if (run >= 5) score += 3 + (run - 5)
        run = 1
      }
    }
    if (run >= 5) score += 3 + (run - 5)
  }
  // N2: 2x2 blocks
  for (let r = 0; r < n - 1; r++) {
    for (let c = 0; c < n - 1; c++) {
      const v = modules[r][c]
      if (modules[r][c + 1] === v && modules[r + 1][c] === v && modules[r + 1][c + 1] === v) {
        score += 3
      }
    }
  }
  // N4: dark ratio balance
  let dark = 0
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (modules[r][c]) dark++
    }
  }
  const percent = Math.floor((dark * 100) / (n * n))
  const prev5 = Math.abs(Math.floor(percent / 5) * 5 - 50) / 5
  const next5 = Math.abs(Math.ceil(percent / 5) * 5 - 50) / 5
  score += Math.min(prev5, next5) * 10
  return score
}

export function encodeQrMatrix(text: string): QrMatrix {
  const bytes = new TextEncoder().encode(text)
  const version = chooseVersion(bytes.length)
  const size = version * 4 + 17
  const codewords = encodeCodewords(bytes, version)

  const base: boolean[][] = Array.from({ length: size }, () => Array<boolean>(size).fill(false))
  const isFunc: boolean[][] = Array.from({ length: size }, () => Array<boolean>(size).fill(false))

  const setFunc = (r: number, c: number, dark: boolean) => {
    if (r >= 0 && r < size && c >= 0 && c < size) {
      base[r][c] = dark
      isFunc[r][c] = true
    }
  }

  // Finder patterns + separators
  const drawFinder = (top: number, left: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = top + dr
        const c = left + dc
        if (r < 0 || r >= size || c < 0 || c >= size) continue
        const inside = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6
        const border = dr === 0 || dr === 6 || dc === 0 || dc === 6
        const center = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4
        setFunc(r, c, inside && (border || center))
      }
    }
  }
  drawFinder(0, 0)
  drawFinder(0, size - 7)
  drawFinder(size - 7, 0)

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setFunc(6, i, i % 2 === 0)
    setFunc(i, 6, i % 2 === 0)
  }

  // Alignment patterns
  const align = ALIGNMENT_POSITIONS[version - 1]
  for (const ar of align) {
    for (const ac of align) {
      if ((ar === 6 && ac === 6) || (ar === 6 && ac === size - 7) || (ar === size - 7 && ac === 6)) {
        continue
      }
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc))
          setFunc(ar + dr, ac + dc, dist !== 1)
        }
      }
    }
  }

  // Reserve format info areas + dark module
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      setFunc(8, i, false)
      setFunc(i, 8, false)
    }
  }
  for (let i = size - 8; i < size; i++) {
    setFunc(8, i, false)
    setFunc(i, 8, false)
  }
  setFunc(size - 8, 8, true)

  // Version info for Version >= 7
  if (version >= 7) {
    const bits = versionBits(version)
    for (let i = 0; i < 18; i++) {
      const bit = ((bits >>> i) & 1) === 1
      const a = size - 11 + (i % 3)
      const b = Math.floor(i / 3)
      setFunc(b, a, bit)
      setFunc(a, b, bit)
    }
  }

  // Place data bits in upward/downward zigzag columns
  let bitIdx = 0
  const totalBits = codewords.length * 8
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    const upward = ((size - 1 - right) / 2) % 2 === 0
    for (let vert = 0; vert < size; vert++) {
      const r = upward ? size - 1 - vert : vert
      for (let j = 0; j < 2; j++) {
        const c = right - j
        if (isFunc[r][c]) continue
        let bit = false
        if (bitIdx < totalBits) {
          bit = ((codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1) === 1
          bitIdx++
        }
        base[r][c] = bit
      }
    }
  }

  // Evaluate all 8 masks and pick the lowest penalty
  let bestModules = base
  let bestScore = Number.POSITIVE_INFINITY
  for (let mask = 0; mask < 8; mask++) {
    const candidate = base.map((row, r) =>
      row.map((val, c) => (isFunc[r][c] ? val : val !== maskPredicate(mask, r, c))),
    )
    const fmt = formatBits(mask)
    // Copy 1 (top-left): MSB (bit 14) at (8,0) -> LSB (bit 0) at (0,8)
    for (let i = 0; i <= 5; i++) candidate[8][i] = ((fmt >>> (14 - i)) & 1) === 1
    candidate[8][7] = ((fmt >>> 8) & 1) === 1
    candidate[8][8] = ((fmt >>> 7) & 1) === 1
    candidate[7][8] = ((fmt >>> 6) & 1) === 1
    for (let r = 0; r <= 5; r++) candidate[r][8] = ((fmt >>> r) & 1) === 1

    // Copy 2 (bottom-left vertical MSB 14..8, top-right horizontal LSB 7..0)
    for (let i = 0; i < 7; i++) candidate[size - 1 - i][8] = ((fmt >>> (14 - i)) & 1) === 1
    for (let i = 0; i < 8; i++) candidate[8][size - 8 + i] = ((fmt >>> (7 - i)) & 1) === 1

    const score = penaltyScore(candidate)
    if (score < bestScore) {
      bestScore = score
      bestModules = candidate
    }
  }

  return { size, modules: bestModules }
}

/** Build an SVG path (`d`) and `viewBox` size (including 4-module quiet zone). */
export function buildQrSvg(text: string): { viewBoxSize: number; path: string } {
  const { size, modules } = encodeQrMatrix(text)
  const quiet = 4
  const parts: string[] = []
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (modules[r][c]) {
        parts.push(`M${c + quiet},${r + quiet}h1v1h-1z`)
      }
    }
  }
  return { viewBoxSize: size + quiet * 2, path: parts.join('') }
}
