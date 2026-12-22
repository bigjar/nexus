import SwiftUI

public enum AppAppearance: String, CaseIterable, Identifiable {
    case system
    case dark
    case light

    public var id: String { rawValue }

    public var label: String {
        switch self {
        case .system: return "跟随系统"
        case .dark: return "深色"
        case .light: return "浅色"
        }
    }

    public var colorScheme: ColorScheme? {
        switch self {
        case .system: return nil
        case .dark: return .dark
        case .light: return .light
        }
    }
}

public enum AppSkin: String, CaseIterable, Identifiable {
    case none = "none"
    case winterSnow = "winter-snow"

    public var id: String { rawValue }

    public var label: String {
        switch self {
        case .none: return "默认简洁"
        case .winterSnow: return "凛冬飞雪"
        }
    }

    public var subtitle: String {
        switch self {
        case .none: return "纯净无动效"
        case .winterSnow: return "输入框上方飘雪 · 积雪弹跳 · 冰霜结晶"
        }
    }
}

enum NexusTheme {
    static let accent = Color(red: 1.0, green: 0.416, blue: 0.165)          // #ff6a2a (dark / solid fills)
    static let green = Color(red: 0.271, green: 0.784, blue: 0.510)           // #45c882
    static let danger = Color(red: 0.953, green: 0.420, blue: 0.388)          // #f36b63
    static let amber = Color(red: 0.961, green: 0.722, blue: 0.255)           // #f5b841
    static let iceBlue = Color(red: 0.78, green: 0.89, blue: 1.0)

    /// High-contrast semantic foreground colors (>= 4.5:1 on light surfaces).
    static func accent(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? accent : Color(red: 0.769, green: 0.259, blue: 0.047) // #c4420c
    }

    static func green(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? green : Color(red: 0.075, green: 0.471, blue: 0.267)  // #137844
    }

    static func danger(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? danger : Color(red: 0.765, green: 0.165, blue: 0.133) // #c32a22
    }

    static func amber(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? amber : Color(red: 0.588, green: 0.349, blue: 0.0)    // #965900
    }

    static func surfaceHeader(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color.white.opacity(0.05) : Color.black.opacity(0.05)
    }

    static func surfaceZebra(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color.white.opacity(0.025) : Color.black.opacity(0.03)
    }

    static func background(_ scheme: ColorScheme, skin: AppSkin = .none) -> Color {
        if skin == .winterSnow {
            return scheme == .dark
                ? Color(red: 0.024, green: 0.031, blue: 0.047)
                : Color(red: 0.941, green: 0.965, blue: 0.992)
        }
        return scheme == .dark ? Color(red: 0.090, green: 0.090, blue: 0.090) : Color(red: 0.969, green: 0.969, blue: 0.961)
    }

    static func panel(_ scheme: ColorScheme, skin: AppSkin = .none) -> Color {
        if skin == .winterSnow {
            return scheme == .dark
                ? Color(red: 0.055, green: 0.067, blue: 0.094)
                : Color.white
        }
        return scheme == .dark ? Color(red: 0.114, green: 0.114, blue: 0.114) : Color.white
    }

    static func raised(_ scheme: ColorScheme, skin: AppSkin = .none) -> Color {
        if skin == .winterSnow {
            return scheme == .dark
                ? Color(red: 0.094, green: 0.114, blue: 0.153)
                : Color(red: 0.914, green: 0.945, blue: 0.984)
        }
        return scheme == .dark ? Color(red: 0.157, green: 0.157, blue: 0.157) : Color(red: 0.933, green: 0.933, blue: 0.922)
    }

    static func border(_ scheme: ColorScheme, skin: AppSkin = .none) -> Color {
        if skin == .winterSnow {
            return scheme == .dark
                ? iceBlue.opacity(0.20)
                : Color(red: 0.45, green: 0.64, blue: 0.85).opacity(0.28)
        }
        return scheme == .dark ? Color.white.opacity(0.09) : Color.black.opacity(0.08)
    }

    static func textPrimary(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color(red: 0.949, green: 0.949, blue: 0.941) : Color(red: 0.09, green: 0.09, blue: 0.09)
    }

