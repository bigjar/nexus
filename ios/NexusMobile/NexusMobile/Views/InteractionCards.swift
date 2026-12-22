import NexusCore
import SwiftUI

struct ApprovalCardView: View {
    let interaction: PendingInteraction
    let isSubmitting: Bool
    let onDecide: (_ approved: Bool, _ scope: String?) -> Void

    @Environment(\.colorScheme) private var scheme

    private var isPermissionRequest: Bool {
        interaction.permissionRequest == true
    }

    private var isHighRisk: Bool {
        isPermissionRequest
            || interaction.risk == "permissions"
            || interaction.network == true
    }

    private var riskLabel: String {
        switch interaction.risk {
        case "write": return "文件写入"
        case "permissions": return "高风险权限"
        default: return isPermissionRequest ? "额外权限" : "命令/工具"
        }
    }

    private var riskTint: Color {
        isHighRisk ? NexusTheme.danger(scheme) : NexusTheme.amber(scheme)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                Image(systemName: isHighRisk ? "exclamationmark.shield.fill" : "hand.raised.fill")
                    .foregroundStyle(riskTint)
                Text("电脑端等待审批")
                    .font(.subheadline.weight(.bold))
                    .foregroundStyle(NexusTheme.textPrimary(scheme))
                Spacer()
                Text(riskLabel)
                    .font(.caption2.weight(.semibold))
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(riskTint.opacity(0.18), in: Capsule())
                    .foregroundStyle(riskTint)
            }

            if isHighRisk {
                HStack(alignment: .top, spacing: 6) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.caption)
                        .foregroundStyle(NexusTheme.danger(scheme))
                    Text("此操作请求扩展文件系统或网络权限，请核对路径后再批准。")
                        .font(.caption)
                        .foregroundStyle(NexusTheme.danger(scheme))
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(NexusTheme.danger(scheme).opacity(0.10), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            }

            if let tool = interaction.tool {
                Text(tool)
                    .font(.caption.monospaced().weight(.semibold))
                    .foregroundStyle(NexusTheme.accent(scheme))
            }

            if let summary = interaction.summary, !summary.isEmpty {
                Text(summary)
                    .font(.footnote)
                    .foregroundStyle(NexusTheme.textPrimary(scheme))
                    .textSelection(.enabled)
            }

            if let paths = interaction.permissionPaths, !paths.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(paths, id: \.path) { item in
                        HStack(spacing: 6) {
                            Image(systemName: item.write == true ? "pencil.line" : "doc.text")
                                .font(.caption2)
                                .foregroundStyle(item.write == true ? NexusTheme.danger(scheme) : NexusTheme.textMuted(scheme))
                            Text(item.path)
                                .font(.caption2.monospaced())
                                .foregroundStyle(NexusTheme.textPrimary(scheme))
                                .lineLimit(2)
                        }
                    }
                    if interaction.network == true {
                        Label("包含网络访问权限", systemImage: "network")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(NexusTheme.danger(scheme))
                    }
                }
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(NexusTheme.raised(scheme), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            }

            if let diff = interaction.diff, !diff.isEmpty {
                ScrollView([.horizontal, .vertical]) {
                    VStack(alignment: .leading, spacing: 1) {
                        ForEach(Array(diff.components(separatedBy: .newlines).enumerated()), id: \.offset) { _, line in
                            Text(line.isEmpty ? " " : line)
                                .font(.system(.caption2, design: .monospaced))
                                .foregroundStyle(diffColor(line))
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                    }
                    .padding(10)
                }
                .frame(maxHeight: 190)
                .background(Color.black.opacity(scheme == .dark ? 0.45 : 0.05), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            }

            if isSubmitting {
                HStack(spacing: 8) {
                    ProgressView()
                    Text("正在提交审批决定…")
                        .font(.footnote)
                        .foregroundStyle(NexusTheme.textMuted(scheme))
                }
                .padding(.top, 4)
            } else {
                VStack(spacing: 8) {
                    HStack(spacing: 10) {
                        Button(role: .destructive) {
                            onDecide(false, isPermissionRequest ? "turn" : "once")
                        } label: {
                            Text("拒绝")
                                .font(.subheadline.weight(.semibold))
                                .lineLimit(1)
                                .frame(maxWidth: .infinity, minHeight: 28)
                                .padding(.vertical, 6)
                        }
                        .buttonStyle(.bordered)
                        .tint(NexusTheme.danger(scheme))

                        Button {
                            onDecide(true, isPermissionRequest ? "turn" : "once")
                        } label: {
                            Text(isPermissionRequest ? "本轮允许" : "允许一次")
                                .font(.subheadline.weight(.semibold))
                                .lineLimit(1)
                                .minimumScaleFactor(0.85)
                                .frame(maxWidth: .infinity, minHeight: 28)
                                .padding(.vertical, 6)
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(NexusTheme.green(scheme))
                    }

                    Button {
                        onDecide(true, isPermissionRequest ? "session" : "run")
                    } label: {
                        Text(isPermissionRequest ? "本聊天全部允许" : "本任务全部允许")
                            .font(.subheadline.weight(.medium))
                            .lineLimit(1)
                            .frame(maxWidth: .infinity, minHeight: 26)
                            .padding(.vertical, 6)
                    }
                    .buttonStyle(.bordered)
                    .tint(NexusTheme.accent(scheme))
                }
            }
        }
        .padding(14)
        .background(NexusTheme.panel(scheme), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(riskTint.opacity(0.55), lineWidth: 1.2)
        )
    }

    private func diffColor(_ line: String) -> Color {
        if line.hasPrefix("+") && !line.hasPrefix("+++") {
            return NexusTheme.green(scheme)
        }
        if line.hasPrefix("-") && !line.hasPrefix("---") {
            return NexusTheme.danger(scheme)
        }
        if line.hasPrefix("@@") {
            return NexusTheme.accent(scheme)
        }
        return NexusTheme.textPrimary(scheme)
    }
}

