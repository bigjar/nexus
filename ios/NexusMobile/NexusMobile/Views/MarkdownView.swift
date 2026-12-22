import SwiftUI
#if canImport(UIKit)
import UIKit
#endif
#if canImport(WebKit)
import WebKit
#endif

/// Full block-level Markdown renderer for mobile chat responses:
/// supports headings, paragraphs, fenced code blocks (with syntax tinting & copy),
/// blockquotes, bullet/numbered/task lists, Markdown tables, horizontal rules, and inline formatting.
struct RichMarkdownView: View, Equatable {
    let text: String
    var isStreaming: Bool = false
    @Environment(\.colorScheme) private var scheme

    static func == (lhs: RichMarkdownView, rhs: RichMarkdownView) -> Bool {
        lhs.text == rhs.text && lhs.isStreaming == rhs.isStreaming
    }

    private enum Block: Identifiable {
        case heading(id: Int, level: Int, content: String)
        case paragraph(id: Int, content: String)
        case code(id: Int, language: String, content: String, isClosed: Bool)
        case quote(id: Int, content: String)
        case list(id: Int, items: [ListItem])
        case table(id: Int, headers: [String], rows: [[String]])
        case divider(id: Int)

        var id: Int {
            switch self {
            case .heading(let id, _, _): return id
            case .paragraph(let id, _): return id
            case .code(let id, _, _, _): return id
            case .quote(let id, _): return id
            case .list(let id, _): return id
            case .table(let id, _, _): return id
            case .divider(let id): return id
            }
        }
    }

    private struct ListItem: Identifiable {
        let id: Int
        let indent: Int
        let marker: ListMarker
        let content: String
    }

    private enum ListMarker {
        case bullet
        case ordered(String)
        case task(checked: Bool)
    }