    static func textMuted(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color(red: 0.608, green: 0.608, blue: 0.596) : Color(red: 0.42, green: 0.42, blue: 0.40)
    }
}

// MARK: - Winter Snow Animated Skin Views

private struct SeededRNG {
    private var state: UInt64
    init(seed: UInt64) { self.state = seed == 0 ? 0x9E3779B97F4A7C15 : seed }
    mutating func next() -> Double {
        state = state &* 6364136223846793005 &+ 1442695040888963407
        let v = (state >> 11) & ((1 << 53) - 1)
        return Double(v) / Double(1 << 53)
    }
}

/// Deterministic hash in [0, 1) for per-cycle flake variation without heap allocations.
private func hashUnit(_ a: UInt64, _ b: UInt64) -> Double {
    var x = a &* 0x9E3779B97F4A7C15 &+ b &* 0xBF58476D1CE4E5B9
    x = (x ^ (x >> 30)) &* 0xBF58476D1CE4E5B9
    x = (x ^ (x >> 27)) &* 0x94D049BB133111EB
    x = x ^ (x >> 31)
    return Double((x >> 11) & ((1 << 53) - 1)) / Double(1 << 53)
}

/// Snowdrift ridge height (in pt above composer top border) for normalized u in [0, 1],
/// matching SnowdriftRidgeShape's contour.
private func iosSnowRidgeHeight(_ u: CGFloat) -> CGFloat {
    guard u > 0, u < 1 else { return 0 }
    let edge = min(1, min(u / 0.06, (1 - u) / 0.06))
    let taper = edge * edge * (3 - 2 * edge)
    let wave = 7.4
        + 1.3 * sin(Double(u) * Double.pi * 4.5 - 0.3)
        + 0.7 * cos(Double(u) * Double.pi * 9.2 + 0.5)
    return max(2, CGFloat(wave) * taper)
}

/// Localized snowfall particle canvas right above the composer pill with parabolic bounce & snow-dust splash on the snowdrift ridge.
struct ComposerSnowfallView: View {
    var isPaused: Bool = false

    @Environment(\.colorScheme) private var scheme
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private struct FlakeSeed {
        let id: UInt64
        let tier: Int
        let radius: CGFloat
        let fallDuration: Double
        let bounce1Duration: Double
        let bounce2Duration: Double
        let restDuration: Double
        let phaseOffset: Double
        let swayAmp: CGFloat
        let opacity: Double
    }

    private let flakes: [FlakeSeed] = {
        var rng = SeededRNG(seed: 20261217)
        return (0..<46).map { i in
            let tier = i % 7 == 0 ? 2 : (i % 3 == 0 ? 1 : 0)
            let radius: CGFloat = tier == 2 ? (2.0 + CGFloat(rng.next()) * 0.9) : (tier == 1 ? (1.25 + CGFloat(rng.next()) * 0.7) : (0.75 + CGFloat(rng.next()) * 0.5))
            let fallDur = tier == 2 ? (2.2 + rng.next() * 0.9) : (tier == 1 ? (2.8 + rng.next() * 1.1) : (3.5 + rng.next() * 1.4))
            let b1Dur = tier == 2 ? (0.42 + rng.next() * 0.14) : (0.32 + rng.next() * 0.12)
            let b2Dur = 0.0
            let opacity = tier == 2 ? (0.78 + rng.next() * 0.2) : (tier == 1 ? (0.50 + rng.next() * 0.24) : (0.25 + rng.next() * 0.2))
            return FlakeSeed(
                id: UInt64(i + 1),
                tier: tier,
                radius: radius,
                fallDuration: fallDur,
                bounce1Duration: b1Dur,
                bounce2Duration: b2Dur,
                restDuration: 0.35 + rng.next() * 0.3,
                phaseOffset: rng.next() * 10.0,
                swayAmp: tier == 2 ? 11 : (tier == 1 ? 7 : 4.5),
                opacity: opacity
            )
        }
    }()

