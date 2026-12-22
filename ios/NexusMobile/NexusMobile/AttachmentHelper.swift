import Foundation
import NexusCore
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

struct PendingAttachment: Identifiable, Equatable {
    let id: String
    let name: String
    let kind: String
    let size: Int
    #if canImport(UIKit)
    let thumbnail: UIImage?
    #endif
    var progress: Double
    var uploaded: RemoteAttachment?
    var error: String?

    var isUploading: Bool {
        uploaded == nil && error == nil
    }

    var formattedSize: String {
        if size < 1024 { return "\(size) B" }
        if size < 1_048_576 { return String(format: "%.0f KB", Double(size) / 1024.0) }
        return String(format: "%.1f MB", Double(size) / 1_048_576.0)
    }

    var systemImage: String {
        switch kind {
        case "image": return "photo"
        case "document": return "doc.richtext"
        default: return "doc.text"
        }
    }

    static func == (lhs: PendingAttachment, rhs: PendingAttachment) -> Bool {
        lhs.id == rhs.id
            && lhs.name == rhs.name
            && lhs.kind == rhs.kind
            && lhs.size == rhs.size
            && lhs.progress == rhs.progress
            && lhs.uploaded == rhs.uploaded
            && lhs.error == rhs.error
    }
}

struct PreparedUpload {
    let pending: PendingAttachment
    let data: Data
}

enum AttachmentError: LocalizedError {
    case tooManyFiles
    case totalSizeExceeded
    case imageDecodeFailed
    case legacyOfficeUnsupported
    case documentTooLarge
    case textTooLarge
    case unsupportedBinaryFile
    case fileUnreadable

    var errorDescription: String? {
        switch self {
        case .tooManyFiles:
            return "单条消息最多添加 5 个附件"
        case .totalSizeExceeded:
            return "附件总大小不能超过 5 MB"
        case .imageDecodeFailed:
            return "无法读取所选图片，请重试"
        case .legacyOfficeUnsupported:
            return "旧版 Office 格式请先转换为 DOCX / XLSX / PPTX"
        case .documentTooLarge:
            return "文档大小超过 5 MB 上限"
        case .textTooLarge:
            return "文本附件超过 1 MB 上限"
        case .unsupportedBinaryFile:
            return "暂不支持此二进制格式（支持图片、PDF/Office 文档及文本/代码文件）"
        case .fileUnreadable:
            return "无法读取所选文件"
        }
    }
}

enum AttachmentProcessor {
    static let maxFiles = 5
    static let maxTotalBytes = 5_000_000
    static let maxDocumentBytes = 5_000_000
    static let maxTextBytes = 1_000_000
    static let targetImageBytes = 1_500_000
    static let maxImageBytes = 2_000_000

    private static let imageExtensions: Set<String> = [
        "png", "jpg", "jpeg", "heic", "heif", "webp", "gif", "bmp", "tiff", "tif"
    ]
    private static let documentExtensions: Set<String> = [
        "pdf", "docx", "xlsx", "pptx", "csv", "tsv", "ipynb", "tex"
    ]
    private static let legacyOfficeExtensions: Set<String> = ["doc", "xls", "ppt"]

    #if canImport(UIKit)
    static func prepareImage(_ image: UIImage, suggestedName: String? = nil) throws -> PreparedUpload {
        let attempts: [(maxDim: CGFloat, quality: CGFloat)] = [
            (2048, 0.85),
            (2048, 0.72),
            (2048, 0.58),
            (1600, 0.65),
            (1280, 0.58),
            (1024, 0.52)
        ]

        var encoded: Data?
        var rendered: UIImage = image
        for attempt in attempts {
            let scaled = resizeImageIfNeeded(image, maxDimension: attempt.maxDim)
            rendered = scaled
            if let jpeg = scaled.jpegData(compressionQuality: attempt.quality),
               jpeg.count <= targetImageBytes {
                encoded = jpeg
                break
            }
            if encoded == nil, let jpeg = scaled.jpegData(compressionQuality: attempt.quality),
               jpeg.count <= maxImageBytes {
                encoded = jpeg
            }
        }

        guard let finalData = encoded, finalData.count <= maxImageBytes else {
            throw AttachmentError.imageDecodeFailed
        }

        let fileName = sanitizedImageFileName(suggestedName)
        let thumb = resizeImageIfNeeded(rendered, maxDimension: 180)
        let pending = PendingAttachment(
            id: UUID().uuidString,
            name: fileName,
            kind: "image",
            size: finalData.count,
            thumbnail: thumb,
            progress: 0,
            uploaded: nil,
            error: nil
        )
        return PreparedUpload(pending: pending, data: finalData)
    }