struct QuestionCardView: View {
    let interaction: PendingInteraction
    let isSubmitting: Bool
    let onSubmit: ([String: String]) -> Void

    @Environment(\.colorScheme) private var scheme
    @State private var selectedOptions: [String: String] = [:]
    @State private var customInputs: [String: String] = [:]

    private var questions: [RemoteQuestion] {
        interaction.questions ?? []
    }

    private func effectiveAnswer(for questionId: String) -> String {
        let custom = customInputs[questionId]?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !custom.isEmpty { return custom }
        return selectedOptions[questionId]?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    }

    private var allAnswered: Bool {
        !questions.isEmpty && questions.allSatisfy { q in
            !effectiveAnswer(for: q.id).isEmpty
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 8) {
                Image(systemName: "questionmark.bubble.fill")
                    .foregroundStyle(NexusTheme.accent(scheme))
                Text("电脑端需要你的回答")
                    .font(.subheadline.weight(.bold))
                    .foregroundStyle(NexusTheme.textPrimary(scheme))
            }

            ForEach(questions) { q in
                let customText = customInputs[q.id] ?? ""
                let hasCustom = !customText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty

                VStack(alignment: .leading, spacing: 8) {
                    if let header = q.header, !header.isEmpty {
                        Text(header)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(NexusTheme.accent(scheme))
                    }
                    Text(q.question)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(NexusTheme.textPrimary(scheme))

                    if let options = q.options, !options.isEmpty {
                        VStack(spacing: 6) {
                            ForEach(options) { option in
                                let selected = !hasCustom && selectedOptions[q.id] == option.label
                                Button {
                                    selectedOptions[q.id] = option.label
                                    customInputs[q.id] = ""
                                } label: {
                                    HStack(alignment: .top, spacing: 8) {
                                        Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                                            .foregroundStyle(selected ? NexusTheme.accent(scheme) : NexusTheme.textMuted(scheme))
                                        VStack(alignment: .leading, spacing: 2) {
                                            Text(option.label)
                                                .font(.subheadline.weight(.medium))
                                                .foregroundStyle(NexusTheme.textPrimary(scheme))
                                            if let desc = option.description, !desc.isEmpty {
                                                Text(desc)
                                                    .font(.caption)
                                                    .foregroundStyle(NexusTheme.textMuted(scheme))
                                            }
                                        }
                                        Spacer(minLength: 0)
                                    }
                                    .padding(10)
                                    .frame(minHeight: 44, alignment: .leading)
                                    .background(
                                        selected ? NexusTheme.accent(scheme).opacity(0.14) : NexusTheme.raised(scheme),
                                        in: RoundedRectangle(cornerRadius: 10, style: .continuous)
                                    )
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                                            .strokeBorder(selected ? NexusTheme.accent(scheme).opacity(0.6) : .clear, lineWidth: 1)
                                    )
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }

                    TextField(
                        (q.options?.isEmpty == false) ? "或输入自定义回答…" : "请输入你的回答…",
                        text: Binding(
                            get: { customInputs[q.id] ?? "" },
                            set: { next in
                                customInputs[q.id] = next
                                if !next.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                                    selectedOptions.removeValue(forKey: q.id)
                                }
                            }
                        )
                    )
                    .font(.subheadline)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 10)
                    .background(NexusTheme.raised(scheme), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                            .strokeBorder(hasCustom ? NexusTheme.accent(scheme).opacity(0.6) : .clear, lineWidth: 1)
                    )
                }
            }

            Button {
                var result: [String: String] = [:]
                for q in questions {
                    result[q.id] = effectiveAnswer(for: q.id)
                }
                onSubmit(result)
            } label: {
                HStack {
                    if isSubmitting { ProgressView().tint(.white) }
                    Text(isSubmitting ? "正在提交…" : "提交回答")
                        .font(.subheadline.weight(.semibold))
                }
                .frame(maxWidth: .infinity, minHeight: 28)
                .padding(.vertical, 6)
            }
            .buttonStyle(.borderedProminent)
            .tint(NexusTheme.accent)
            .disabled(isSubmitting || !allAnswered)
        }
        .padding(14)
        .background(NexusTheme.panel(scheme), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(NexusTheme.accent(scheme).opacity(0.55), lineWidth: 1.2)
        )
        .onChange(of: interaction.id) { _, _ in
            selectedOptions = [:]
            customInputs = [:]
        }
    }
}