    private var blocks: [Block] {
        Self.parseBlocks(text)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(blocks) { block in
                switch block {
                case .heading(_, let level, let content):
                    headingView(level: level, content: content)
                case .paragraph(_, let content):
                    inlineMarkdownText(content)
                        .font(.body)
                        .lineSpacing(4)
                        .foregroundStyle(NexusTheme.textPrimary(scheme))
                        .fixedSize(horizontal: false, vertical: true)
                case .code(_, let language, let content, let isClosed):
                    if language.lowercased() == "mermaid" {
                        MermaidDiagramCard(code: content, isGenerating: isStreaming && !isClosed)
                    } else {
                        CodeBlockCard(language: language, code: content)
                    }
                case .quote(_, let content):
                    quoteView(content)
                case .list(_, let items):
                    listView(items)
                case .table(_, let headers, let rows):
                    tableView(headers: headers, rows: rows)
                case .divider:
                    Divider()
                        .overlay(NexusTheme.border(scheme))
                        .padding(.vertical, 4)
                }
            }
        }
        .textSelection(.enabled)
    }

    // MARK: - Block Renderers

    @ViewBuilder
    private func headingView(level: Int, content: String) -> some View {
        let font: Font = {
            switch level {
            case 1: return .title2.weight(.bold)
            case 2: return .title3.weight(.bold)
            case 3: return .headline.weight(.semibold)
            default: return .subheadline.weight(.semibold)
            }
        }()
        inlineMarkdownText(content)
            .font(font)
            .foregroundStyle(NexusTheme.textPrimary(scheme))
            .padding(.top, level <= 2 ? 6 : 3)
            .fixedSize(horizontal: false, vertical: true)
    }

    @ViewBuilder
    private func quoteView(_ content: String) -> some View {
        HStack(alignment: .top, spacing: 10) {
            RoundedRectangle(cornerRadius: 2)
                .fill(NexusTheme.accent(scheme).opacity(0.65))
                .frame(width: 3)
            inlineMarkdownText(content)
                .font(.subheadline)
                .lineSpacing(4)
                .foregroundStyle(NexusTheme.textMuted(scheme))
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.vertical, 6)
        .padding(.horizontal, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            NexusTheme.accent(scheme).opacity(scheme == .dark ? 0.08 : 0.06),
            in: RoundedRectangle(cornerRadius: 10, style: .continuous)
        )
    }

    @ViewBuilder
    private func listView(_ items: [ListItem]) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(items) { item in
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    switch item.marker {
                    case .bullet:
                        Text("•")
                            .font(.body.weight(.semibold))
                            .foregroundStyle(NexusTheme.accent(scheme))
                            .frame(minWidth: 12, alignment: .center)
                    case .ordered(let num):
                        Text("\(num).")
                            .font(.subheadline.monospacedDigit().weight(.medium))
                            .foregroundStyle(NexusTheme.textMuted(scheme))
                            .frame(minWidth: 18, alignment: .trailing)
                    case .task(let checked):
                        Image(systemName: checked ? "checkmark.square.fill" : "square")
                            .font(.subheadline)
                            .foregroundStyle(checked ? NexusTheme.green(scheme) : NexusTheme.textMuted(scheme))
                            .frame(minWidth: 16, alignment: .center)
                    }
                    inlineMarkdownText(item.content)
                        .font(.body)
                        .lineSpacing(3)
                        .foregroundStyle(NexusTheme.textPrimary(scheme))
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(.leading, CGFloat(min(item.indent, 3)) * 14)
            }
        }
    }

    @ViewBuilder
    private func tableView(headers: [String], rows: [[String]]) -> some View {
        let colCount = max(headers.count, rows.map(\.count).max() ?? 0)
        ScrollView(.horizontal, showsIndicators: true) {
            VStack(alignment: .leading, spacing: 0) {
                HStack(spacing: 0) {
                    ForEach(0..<colCount, id: \.self) { col in
                        let cell = col < headers.count ? headers[col] : ""
                        inlineMarkdownText(cell)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(NexusTheme.textPrimary(scheme))
                            .frame(minWidth: 88, maxWidth: 200, alignment: .leading)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 8)
                    }
                }
                .background(NexusTheme.surfaceHeader(scheme))

                ForEach(Array(rows.enumerated()), id: \.offset) { idx, row in
                    Divider().overlay(NexusTheme.border(scheme))
                    HStack(spacing: 0) {
                        ForEach(0..<colCount, id: \.self) { col in
                            let cell = col < row.count ? row[col] : ""
                            inlineMarkdownText(cell)
                                .font(.caption)
                                .foregroundStyle(NexusTheme.textPrimary(scheme))
                                .frame(minWidth: 88, maxWidth: 200, alignment: .leading)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 7)
                        }
                    }
                    .background(idx % 2 == 1 ? NexusTheme.surfaceZebra(scheme) : Color.clear)
                }
            }
        }
        .background(
            NexusTheme.panel(scheme),
            in: RoundedRectangle(cornerRadius: 10, style: .continuous)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(NexusTheme.border(scheme), lineWidth: 0.9)
        )
    }

    private func inlineMarkdownText(_ raw: String) -> Text {
        if let attributed = try? AttributedString(
            markdown: raw,
            options: AttributedString.MarkdownParsingOptions(
                interpretedSyntax: .inlineOnlyPreservingWhitespace
            )
        ) {
            return Text(attributed)
        }
        return Text(raw)
    }

    // MARK: - Block Markdown Parser

    private static func parseBlocks(_ input: String) -> [Block] {
        let lines = input.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n")
        var result: [Block] = []
        var nextId = 0
        var i = 0

        func bump() -> Int {
            let v = nextId
            nextId += 1
            return v
        }

        while i < lines.count {
            let line = lines[i]
            let trimmed = line.trimmingCharacters(in: .whitespaces)

            if trimmed.isEmpty {
                i += 1
                continue
            }

            // 1. Fenced code block (``` or ~~~)
            if let fence = openingFence(trimmed) {
                let lang = fence.language
                let marker = fence.marker
                i += 1
                var codeLines: [String] = []
                var isClosed = false
                while i < lines.count {
                    let curTrimmed = lines[i].trimmingCharacters(in: .whitespaces)
                    if curTrimmed.hasPrefix(marker) && curTrimmed.dropFirst(marker.count).trimmingCharacters(in: .whitespaces).isEmpty {
                        i += 1
                        isClosed = true
                        break
                    }
                    codeLines.append(lines[i])
                    i += 1
                }
                result.append(.code(id: bump(), language: lang, content: codeLines.joined(separator: "\n"), isClosed: isClosed))
                continue
            }

            // 2. Horizontal rule (---, ***, ___)
            if isHorizontalRule(trimmed) {
                result.append(.divider(id: bump()))
                i += 1
                continue
            }

            // 3. Heading (# .. ######)
            if let heading = parseHeading(trimmed) {
                result.append(.heading(id: bump(), level: heading.level, content: heading.content))
                i += 1
                continue
            }

            // 4. Blockquote (> ...)
            if trimmed.hasPrefix(">") {
                var quoteLines: [String] = []
                while i < lines.count {
                    let t = lines[i].trimmingCharacters(in: .whitespaces)
                    guard t.hasPrefix(">") else { break }
                    var body = String(t.dropFirst())
                    if body.hasPrefix(" ") { body.removeFirst() }
                    quoteLines.append(body)
                    i += 1
                }
                let joined = quoteLines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
                if !joined.isEmpty {
                    result.append(.quote(id: bump(), content: joined))
                }
                continue
            }

            // 5. Markdown Table (header row + separator row)
            if i + 1 < lines.count && isTableRow(trimmed) && isTableSeparator(lines[i + 1].trimmingCharacters(in: .whitespaces)) {
                let headers = splitTableCells(trimmed)
                i += 2
                var rows: [[String]] = []
                while i < lines.count {
                    let t = lines[i].trimmingCharacters(in: .whitespaces)
                    guard !t.isEmpty && isTableRow(t) else { break }
                    rows.append(splitTableCells(t))
                    i += 1
                }
                result.append(.table(id: bump(), headers: headers, rows: rows))
                continue
            }

            // 6. Lists (-, *, +, 1.)
            if parseListItem(line, id: 0) != nil {
                var items: [ListItem] = []
                var itemId = 0
                while i < lines.count {
                    if let parsed = parseListItem(lines[i], id: itemId) {
                        items.append(parsed)
                        itemId += 1
                        i += 1
                    } else {
                        break
                    }
                }
                result.append(.list(id: bump(), items: items))
                continue
            }

            // 7. Paragraph (consume consecutive ordinary lines)
            var paraLines: [String] = []
            while i < lines.count {
                let cur = lines[i]
                let curTrimmed = cur.trimmingCharacters(in: .whitespaces)
                if curTrimmed.isEmpty
                    || openingFence(curTrimmed) != nil
                    || isHorizontalRule(curTrimmed)
                    || parseHeading(curTrimmed) != nil
                    || curTrimmed.hasPrefix(">")
                    || parseListItem(cur, id: 0) != nil
                    || (i + 1 < lines.count && isTableRow(curTrimmed) && isTableSeparator(lines[i + 1].trimmingCharacters(in: .whitespaces)))
                {
                    break
                }
                paraLines.append(cur)
                i += 1
            }
            let paragraph = paraLines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
            if !paragraph.isEmpty {
                result.append(.paragraph(id: bump(), content: paragraph))
            }
        }

        return result
    }

    private static func openingFence(_ trimmed: String) -> (marker: String, language: String)? {
        for ch in ["`", "~"] {
            let prefix = String(repeating: ch, count: 3)
            if trimmed.hasPrefix(prefix) {
                var count = 0
                for c in trimmed {
                    if String(c) == ch { count += 1 } else { break }
                }
                let marker = String(repeating: ch, count: count)
                let lang = String(trimmed.dropFirst(count)).trimmingCharacters(in: .whitespaces)
                // Avoid mis-parsing inline ```code``` on a single line as a fence
                if ch == "`" && lang.contains("`") { return nil }
                return (marker, lang)
            }
        }
        return nil
    }

    private static func isHorizontalRule(_ trimmed: String) -> Bool {
        let stripped = trimmed.replacingOccurrences(of: " ", with: "")
        guard stripped.count >= 3 else { return false }
        return stripped.allSatisfy { $0 == "-" } || stripped.allSatisfy { $0 == "*" } || stripped.allSatisfy { $0 == "_" }
    }

    private static func parseHeading(_ trimmed: String) -> (level: Int, content: String)? {
        var hashes = 0
        for ch in trimmed {
            if ch == "#" { hashes += 1 } else { break }
        }
        guard hashes >= 1 && hashes <= 6 else { return nil }
        let rest = trimmed.dropFirst(hashes)
        guard rest.first == " " || rest.first == "\t" else { return nil }
        let content = rest.trimmingCharacters(in: .whitespaces)
        guard !content.isEmpty else { return nil }
        return (hashes, content)
    }

    private static func parseListItem(_ line: String, id: Int) -> ListItem? {
        var spaces = 0
        for ch in line {
            if ch == " " { spaces += 1 }
            else if ch == "\t" { spaces += 2 }
            else { break }
        }
        let indent = spaces / 2
        let trimmed = line.trimmingCharacters(in: .whitespaces)

        // Task list: - [x] or - [ ]
        for prefix in ["- [x] ", "- [X] ", "* [x] ", "* [X] "] {
            if trimmed.hasPrefix(prefix) {
                return ListItem(id: id, indent: indent, marker: .task(checked: true), content: String(trimmed.dropFirst(prefix.count)))
            }
        }
        for prefix in ["- [ ] ", "* [ ] "] {
            if trimmed.hasPrefix(prefix) {
                return ListItem(id: id, indent: indent, marker: .task(checked: false), content: String(trimmed.dropFirst(prefix.count)))
            }
        }

        // Unordered bullet: - , * , +
        for prefix in ["- ", "* ", "+ "] {
            if trimmed.hasPrefix(prefix) {
                let body = String(trimmed.dropFirst(prefix.count)).trimmingCharacters(in: .whitespaces)
                if !body.isEmpty {
                    return ListItem(id: id, indent: indent, marker: .bullet, content: body)
                }
            }
        }

        // Ordered list: 1. item
        if let dotIdx = trimmed.firstIndex(of: ".") {
            let numPart = trimmed[..<dotIdx]
            if !numPart.isEmpty && numPart.count <= 4 && numPart.allSatisfy(\.isNumber) {
                let afterDot = trimmed[trimmed.index(after: dotIdx)...]
                if afterDot.first == " " || afterDot.first == "\t" {
                    let body = afterDot.trimmingCharacters(in: .whitespaces)
                    if !body.isEmpty {
                        return ListItem(id: id, indent: indent, marker: .ordered(String(numPart)), content: body)
                    }
                }
            }
        }

        return nil
    }

    private static func isTableRow(_ trimmed: String) -> Bool {
        trimmed.contains("|") && splitTableCells(trimmed).count >= 2
    }

    private static func isTableSeparator(_ trimmed: String) -> Bool {
        guard trimmed.contains("|") else { return false }
        let cells = splitTableCells(trimmed)
        guard cells.count >= 2 else { return false }
        return cells.allSatisfy { cell in
            let s = cell.trimmingCharacters(in: .whitespaces)
            guard s.count >= 2 else { return false }
            let core = s.trimmingCharacters(in: CharacterSet(charactersIn: ":"))
            return !core.isEmpty && core.allSatisfy { $0 == "-" }
        }
    }

    private static func splitTableCells(_ trimmed: String) -> [String] {
        var s = trimmed
        if s.hasPrefix("|") { s.removeFirst() }
        if s.hasSuffix("|") { s.removeLast() }
        return s.split(separator: "|", omittingEmptySubsequences: false)
            .map { $0.trimmingCharacters(in: .whitespaces) }
    }
}