    static func prepareImageData(_ rawData: Data, suggestedName: String? = nil) throws -> PreparedUpload {
        guard let image = UIImage(data: rawData) else {
            throw AttachmentError.imageDecodeFailed
        }
        return try prepareImage(image, suggestedName: suggestedName)
    }

    private static func resizeImageIfNeeded(_ image: UIImage, maxDimension: CGFloat) -> UIImage {
        let size = image.size
        guard size.width > 0, size.height > 0 else { return image }
        let longest = max(size.width, size.height)
        let scale = longest > maxDimension ? (maxDimension / longest) : 1.0
        let targetSize = CGSize(
            width: max(1, (size.width * scale).rounded()),
            height: max(1, (size.height * scale).rounded())
        )
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1.0
        format.opaque = true
        let renderer = UIGraphicsImageRenderer(size: targetSize, format: format)
        return renderer.image { _ in
            image.draw(in: CGRect(origin: .zero, size: targetSize))
        }
    }
    #endif

    static func prepareFile(url: URL) throws -> PreparedUpload {
        let accessed = url.startAccessingSecurityScopedResource()
        defer {
            if accessed {
                url.stopAccessingSecurityScopedResource()
            }
        }

        let rawName = sanitizeFileName(url.lastPathComponent)
        let ext = url.pathExtension.lowercased()

        if legacyOfficeExtensions.contains(ext) {
            throw AttachmentError.legacyOfficeUnsupported
        }

        if let values = try? url.resourceValues(forKeys: [.fileSizeKey]),
           let fileSize = values.fileSize {
            if !imageExtensions.contains(ext) {
                if documentExtensions.contains(ext) && fileSize > maxDocumentBytes {
                    throw AttachmentError.documentTooLarge
                }
                if !documentExtensions.contains(ext) && fileSize > maxTextBytes {
                    throw AttachmentError.textTooLarge
                }
            }
        }

        guard let data = try? Data(contentsOf: url) else {
            throw AttachmentError.fileUnreadable
        }

        if imageExtensions.contains(ext) {
            #if canImport(UIKit)
            return try prepareImageData(data, suggestedName: rawName)
            #else
            throw AttachmentError.imageDecodeFailed
            #endif
        }

        if documentExtensions.contains(ext) {
            guard data.count <= maxDocumentBytes else {
                throw AttachmentError.documentTooLarge
            }
            let pending = PendingAttachment(
                id: UUID().uuidString,
                name: rawName,
                kind: "document",
                size: data.count,
                thumbnail: nil,
                progress: 0,
                uploaded: nil,
                error: nil
            )
            return PreparedUpload(pending: pending, data: data)
        }

        guard data.count <= maxTextBytes else {
            throw AttachmentError.textTooLarge
        }
        guard !data.contains(0), String(data: data, encoding: .utf8) != nil else {
            throw AttachmentError.unsupportedBinaryFile
        }
        let pending = PendingAttachment(
            id: UUID().uuidString,
            name: rawName,
            kind: "text",
            size: data.count,
            thumbnail: nil,
            progress: 0,
            uploaded: nil,
            error: nil
        )
        return PreparedUpload(pending: pending, data: data)
    }

    private static func sanitizedImageFileName(_ suggested: String?) -> String {
        let fallback = "photo-\(Int(Date().timeIntervalSince1970) % 100000).jpg"
        guard let suggested, !suggested.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return fallback
        }
        let cleaned = sanitizeFileName(suggested)
        let stem = (cleaned as NSString).deletingPathExtension
        let safeStem = stem.isEmpty ? "photo" : String(stem.prefix(120))
        return "\(safeStem).jpg"
    }

    private static func sanitizeFileName(_ raw: String) -> String {
        let stripped = raw
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "\\", with: "_")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let filtered = String(stripped.unicodeScalars.filter { !CharacterSet.controlCharacters.contains($0) })
        if filtered.isEmpty {
            return "file-\(Int(Date().timeIntervalSince1970) % 100000).txt"
        }
        return String(filtered.prefix(200))
    }
}

