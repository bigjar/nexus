import SwiftUI

struct BrandMarkView: View {
    var size: CGFloat = 56

    var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: size * 0.22, style: .continuous)
                .fill(Color(red: 0.125, green: 0.125, blue: 0.125))
                .overlay(
                    RoundedRectangle(cornerRadius: size * 0.22, style: .continuous)
                        .strokeBorder(Color.white.opacity(0.14), lineWidth: 1)
                )

            NexusMonogramShape()
                .fill(Color(red: 0.91, green: 0.91, blue: 0.91))
                .padding(size * 0.22)
        }
        .frame(width: size, height: size)
    }
}

private struct NexusMonogramShape: Shape {
    func path(in rect: CGRect) -> Path {
        // Matches workbench/desktop/assets/icon.svg proportions
        let sx = rect.width / 504.0
        let sy = rect.height / 524.0
        func p(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
            CGPoint(x: rect.minX + (x - 260) * sx, y: rect.minY + (y - 250) * sy)
        }
        var path = Path()
        path.move(to: p(260, 250))
        path.addLine(to: p(380, 250))
        path.addLine(to: p(644, 640))
        path.addLine(to: p(644, 250))
        path.addLine(to: p(764, 250))
        path.addLine(to: p(764, 774))
        path.addLine(to: p(644, 774))
        path.addLine(to: p(380, 384))
        path.addLine(to: p(380, 774))
        path.addLine(to: p(260, 774))
        path.closeSubpath()
        return path
    }
}