    var body: some View {
        let paused = isPaused || reduceMotion || scenePhase != .active
        TimelineView(.animation(minimumInterval: 1.0 / 30.0, paused: paused)) { timeline in
            let t = paused ? 1.8 : timeline.date.timeIntervalSinceReferenceDate
            Canvas(rendersAsynchronously: true) { ctx, size in
                guard size.width > 30, size.height > 20 else { return }
                let baseColor = scheme == .dark
                    ? Color(red: 0.90, green: 0.96, blue: 1.0)
                    : Color(red: 0.40, green: 0.60, blue: 0.84)
                let splashColor = scheme == .dark
                    ? Color(red: 0.95, green: 0.98, blue: 1.0)
                    : Color(red: 0.46, green: 0.66, blue: 0.88)

                let capInset: CGFloat = 14
                let capWidth = max(20, size.width - capInset * 2)

                for flake in flakes {
                    let cycle = flake.fallDuration + flake.bounce1Duration + flake.restDuration
                    let shifted = t + flake.phaseOffset
                    let cycleIdx = UInt64(max(0, floor(shifted / cycle)))
                    let localT = shifted - Double(cycleIdx) * cycle

                    let uHit = CGFloat(0.03 + hashUnit(flake.id, cycleIdx &* 3 &+ 1) * 0.94)
                    let xHit = capInset + uHit * capWidth
                    let surfaceY = size.height - 1 - iosSnowRidgeHeight(uHit)

                    // Gentle air-damped powder drift (only 2-5pt sideways, 1.5-4.5pt vertical hop)
                    let vx1 = CGFloat((hashUnit(flake.id, cycleIdx &* 3 &+ 2) - 0.5) * 12.0)
                    let bounceH1 = CGFloat((flake.tier == 2 ? 3.2 : (flake.tier == 1 ? 2.1 : 1.0)) + hashUnit(flake.id, cycleIdx &* 3 &+ 3) * 1.6)
                    let swayPhase = hashUnit(flake.id, cycleIdx &* 3 &+ 4) * Double.pi * 2

                    if localT < flake.fallDuration {
                        let p = localT / flake.fallDuration
                        let y = CGFloat(p) * surfaceY
                        let sway = CGFloat(sin(p * Double.pi * 2.4 + swayPhase)) * flake.swayAmp * CGFloat(1.0 - p)
                        let x = xHit + sway
                        let topFade = min(1.0, Double(y) / 44.0)
                        let alpha = (scheme == .dark ? flake.opacity : flake.opacity * 0.72) * topFade
                        if alpha > 0.01 {
                            let rect = CGRect(x: x - flake.radius, y: y - flake.radius, width: flake.radius * 2, height: flake.radius * 2)
                            ctx.fill(Path(ellipseIn: rect), with: .color(baseColor.opacity(alpha)))
                        }
                    } else if localT < flake.fallDuration + flake.bounce1Duration {
                        let dt = localT - flake.fallDuration
                        let q = dt / flake.bounce1Duration
                        // Air-damped deceleration horizontally (1 - (1 - q)^2) and delicate low micro-hop vertically
                        let driftEase = 1.0 - pow(1.0 - q, 2.0)
                        let arc = CGFloat(4.0 * q * (1.0 - q)) * bounceH1
                        let x = xHit + vx1 * CGFloat(flake.bounce1Duration * driftEase)
                        let y = surfaceY - arc - flake.radius
                        let alpha = (scheme == .dark ? flake.opacity : flake.opacity * 0.72) * (1.0 - q)
                        if alpha > 0.01 {
                            let rect = CGRect(x: x - flake.radius, y: y - flake.radius, width: flake.radius * 2, height: flake.radius * 2)
                            ctx.fill(Path(ellipseIn: rect), with: .color(splashColor.opacity(alpha)))
                        }

                        // Subtle tiny snow-powder puff on larger flakes only
                        if flake.tier == 2, dt < 0.28 {
                            let sp = dt / 0.28
                            let spAlpha = (1.0 - sp) * (scheme == .dark ? 0.5 : 0.38)
                            let spR: CGFloat = 0.7 * CGFloat(1.0 - sp * 0.35)
                            let dir = vx1 >= 0 ? -1.0 : 1.0
                            let sx = xHit + CGFloat(dir * (1.5 + 4.5 * sp))
                            let sy = surfaceY - 1 - CGFloat(4.0 * sp * (1.0 - sp) * 2.8)
                            let sRect = CGRect(x: sx - spR, y: sy - spR, width: spR * 2, height: spR * 2)
                            ctx.fill(Path(ellipseIn: sRect), with: .color(splashColor.opacity(spAlpha)))
                        }
                    }
                }
            }
        }
        .allowsHitTesting(false)
    }
}