#if canImport(UIKit)
struct CameraPicker: UIViewControllerRepresentable {
    var onCapture: (UIImage) -> Void
    var onCancel: () -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(onCapture: onCapture, onCancel: onCancel)
    }

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let picker = UIImagePickerController()
        picker.sourceType = .camera
        picker.delegate = context.coordinator
        return picker
    }

    func updateUIViewController(_ uiViewController: UIImagePickerController, context: Context) {}

    final class Coordinator: NSObject, UINavigationControllerDelegate, UIImagePickerControllerDelegate {
        let onCapture: (UIImage) -> Void
        let onCancel: () -> Void

        init(onCapture: @escaping (UIImage) -> Void, onCancel: @escaping () -> Void) {
            self.onCapture = onCapture
            self.onCancel = onCancel
        }

        func imagePickerController(
            _ picker: UIImagePickerController,
            didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]
        ) {
            if let image = info[.originalImage] as? UIImage {
                onCapture(image)
            } else {
                onCancel()
            }
        }

        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
            onCancel()
        }
    }
}

struct AttachmentImagePreviewSheet: View {
    let attachment: RemoteAttachment
    let imageData: Data?
    var isLoading: Bool = false
    var loadFailed: Bool = false
    var onRetry: () -> Void
    @Environment(\.dismiss) private var dismiss

    @State private var scale: CGFloat = 1.0
    @State private var lastScale: CGFloat = 1.0
    @State private var offset: CGSize = .zero
    @State private var lastOffset: CGSize = .zero

    var body: some View {
        NavigationStack {
            GeometryReader { geo in
                ZStack {
                    Color.black.ignoresSafeArea()
                    if let imageData, let uiImage = UIImage(data: imageData) {
                        Image(uiImage: uiImage)
                            .resizable()
                            .scaledToFit()
                            .frame(width: geo.size.width, height: geo.size.height)
                            .scaleEffect(scale)
                            .offset(offset)
                            .contentShape(Rectangle())
                            .gesture(
                                MagnificationGesture()
                                    .onChanged { value in
                                        let next = min(max(lastScale * value, 1.0), 4.0)
                                        scale = next
                                        if next <= 1.01 {
                                            offset = .zero
                                            lastOffset = .zero
                                        }
                                    }
                                    .onEnded { _ in
                                        lastScale = scale
                                        if scale <= 1.01 {
                                            withAnimation(.spring(response: 0.25, dampingFraction: 0.85)) {
                                                scale = 1.0
                                                lastScale = 1.0
                                                offset = .zero
                                                lastOffset = .zero
                                            }
                                        }
                                    }
                            )
                            .simultaneousGesture(
                                DragGesture(minimumDistance: scale > 1.01 ? 2 : 10_000)
                                    .onChanged { value in
                                        guard scale > 1.01 else { return }
                                        let maxX = geo.size.width * (scale - 1) * 0.5
                                        let maxY = geo.size.height * (scale - 1) * 0.5
                                        offset = CGSize(
                                            width: min(max(lastOffset.width + value.translation.width, -maxX), maxX),
                                            height: min(max(lastOffset.height + value.translation.height, -maxY), maxY)
                                        )
                                    }
                                    .onEnded { _ in
                                        lastOffset = offset
                                    }
                            )
                            .onTapGesture(count: 2) {
                                withAnimation(.spring(response: 0.28, dampingFraction: 0.84)) {
                                    if scale > 1.1 {
                                        scale = 1.0
                                        lastScale = 1.0
                                        offset = .zero
                                        lastOffset = .zero
                                    } else {
                                        scale = 2.5
                                        lastScale = 2.5
                                    }
                                }
                            }
                            .accessibilityLabel("图片预览 \(attachment.name)，双击或双指缩放")
                    } else if loadFailed && !isLoading {
                        VStack(spacing: 12) {
                            Image(systemName: "photo.badge.exclamationmark")
                                .font(.largeTitle)
                                .foregroundStyle(.white.opacity(0.75))
                            Text("图片加载失败")
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(.white.opacity(0.85))
                            Button("重试加载", action: onRetry)
                                .buttonStyle(.borderedProminent)
                                .tint(NexusTheme.accent)
                        }
                    } else {
                        VStack(spacing: 12) {
                            ProgressView()
                                .tint(.white)
                            Text("正在加载图片…")
                                .font(.subheadline)
                                .foregroundStyle(.white.opacity(0.75))
                        }
                    }
                }
            }
            .navigationTitle(attachment.name)
            .navigationBarTitleDisplayMode(.inline)
            .toolbarColorScheme(.dark, for: .navigationBar)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Text(scale > 1.05 ? String(format: "%.1fx", scale) : attachment.formattedSize)
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(.white.opacity(0.75))
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("完成") {
                        dismiss()
                    }
                    .fontWeight(.semibold)
                }
            }
        }
    }
}
#endif