private struct CodeBlockCard: View {
    let language: String
    let code: String
    @Environment(\.colorScheme) private var scheme
    @State private var copied = false

    private var displayLanguage: String {
        let lower = language.lowercased()
        switch lower {
        case "": return "代码"
        case "ts", "typescript": return "TypeScript"
        case "tsx": return "TSX"
        case "js", "javascript": return "JavaScript"
        case "jsx": return "JSX"
        case "py", "python": return "Python"
        case "rs", "rust": return "Rust"
        case "swift": return "Swift"
        case "go", "golang": return "Go"
        case "sh", "bash", "zsh", "shell": return "Shell"
        case "json": return "JSON"
        case "yaml", "yml": return "YAML"
        case "sql": return "SQL"
        case "mermaid": return "Mermaid"
        default: return language
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text(displayLanguage)
                    .font(.caption2.monospaced().weight(.semibold))
                    .foregroundStyle(NexusTheme.textMuted(scheme))
                    .padding(.leading, 10)
                Spacer()
                Button {
                    #if canImport(UIKit)
                    UIPasteboard.general.string = code
                    #endif
                    copied = true
                    Task {
                        try? await Task.sleep(nanoseconds: 1_500_000_000)
                        copied = false
                    }
                } label: {
                    Label(copied ? "已复制" : "复制", systemImage: copied ? "checkmark" : "doc.on.doc")
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(copied ? NexusTheme.green(scheme) : NexusTheme.textMuted(scheme))
                        .padding(.horizontal, 10)
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(copied ? "已复制代码" : "复制代码")
            }
            .frame(minHeight: 38)
            .background(NexusTheme.surfaceHeader(scheme))

            Divider().overlay(NexusTheme.border(scheme))

            ScrollView(.horizontal, showsIndicators: true) {
                Text(code)
                    .font(.system(.caption, design: .monospaced))
                    .foregroundStyle(NexusTheme.textPrimary(scheme))
                    .textSelection(.enabled)
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .background(
            scheme == .dark ? Color.black.opacity(0.45) : Color.black.opacity(0.05),
            in: RoundedRectangle(cornerRadius: 10, style: .continuous)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(NexusTheme.border(scheme), lineWidth: 1)
        )
    }
}

// MARK: - Offline Native Mermaid Diagram Card (WKWebView + bundled mermaid.min.js)

private struct MermaidDiagramCard: View {
    let code: String
    var isGenerating: Bool = false
    @Environment(\.colorScheme) private var scheme
    @State private var showSource = false
    @State private var showFullscreen = false
    @State private var copied = false
    @State private var renderHeight: CGFloat = 210
    @State private var renderFailed = false
    @State private var renderReady = false
    @State private var isClippedTall = false
    @State private var renderAttempt = 0

    private var cardBackground: Color {
        scheme == .dark ? Color(red: 0.06, green: 0.08, blue: 0.12) : Color(red: 0.97, green: 0.98, blue: 1.0)
    }

    private var title: String {
        let first = code
            .components(separatedBy: .newlines)
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .first(where: { !$0.isEmpty && !$0.hasPrefix("%%") })?
            .lowercased() ?? ""
        if first.hasPrefix("flowchart") || first.hasPrefix("graph") { return "Mermaid · 流程图" }
        if first.hasPrefix("sequencediagram") { return "Mermaid · 时序图" }
        if first.hasPrefix("statediagram") { return "Mermaid · 状态图" }
        if first.hasPrefix("classdiagram") { return "Mermaid · 类图" }
        if first.hasPrefix("erdiagram") { return "Mermaid · ER 图" }
        if first.hasPrefix("gantt") { return "Mermaid · 甘特图" }
        if first.hasPrefix("mindmap") { return "Mermaid · 思维导图" }
        if first.hasPrefix("architecture") { return "Mermaid · 架构图" }
        return "Mermaid 图表"
    }

    private func retryDiagramRender() {
        showSource = false
        renderFailed = false
        renderReady = false
        isClippedTall = false
        renderAttempt += 1
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 2) {
                HStack(spacing: 5) {
                    Image(systemName: "point.3.connected.trianglepath.dotted")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(NexusTheme.accent(scheme))
                    Text(title)
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(NexusTheme.textMuted(scheme))
                        .lineLimit(1)
                }
                .padding(.leading, 10)

                Spacer(minLength: 4)

                if !isGenerating {
                    Button {
                        if showSource {
                            retryDiagramRender()
                        } else {
                            showSource = true
                        }
                    } label: {
                        Text(showSource ? "图表" : "源码")
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(NexusTheme.textMuted(scheme))
                            .padding(.horizontal, 8)
                            .frame(minWidth: 44, minHeight: 44)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(showSource ? "切换为图表视图" : "查看 Mermaid 源码")
                }

                #if canImport(WebKit) && canImport(UIKit)
                if !isGenerating && !showSource && !renderFailed {
                    Button {
                        showFullscreen = true
                    } label: {
                        Image(systemName: "arrow.up.left.and.arrow.down.right")
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(NexusTheme.textMuted(scheme))
                            .frame(minWidth: 44, minHeight: 44)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("全屏查看图表")
                }
                #endif

                Button {
                    #if canImport(UIKit)
                    UIPasteboard.general.string = code
                    #endif
                    copied = true
                    Task {
                        try? await Task.sleep(nanoseconds: 1_500_000_000)
                        copied = false
                    }
                } label: {
                    Label(copied ? "已复制" : "复制", systemImage: copied ? "checkmark" : "doc.on.doc")
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(copied ? NexusTheme.green(scheme) : NexusTheme.textMuted(scheme))
                        .padding(.horizontal, 8)
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(copied ? "已复制图表源码" : "复制图表源码")
            }
            .frame(minHeight: 40)
            .background(NexusTheme.surfaceHeader(scheme))

            Divider().overlay(NexusTheme.border(scheme))

            #if canImport(WebKit) && canImport(UIKit)
            if isGenerating {
                VStack(alignment: .leading, spacing: 6) {
                    HStack(spacing: 8) {
                        ProgressView()
                            .controlSize(.mini)
                        Text("图表生成中…")
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(NexusTheme.textMuted(scheme))
                    }
                    .padding(.horizontal, 10)
                    .padding(.top, 8)

                    ScrollView(.horizontal, showsIndicators: true) {
                        Text(code)
                            .font(.system(.caption, design: .monospaced))
                            .foregroundStyle(NexusTheme.textPrimary(scheme))
                            .textSelection(.enabled)
                            .padding(10)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
            } else if showSource || renderFailed {
                VStack(alignment: .leading, spacing: 6) {
                    if renderFailed && !showSource {
                        HStack(spacing: 8) {
                            Text("图表语法暂未完整或渲染失败，当前展示源码")
                                .font(.caption2)
                                .foregroundStyle(NexusTheme.textMuted(scheme))
                            Spacer(minLength: 4)
                            Button {
                                retryDiagramRender()
                            } label: {
                                Label("重试渲染", systemImage: "arrow.clockwise")
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(NexusTheme.accent(scheme))
                                    .padding(.horizontal, 8)
                                    .frame(minWidth: 44, minHeight: 44)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("重试渲染 Mermaid 图表")
                        }
                        .padding(.leading, 10)
                        .padding(.trailing, 4)
                        .padding(.top, 4)
                    }
                    ScrollView(.horizontal, showsIndicators: true) {
                        Text(code)
                            .font(.system(.caption, design: .monospaced))
                            .foregroundStyle(NexusTheme.textPrimary(scheme))
                            .textSelection(.enabled)
                            .padding(10)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
            } else {
                ZStack(alignment: .bottomTrailing) {
                    MermaidWebView(
                        code: code,
                        isDark: scheme == .dark,
                        interactive: false,
                        attempt: renderAttempt,
                        onMetrics: { height, failed in
                            renderReady = true
                            renderFailed = failed
                            isClippedTall = !failed && height > 460
                            if !failed && height > 40 {
                                renderHeight = min(max(height, 140), 460)
                            }
                        }
                    )
                    .frame(height: renderHeight)
                    .allowsHitTesting(false)

                    if renderReady && !renderFailed && isClippedTall {
                        VStack(spacing: 0) {
                            Spacer()
                            ZStack(alignment: .bottom) {
                                LinearGradient(
                                    colors: [cardBackground.opacity(0), cardBackground.opacity(0.95)],
                                    startPoint: .top,
                                    endPoint: .bottom
                                )
                                .frame(height: 68)

                                HStack(spacing: 5) {
                                    Image(systemName: "arrow.up.left.and.arrow.down.right")
                                        .font(.caption2.weight(.semibold))
                                    Text("点击全屏查看完整图表")
                                        .font(.caption2.weight(.semibold))
                                }
                                .foregroundStyle(NexusTheme.accent(scheme))
                                .padding(.horizontal, 12)
                                .padding(.vertical, 6)
                                .background(
                                    NexusTheme.panel(scheme).opacity(0.96),
                                    in: Capsule()
                                )
                                .overlay(
                                    Capsule().strokeBorder(NexusTheme.accent(scheme).opacity(0.4), lineWidth: 0.9)
                                )
                                .padding(.bottom, 10)
                            }
                        }
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                    } else if renderReady && !renderFailed {
                        HStack(spacing: 4) {
                            Image(systemName: "arrow.up.left.and.arrow.down.right")
                                .font(.caption2.weight(.semibold))
                            Text("点击放大")
                                .font(.caption2.weight(.medium))
                        }
                        .foregroundStyle(NexusTheme.textMuted(scheme))
                        .padding(.horizontal, 9)
                        .padding(.vertical, 5)
                        .background(
                            NexusTheme.panel(scheme).opacity(0.92),
                            in: Capsule()
                        )
                        .overlay(
                            Capsule().strokeBorder(NexusTheme.border(scheme), lineWidth: 0.8)
                        )
                        .padding(10)
                    }

                    if !renderReady {
                        HStack(spacing: 8) {
                            ProgressView()
                                .controlSize(.small)
                            Text("正在渲染图表…")
                                .font(.caption)
                                .foregroundStyle(NexusTheme.textMuted(scheme))
                        }
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                    }
                }
                .contentShape(Rectangle())
                .onTapGesture {
                    if renderReady && !renderFailed {
                        showFullscreen = true
                    }
                }
            }
            #else
            ScrollView(.horizontal, showsIndicators: true) {
                Text(code)
                    .font(.system(.caption, design: .monospaced))
                    .foregroundStyle(NexusTheme.textPrimary(scheme))
                    .padding(10)
            }
            #endif
        }
        .background(
            cardBackground,
            in: RoundedRectangle(cornerRadius: 12, style: .continuous)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(NexusTheme.border(scheme), lineWidth: 1)
        )
        .onChange(of: code) { _, _ in
            renderFailed = false
            renderReady = false
            isClippedTall = false
        }
        .onChange(of: isGenerating) { _, generating in
            if !generating {
                renderFailed = false
                renderReady = false
                isClippedTall = false
            }
        }
        #if canImport(WebKit) && canImport(UIKit)
        .fullScreenCover(isPresented: $showFullscreen) {
            NavigationStack {
                MermaidWebView(
                    code: code,
                    isDark: scheme == .dark,
                    interactive: true,
                    attempt: renderAttempt,
                    onMetrics: { _, _ in }
                )
                .background(
                    (scheme == .dark ? Color(red: 0.05, green: 0.07, blue: 0.10) : Color(red: 0.97, green: 0.98, blue: 1.0))
                        .ignoresSafeArea()
                )
                .navigationTitle(title)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .topBarLeading) {
                        Text("双指缩放 · 拖动查看")
                            .font(.caption)
                            .foregroundStyle(NexusTheme.textMuted(scheme))
                    }
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("完成") { showFullscreen = false }
                            .fontWeight(.semibold)
                    }
                }
            }
        }
        #endif
    }
}

#if canImport(WebKit) && canImport(UIKit)
private final class WeakMermaidScriptProxy: NSObject, WKScriptMessageHandler {
    weak var target: WKScriptMessageHandler?
    init(_ target: WKScriptMessageHandler) { self.target = target }
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.userContentController(userContentController, didReceive: message)
    }
}

private struct MermaidWebView: UIViewRepresentable {
    let code: String
    let isDark: Bool
    let interactive: Bool
    var attempt: Int = 0
    let onMetrics: (CGFloat, Bool) -> Void

    final class Coordinator: NSObject, WKScriptMessageHandler {
        var lastSignature = ""
        var onMetrics: (CGFloat, Bool) -> Void
        var debounceWork: DispatchWorkItem?

        init(onMetrics: @escaping (CGFloat, Bool) -> Void) {
            self.onMetrics = onMetrics
        }

        func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
            guard message.name == "mermaidBridge", let dict = message.body as? [String: Any] else { return }
            let failed = (dict["failed"] as? Bool) ?? false
            let height = (dict["height"] as? Double) ?? 200
            DispatchQueue.main.async {
                self.onMetrics(CGFloat(height), failed)
            }
        }
    }

    func makeCoordinator() -> Coordinator {
        Coordinator(onMetrics: onMetrics)
    }

    func makeUIView(context: Context) -> WKWebView {
        let contentController = WKUserContentController()
        contentController.add(WeakMermaidScriptProxy(context.coordinator), name: "mermaidBridge")

        let config = WKWebViewConfiguration()
        config.userContentController = contentController

        let webView = WKWebView(frame: .zero, configuration: config)
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.scrollView.backgroundColor = .clear
        webView.isUserInteractionEnabled = interactive
        webView.scrollView.bounces = interactive
        webView.scrollView.isScrollEnabled = interactive
        webView.scrollView.bouncesZoom = interactive
        webView.scrollView.minimumZoomScale = interactive ? 0.5 : 1.0
        webView.scrollView.maximumZoomScale = interactive ? 5.0 : 1.0
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        context.coordinator.onMetrics = onMetrics
        let signature = "\(isDark ? "D" : "L"):\(interactive ? "I" : "C"):\(attempt):\(code)"
        guard context.coordinator.lastSignature != signature else { return }
        context.coordinator.lastSignature = signature

        context.coordinator.debounceWork?.cancel()
        let html = Self.buildHTML(code: code, isDark: isDark, interactive: interactive)
        let work = DispatchWorkItem { [weak webView] in
            webView?.loadHTMLString(html, baseURL: Bundle.main.resourceURL)
        }
        context.coordinator.debounceWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + (interactive ? 0.0 : 0.22), execute: work)
    }

    static func dismantleUIView(_ uiView: WKWebView, coordinator: Coordinator) {
        coordinator.debounceWork?.cancel()
        uiView.configuration.userContentController.removeScriptMessageHandler(forName: "mermaidBridge")
    }

    private static func buildHTML(code: String, isDark: Bool, interactive: Bool) -> String {
        let jsonData = (try? JSONSerialization.data(withJSONObject: [code])) ?? Data("[\"\"]".utf8)
        let jsonArray = String(data: jsonData, encoding: .utf8) ?? "[\"\"]"

        let dotColor = isDark ? "rgba(218,232,255,0.045)" : "rgba(40,68,110,0.07)"
        let bgColor = isDark ? "#0d121b" : "#f7fafe"
        let viewport = interactive
            ? "width=device-width, initial-scale=1.0, minimum-scale=0.5, maximum-scale=5.0, user-scalable=yes"
            : "width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no"

        let themeVars: String = isDark ? """
        {
          darkMode: true,
          background: 'transparent',
          fontFamily: '-apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif',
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
          noteTextColor: '#e4eeff'
        }
        """ : """
        {
          darkMode: false,
          background: 'transparent',
          fontFamily: '-apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif',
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
          noteTextColor: '#3c2e12'
        }
        """

        let strokeSubtle = isDark ? "rgba(116,166,245,0.36)" : "rgba(76,130,216,0.42)"
        let labelBg = isDark ? "rgba(16,21,32,0.92)" : "rgba(255,255,255,0.92)"

        return """
        <!doctype html>
        <html>
        <head>
          <meta charset="utf-8" />
          <meta name="viewport" content="\(viewport)" />
          <style>
            * { box-sizing: border-box; }
            html, body {
              margin: 0;
              padding: 0;
              width: 100%;
              min-height: 100%;
              background-color: \(bgColor);
              background-image: radial-gradient(\(dotColor) 1px, transparent 1px);
              background-size: 16px 16px;
              overflow: \(interactive ? "auto" : "hidden");
              -webkit-text-size-adjust: 100%;
            }
            #stage {
              padding: \(interactive ? "20px 14px" : "14px 10px");
              display: \(interactive ? "block" : "flex");
              \(interactive ? "width: max-content; min-width: 100%;" : "justify-content: center; align-items: flex-start; width: 100%;")
            }
            #stage svg {
              max-width: \(interactive ? "none" : "100%");
              height: auto;
              display: block;
              \(interactive ? "margin: 0 auto;" : "")
            }
          </style>
          <script src="mermaid.min.js"></script>
        </head>
        <body>
          <div id="stage"></div>
          <script>
            (async function() {
              const post = (height, failed) => {
                try {
                  window.webkit.messageHandlers.mermaidBridge.postMessage({ height, failed });
                } catch (_) {}
              };
              try {
                if (typeof mermaid === 'undefined') {
                  post(160, true);
                  return;
                }
                const source = (\(jsonArray))[0] || '';
                mermaid.initialize({
                  startOnLoad: false,
                  securityLevel: 'strict',
                  suppressErrorRendering: true,
                  theme: 'base',
                  themeVariables: \(themeVars),
                  flowchart: { htmlLabels: false, curve: 'basis', padding: 16, nodeSpacing: 38, rankSpacing: 44, wrappingWidth: 200 },
                  sequence: { mirrorActors: false, actorMargin: 48, messageMargin: 32 }
                });
                const { svg } = await mermaid.render('ios-mermaid-1', source);
                const stage = document.getElementById('stage');
                stage.innerHTML = svg;
                const svgEl = stage.querySelector('svg');
                if (!svgEl) { post(160, true); return; }
                svgEl.querySelectorAll('g.node rect, g.actor rect').forEach(r => {
                  if (!r.getAttribute('rx')) { r.setAttribute('rx', '10'); r.setAttribute('ry', '10'); }
                });
                svgEl.querySelectorAll('g.cluster rect').forEach(r => {
                  r.setAttribute('rx', '12'); r.setAttribute('ry', '12');
                });
                if (\(isDark ? "true" : "false")) {
                  const parseRgb = (raw) => {
                    if (!raw) return null;
                    const s = String(raw).trim().toLowerCase();
                    if (!s || s === 'none' || s === 'transparent' || s.startsWith('url(')) return null;
                    const h3 = s.match(/^#([0-9a-f]{3})$/);
                    if (h3) { const h = h3[1]; return [parseInt(h[0]+h[0],16), parseInt(h[1]+h[1],16), parseInt(h[2]+h[2],16)]; }
                    const h6 = s.match(/^#([0-9a-f]{6})/);
                    if (h6) { const h = h6[1]; return [parseInt(h.slice(0,2),16), parseInt(h.slice(2,4),16), parseInt(h.slice(4,6),16)]; }
                    const m = s.match(/^rgba?\\(\\s*(\\d+)\\s*,\\s*(\\d+)\\s*,\\s*(\\d+)/);
                    return m ? [+m[1], +m[2], +m[3]] : null;
                  };
                  const lum = ([r,g,b]) => (0.299*r + 0.587*g + 0.114*b) / 255;
                  const toHsl = ([r0,g0,b0]) => {
                    const r=r0/255, g=g0/255, b=b0/255, mx=Math.max(r,g,b), mn=Math.min(r,g,b), l=(mx+mn)/2;
                    if (mx === mn) return [215, 0, l*100];
                    const d=mx-mn, s=l>0.5 ? d/(2-mx-mn) : d/(mx+mn);
                    let h = mx===r ? (g-b)/d+(g<b?6:0) : mx===g ? (b-r)/d+2 : (r-g)/d+4;
                    return [Math.round(h*60), Math.round(s*100), Math.round(l*100)];
                  };
                  const colorOf = (el, p) => parseRgb(el.style && el.style[p]) || parseRgb(el.getAttribute(p));
                  svgEl.querySelectorAll('g.cluster').forEach(cluster => {
                    const rect = cluster.querySelector(':scope > rect');
                    if (!rect) return;
                    const rgb = colorOf(rect, 'fill');
                    let titleColor = '#b9ccec';
                    if (rgb && lum(rgb) > 0.46) {
                      const [h, s] = toHsl(rgb);
                      if (s < 10) {
                        rect.style.fill = '#131a27';
                        rect.style.stroke = '#344766';
                        titleColor = '#cad7ec';
                      } else {
                        rect.style.fill = `hsl(${h}, ${Math.min(s, 36)}%, 13%)`;
                        rect.style.stroke = `hsl(${h}, ${Math.min(s, 55)}%, 40%)`;
                        titleColor = `hsl(${h}, ${Math.min(s, 72)}%, 80%)`;
                      }
                      rect.style.strokeWidth = '1.25px';
                      rect.style.strokeDasharray = 'none';
                    }
                    cluster.querySelectorAll(':scope > g.cluster-label text, :scope > g.cluster-label tspan').forEach(t => {
                      t.style.fill = titleColor;
                    });
                  });
                  svgEl.querySelectorAll('g.node').forEach(node => {
                    node.querySelectorAll('rect, polygon, circle, ellipse, path').forEach(sh => {
                      const rgb = colorOf(sh, 'fill');
                      if (rgb && lum(rgb) > 0.48) {
                        const [h, s] = toHsl(rgb);
                        const hue = s < 10 ? 216 : h;
                        sh.style.fill = `hsl(${hue}, ${s < 10 ? 18 : Math.min(s, 42)}%, 19%)`;
                        sh.style.stroke = `hsl(${hue}, ${s < 10 ? 34 : Math.min(s, 62)}%, 52%)`;
                      }
                      const srgb = colorOf(sh, 'stroke');
                      if (srgb && lum(srgb) < 0.26) sh.style.stroke = '#5377ad';
                    });
                    node.querySelectorAll('text, tspan').forEach(t => {
                      const trgb = colorOf(t, 'fill');
                      if (!trgb || lum(trgb) < 0.55) t.style.fill = '#edf3ff';
                    });
                  });
                  svgEl.querySelectorAll('.edgePath path, .flowchart-link').forEach(e => {
                    const srgb = colorOf(e, 'stroke');
                    if (srgb && lum(srgb) < 0.28) e.style.stroke = '#6d8bb8';
                  });
                }
                const style = document.createElementNS('http://www.w3.org/2000/svg', 'style');
                style.textContent = `
                  * { filter: none !important; }
                  text, tspan { font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; }
                  .node rect, .node polygon, .node circle, .node ellipse, .node path { stroke-width: 1.3px; }
                  .cluster rect { stroke-width: 1.15px; stroke: \(strokeSubtle); }
                  .cluster-label text, .cluster-label tspan { font-weight: 600; font-size: 12.5px; }
                  .edgePath .path { stroke-width: 1.45px; }
                  .edgeLabel rect { rx: 6; ry: 6; fill: \(labelBg); }
                `;
                svgEl.insertBefore(style, svgEl.firstChild);
                requestAnimationFrame(() => {
                  const rect = stage.getBoundingClientRect();
                  post(Math.ceil(rect.height), false);
                });
              } catch (e) {
                post(160, true);
              }
            })();
          </script>
        </body>
        </html>
        """
    }
}
#endif