/// Combined localized snowfall + snowdrift cap header anchored right above the floating composer pill.
struct ComposerSnowHeaderView: View {
    var isPaused: Bool = false

    var body: some View {
        ZStack(alignment: .bottom) {
            ComposerSnowfallView(isPaused: isPaused)
            ComposerSnowCapView()
        }
        .frame(height: 128)
        .allowsHitTesting(false)
    }
}

/// Organic accumulated snowdrift cap resting cleanly along the top edge of the floating composer pill.
struct ComposerSnowCapView: View {
    var body: some View {
        SnowdriftRidgeShape()
            .fill(
                LinearGradient(
                    colors: [
                        Color(red: 0.96, green: 0.98, blue: 1.0),
                        Color(red: 0.86, green: 0.92, blue: 0.98),
                        Color(red: 0.75, green: 0.84, blue: 0.94)
                    ],
                    startPoint: .top,
                    endPoint: .bottom
                )
            )
            .frame(height: 11)
            .shadow(color: Color(red: 0.72, green: 0.85, blue: 1.0).opacity(0.32), radius: 5, y: 1)
            .padding(.horizontal, 14)
            .allowsHitTesting(false)
    }
}

private struct SnowdriftRidgeShape: Shape {
    func path(in rect: CGRect) -> Path {
        let w = rect.width
        let h = rect.height
        var p = Path()
        p.move(to: CGPoint(x: 0, y: h))
        p.addCurve(
            to: CGPoint(x: w * 0.14, y: h * 0.42),
            control1: CGPoint(x: w * 0.03, y: h * 0.55),
            control2: CGPoint(x: w * 0.08, y: h * 0.38)
        )
        p.addCurve(
            to: CGPoint(x: w * 0.34, y: h * 0.30),
            control1: CGPoint(x: w * 0.21, y: h * 0.48),
            control2: CGPoint(x: w * 0.27, y: h * 0.26)
        )
        p.addCurve(
            to: CGPoint(x: w * 0.54, y: h * 0.26),
            control1: CGPoint(x: w * 0.41, y: h * 0.36),
            control2: CGPoint(x: w * 0.47, y: h * 0.20)
        )
        p.addCurve(
            to: CGPoint(x: w * 0.76, y: h * 0.32),
            control1: CGPoint(x: w * 0.62, y: h * 0.34),
            control2: CGPoint(x: w * 0.69, y: h * 0.26)
        )
        p.addCurve(
            to: CGPoint(x: w * 0.92, y: h * 0.44),
            control1: CGPoint(x: w * 0.83, y: h * 0.38),
            control2: CGPoint(x: w * 0.88, y: h * 0.36)
        )
        p.addCurve(
            to: CGPoint(x: w, y: h),
            control1: CGPoint(x: w * 0.96, y: h * 0.52),
            control2: CGPoint(x: w * 0.99, y: h * 0.75)
        )
        p.closeSubpath()
        return p
    }
}

/// Static procedural crystalline frost & rime speckles concentrated in the composer corners.
struct ComposerFrostOverlayView: View {
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        Canvas { ctx, size in
            let w = size.width
            let h = size.height
            guard w > 10, h > 10 else { return }
            let ice = scheme == .dark
                ? Color(red: 0.86, green: 0.94, blue: 1.0)
                : Color(red: 0.52, green: 0.72, blue: 0.94)

            // Soft corner frost glows
            let rightGrad = Gradient(colors: [ice.opacity(scheme == .dark ? 0.22 : 0.16), ice.opacity(0)])
            ctx.fill(
                Path(CGRect(origin: .zero, size: size)),
                with: .radialGradient(rightGrad, center: CGPoint(x: w - 6, y: h * 0.32), startRadius: 2, endRadius: min(145, w * 0.42))
            )
            let leftGrad = Gradient(colors: [ice.opacity(scheme == .dark ? 0.16 : 0.12), ice.opacity(0)])
            ctx.fill(
                Path(CGRect(origin: .zero, size: size)),
                with: .radialGradient(leftGrad, center: CGPoint(x: 8, y: h - 6), startRadius: 2, endRadius: min(96, w * 0.28))
            )

            // Seeded frost dendrite needles
            var rng = SeededRNG(seed: 90210)
            func drawBranch(x: CGFloat, y: CGFloat, angle: Double, length: CGFloat, depth: Int, alpha: Double) {
                guard depth > 0, length >= 4 else { return }
                let x2 = x + CGFloat(cos(angle)) * length
                let y2 = y + CGFloat(sin(angle)) * length
                var path = Path()
                path.move(to: CGPoint(x: x, y: y))
                path.addLine(to: CGPoint(x: x2, y: y2))
                ctx.stroke(path, with: .color(ice.opacity(alpha)), lineWidth: depth == 3 ? 0.85 : (depth == 2 ? 0.6 : 0.42))
                let count = depth >= 2 ? 2 : 1
                for i in 0..<count {
                    let t = CGFloat(0.42 + rng.next() * 0.44)
                    let bx = x + (x2 - x) * t
                    let by = y + (y2 - y) * t
                    let spread = (0.36 + rng.next() * 0.42) * (i % 2 == 0 ? 1.0 : -1.0)
                    drawBranch(x: bx, y: by, angle: angle + spread, length: length * CGFloat(0.48 + rng.next() * 0.18), depth: depth - 1, alpha: alpha * 0.72)
                }
            }

            // Right-edge frost cluster
            for _ in 0..<14 {
                let sy = CGFloat(rng.next()) * h
                let sx = w - CGFloat(rng.next()) * 10
                let ang = Double.pi + (rng.next() - 0.5) * 1.1
                drawBranch(x: sx, y: sy, angle: ang, length: 14 + CGFloat(rng.next()) * 42, depth: 3, alpha: 0.15 + rng.next() * 0.15)
            }
            // Bottom-left frost cluster
            for _ in 0..<8 {
                let sx = CGFloat(rng.next()) * 36
                let sy = h - CGFloat(rng.next()) * (h * 0.45)
                let ang = -Double.pi * 0.25 + (rng.next() - 0.5) * 0.85
                drawBranch(x: sx, y: sy, angle: ang, length: 10 + CGFloat(rng.next()) * 26, depth: 2, alpha: 0.12 + rng.next() * 0.12)
            }

            // Fine rime speckles
            for _ in 0..<260 {
                let u = pow(rng.next(), 1.85)
                let theta = rng.next() * Double.pi * 2
                let px = (w - 4) + CGFloat(cos(theta)) * min(120, w * 0.34) * CGFloat(u)
                let py = (h * 0.48) + CGFloat(sin(theta)) * (h * 0.78) * CGFloat(u)
                if px >= 0, px <= w, py >= 0, py <= h {
                    let s = CGFloat(0.6 + rng.next() * 0.9)
                    ctx.fill(Path(CGRect(x: px, y: py, width: s, height: s)), with: .color(ice.opacity((1 - u) * 0.48)))
                }
            }
            for _ in 0..<120 {
                let u = pow(rng.next(), 1.85)
                let theta = rng.next() * Double.pi * 2
                let px = 6 + CGFloat(cos(theta)) * min(72, w * 0.22) * CGFloat(u)
                let py = (h - 4) + CGFloat(sin(theta)) * (h * 0.55) * CGFloat(u)
                if px >= 0, px <= w, py >= 0, py <= h {
                    let s = CGFloat(0.6 + rng.next() * 0.85)
                    ctx.fill(Path(CGRect(x: px, y: py, width: s, height: s)), with: .color(ice.opacity((1 - u) * 0.40)))
                }
            }
        }
        .allowsHitTesting(false)
    }
}
