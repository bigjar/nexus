import NexusCore
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers
#if canImport(UIKit)
import UIKit
#endif

struct ChatView: View {
    @Binding var activeThreadId: String?
    @Binding var draftProjectId: String?
    var isOverlayActive: Bool = false
    var onOpenProjectPicker: () -> Void
    var onOpenCreateProject: () -> Void

    @EnvironmentObject private var model: AppViewModel
    @Environment(\.colorScheme) private var scheme

    @State private var draft = ""
    @State private var sending = false
    @State private var sendError: String?
    @State private var stepExpansionOverrides: [String: Bool] = [:]
    @State private var copiedRunId: String?
    @State private var showPermissionSheet = false
    @State private var pendingFullAccessConfirm = false
    @State private var confirmFullAccess = false
    @State private var showModelSheet = false
    @State private var isBottomVisible = true
    @State private var userPausedAutoScroll = false
    @State private var pendingAttachments: [PendingAttachment] = []
    @State private var attachmentDataCache: [String: Data] = [:]
    @State private var uploadTasks: [String: Task<Void, Never>] = [:]
    @State private var selectedPhotoItems: [PhotosPickerItem] = []
    @State private var showPhotoPicker = false
    @State private var showCameraPicker = false
    @State private var showFileImporter = false
    @State private var previewAttachment: RemoteAttachment?
    @StateObject private var voice = VoiceInputController()
    @State private var holdToTalkActive = false
    @State private var holdToTalkCancelling = false
    @State private var holdToTalkPressing = false
    @State private var voiceHintMessage: String?
    @State private var voiceHintTask: Task<Void, Never>?
    @FocusState private var composerFocused: Bool

    private var isHoldToTalkOverlayVisible: Bool {
        holdToTalkActive || voice.isHoldToTalkActive
    }

    private var activePermission: PermissionMode {
        model.permissionMode(for: currentProjectId)
    }

    private var detail: DesktopThreadDetail? {
        guard let tid = activeThreadId else { return nil }
        return model.threadDetails[tid]
    }

    private var runs: [DesktopRunItem] {
        detail?.runs ?? []
    }

    private var activeRun: DesktopRunItem? {
        runs.last(where: { $0.isActive })
    }

    private var currentProjectId: String {
        detail?.thread.workspaceId
            ?? draftProjectId
            ?? model.defaultProject()?.id
            ?? "default"
    }

    private var currentProjectName: String {
        if let name = detail?.thread.projectName { return name }
        if let match = model.remoteProjects.first(where: { $0.id == currentProjectId }) {
            return match.name
        }
        return model.discoveredDevice?.target.name ?? currentProjectId
    }

    private var hasUploadingAttachment: Bool {
        pendingAttachments.contains { $0.isUploading }
    }

    private var hasFailedAttachment: Bool {
        pendingAttachments.contains { $0.error != nil }
    }

    private var canSend: Bool {
        let hasText = !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let hasReadyAttachments = !pendingAttachments.isEmpty && !hasUploadingAttachment && !hasFailedAttachment
        return (hasText || hasReadyAttachments)
            && !hasUploadingAttachment
            && !hasFailedAttachment
            && model.discoveredDevice != nil
            && model.supportsMirrorMode
            && activeRun == nil
            && !sending
    }

    var body: some View {
        ZStack(alignment: .bottom) {
            VStack(spacing: 0) {
                ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 20) {
                        if let tid = activeThreadId, model.loadingThreadIds.contains(tid), runs.isEmpty {
                            HStack(spacing: 10) {
                                ProgressView()
                                Text("正在同步对话…")
                                    .font(.subheadline)
                                    .foregroundStyle(NexusTheme.textMuted(scheme))
                            }
                            .frame(maxWidth: .infinity)
                            .padding(.top, 80)
                        } else if runs.isEmpty {
                            heroWelcomeView
                        } else {
                            ForEach(runs) { run in
                                runView(run)
                                    .id(run.id)
                            }
                        }

                        Color.clear
                            .frame(height: 12)
                            .id("bottom-anchor")
                            .onAppear {
                                isBottomVisible = true
                                userPausedAutoScroll = false
                            }
                            .onDisappear {
                                isBottomVisible = false
                            }
                    }
                    .padding(.horizontal, 16)
                    .padding(.top, 10)
                    .padding(.bottom, 8)
                }
                .scrollDismissesKeyboard(.interactively)
                .simultaneousGesture(
                    DragGesture(minimumDistance: 10)
                        .onChanged { value in
                            if !isBottomVisible && value.translation.height > 12 {
                                userPausedAutoScroll = true
                            }
                        }
                )
                .refreshable {
                    let tid = activeThreadId
                    await Task { @MainActor in
                        if let tid {
                            await model.loadThread(tid)
                        } else {
                            await model.refreshAll(forcePing: true)
                        }
                    }.value
                }
                .overlay(alignment: .bottom) {
                    if !isBottomVisible && !runs.isEmpty && (userPausedAutoScroll || activeRun == nil) {
                        Button {
                            userPausedAutoScroll = false
                            withAnimation(.easeOut(duration: 0.22)) {
                                proxy.scrollTo("bottom-anchor", anchor: .bottom)
                            }
                        } label: {
                            HStack(spacing: 5) {
                                Image(systemName: "arrow.down")
                                    .font(.caption.weight(.semibold))
                                Text("回到底部")
                                    .font(.caption.weight(.medium))
                            }
                            .foregroundStyle(NexusTheme.textPrimary(scheme))
                            .padding(.horizontal, 12)
                            .padding(.vertical, 7)
                            .background(
                                NexusTheme.panel(scheme, skin: model.skin),
                                in: Capsule()
                            )
                            .overlay(
                                Capsule()
                                    .strokeBorder(NexusTheme.border(scheme, skin: model.skin), lineWidth: 1)
                            )
                            .shadow(color: .black.opacity(scheme == .dark ? 0.35 : 0.12), radius: 8, y: 3)
                        }
                        .buttonStyle(.plain)
                        .padding(.bottom, 10)
                        .transition(.opacity.combined(with: .move(edge: .bottom)))
                    }
                }
                .animation(.easeInOut(duration: 0.18), value: isBottomVisible)
                .animation(.easeInOut(duration: 0.18), value: userPausedAutoScroll)
                .onChange(of: activeThreadId) { _, _ in
                    isBottomVisible = true
                    userPausedAutoScroll = false
                }
                .onChange(of: runs.count) { _, _ in
                    userPausedAutoScroll = false
                    withAnimation(.easeOut(duration: 0.2)) {
                        proxy.scrollTo("bottom-anchor", anchor: .bottom)
                    }
                }
                .onChange(of: runs.last?.streamingText?.count) { _, _ in
                    if !userPausedAutoScroll {
                        proxy.scrollTo("bottom-anchor", anchor: .bottom)
                    }
                }
                .onChange(of: runs.last?.steps?.count) { _, _ in
                    if !userPausedAutoScroll {
                        proxy.scrollTo("bottom-anchor", anchor: .bottom)
                    }
                }
                .onChange(of: runs.last?.answer?.count) { _, _ in
                    if !userPausedAutoScroll {
                        proxy.scrollTo("bottom-anchor", anchor: .bottom)
                    }
                }
                .onChange(of: runs.last?.pendingInteraction?.id) { _, _ in
                    userPausedAutoScroll = false
                    withAnimation(.easeOut(duration: 0.2)) {
                        proxy.scrollTo("bottom-anchor", anchor: .bottom)
                    }
                }
            }

            if let voiceError = voice.errorMessage {
                HStack(spacing: 8) {
                    Image(systemName: "mic.slash.fill")
                        .font(.caption)
                        .foregroundStyle(NexusTheme.danger(scheme))
                    Text(voiceError)
                        .font(.caption)
                        .foregroundStyle(NexusTheme.danger(scheme))
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 4)
                    if voice.permissionDenied {
                        Button("去设置") {
                            #if canImport(UIKit)
                            if let url = URL(string: UIApplication.openSettingsURLString) {
                                UIApplication.shared.open(url)
                            }
                            #endif
                        }
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NexusTheme.accent(scheme))
                        .frame(minHeight: 44)
                        .contentShape(Rectangle())
                        .padding(.vertical, -8)
                    }
                    Button {
                        voice.clearError()
                    } label: {
                        Image(systemName: "xmark")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(NexusTheme.textMuted(scheme))
                            .frame(minWidth: 44, minHeight: 44)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .padding(.vertical, -10)
                    .padding(.trailing, -10)
                    .accessibilityLabel("关闭语音错误提示")
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                .background(NexusTheme.danger(scheme).opacity(0.12), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                .padding(.horizontal, 14)
                .padding(.bottom, 6)
            }

            if let sendError {
                HStack(spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.caption)
                        .foregroundStyle(NexusTheme.danger(scheme))
                    Text(sendError)
                        .font(.caption)
                        .foregroundStyle(NexusTheme.danger(scheme))
                    Spacer()
                    Button {
                        self.sendError = nil
                    } label: {
                        Image(systemName: "xmark")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(NexusTheme.textMuted(scheme))
                            .frame(minWidth: 44, minHeight: 44)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .padding(.vertical, -10)
                    .padding(.trailing, -10)
                    .accessibilityLabel("关闭发送错误提示")
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                .background(NexusTheme.danger(scheme).opacity(0.12), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                .padding(.horizontal, 14)
                .padding(.bottom, 6)
            }

            if let voiceHintMessage {
                HStack(spacing: 6) {
                    Image(systemName: "waveform")
                        .font(.caption)
                        .foregroundStyle(NexusTheme.textMuted(scheme))
                    Text(voiceHintMessage)
                        .font(.caption.weight(.medium))
                        .foregroundStyle(NexusTheme.textPrimary(scheme))
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 7)
                .background(NexusTheme.panel(scheme, skin: model.skin), in: Capsule())
                .overlay(
                    Capsule().strokeBorder(NexusTheme.border(scheme, skin: model.skin), lineWidth: 0.8)
                )
                .shadow(color: .black.opacity(scheme == .dark ? 0.3 : 0.08), radius: 8, y: 2)
                .padding(.bottom, 8)
                .transition(.opacity.combined(with: .move(edge: .bottom)))
            }

            floatingComposer
        }

        if isHoldToTalkOverlayVisible {
            DoubaoHoldToTalkOverlay(
                liveTranscript: voice.liveTranscript,
                audioLevel: voice.audioLevel,
                levelHistory: voice.levelHistory,
                isCancelling: holdToTalkCancelling,
                isStarting: voice.isStarting && !voice.isRecording,
                isFinalizing: voice.isFinalizing
            )
            .transition(.opacity.combined(with: .move(edge: .bottom)))
            .allowsHitTesting(false)
            .zIndex(20)
        }
        }
        .animation(.spring(response: 0.28, dampingFraction: 0.88), value: isHoldToTalkOverlayVisible)
        .animation(.easeInOut(duration: 0.16), value: voiceHintMessage != nil)
        .onAppear {
            if draft.isEmpty {
                draft = model.cachedDraft(for: activeThreadId)
            }
        }
        .task(id: activeThreadId) {
            if let tid = activeThreadId {
                await model.loadThread(tid)
            }
        }
        .onChange(of: activeThreadId) { oldId, newId in
            model.saveDraft(draft, for: oldId)
            draft = model.cachedDraft(for: newId)
            resetHoldToTalkState()
            voice.stop(triggerHaptic: false)
            clearPendingAttachments()
        }
        .onChange(of: currentProjectId) { _, _ in
            clearPendingAttachments()
        }
        .onChange(of: activeRun?.id) { _, newId in
            if newId != nil {
                resetHoldToTalkState()
                voice.stop(triggerHaptic: false)
            }
        }
        .onChange(of: voice.errorMessage) { _, err in
            if err != nil {
                resetHoldToTalkState()
            }
        }
        .onDisappear {
            model.saveDraft(draft, for: activeThreadId)
            resetHoldToTalkState()
            voice.stop(triggerHaptic: false)
            voiceHintTask?.cancel()
            cancelAllUploads()
        }
        .photosPicker(
            isPresented: $showPhotoPicker,
            selection: $selectedPhotoItems,
            maxSelectionCount: max(1, AttachmentProcessor.maxFiles - pendingAttachments.count),
            matching: .images
        )
        .onChange(of: selectedPhotoItems) { _, items in
            guard !items.isEmpty else { return }
            selectedPhotoItems = []
            handlePickedPhotos(items)
        }
        .fileImporter(
            isPresented: $showFileImporter,
            allowedContentTypes: [.item],
            allowsMultipleSelection: true
        ) { result in
            handleImportedFiles(result)
        }
        #if canImport(UIKit)
        .fullScreenCover(isPresented: $showCameraPicker) {
            CameraPicker(
                onCapture: { image in
                    showCameraPicker = false
                    handleCapturedPhoto(image)
                },
                onCancel: {
                    showCameraPicker = false
                }
            )
            .ignoresSafeArea()
        }
        #endif
        .sheet(isPresented: $showPermissionSheet, onDismiss: {
            if pendingFullAccessConfirm {
                pendingFullAccessConfirm = false
                confirmFullAccess = true
            }
        }) {
            PermissionPickerSheet(
                projectName: currentProjectName,
                selectedMode: activePermission,
                skin: model.skin,
                onSelect: { mode in
                    if mode == .fullAccess && activePermission != .fullAccess {
                        pendingFullAccessConfirm = true
                    } else {
                        Task {
                            await model.setProjectPermission(
                                projectId: currentProjectId,
                                mode: mode,
                                fullAccessApproved: mode == .fullAccess
                            )
                        }
                    }
                    showPermissionSheet = false
                }
            )
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
        }
        .alert("开启完全访问？", isPresented: $confirmFullAccess) {
            Button("取消", role: .cancel) {}
            Button("确认开启", role: .destructive) {
                Task {
                    await model.setProjectPermission(
                        projectId: currentProjectId,
                        mode: .fullAccess,
                        fullAccessApproved: true
                    )
                }
            }
        } message: {
            Text("「\(currentProjectName)」将允许 AI 访问本机文件并运行任意命令，批准后保存为当前项目的默认权限（与电脑端同步）。")
        }
        .sheet(isPresented: $showModelSheet) {
            ModelPickerSheet(
                models: model.remoteModels,
                activeModel: model.activeModelOption,
                selectedEffort: model.selectedReasoningEffort.isEmpty ? nil : model.selectedReasoningEffort,
                isRefreshing: model.modelsBusy,
                skin: model.skin,
                onSelectModel: { option in
                    model.selectModel(option)
                },
                onSelectEffort: { effort in
                    model.selectReasoningEffort(effort)
                },
                onRefresh: {
                    Task { await model.refreshModels() }
                }
            )
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
        }
        .sheet(item: $previewAttachment) { att in
            AttachmentImagePreviewSheet(
                attachment: att,
                imageData: model.attachmentImages[att.id],
                isLoading: model.loadingAttachmentIds.contains(att.id),
                loadFailed: model.failedAttachmentIds.contains(att.id),
                onRetry: {
                    model.failedAttachmentIds.remove(att.id)
                    Task {
                        await model.loadAttachmentPreviewIfNeeded(
                            attachment: att,
                            projectId: currentProjectId,
                            threadId: activeThreadId
                        )
                    }
                }
            )
            .presentationDragIndicator(.visible)
        }
    }

    // MARK: - WorkBuddy-Style Hero Welcome

    private var heroWelcomeView: some View {
        VStack(spacing: 22) {
            Spacer(minLength: 28)

            VStack(spacing: 12) {
                BrandMarkView(size: 56)
                    .shadow(color: .black.opacity(0.2), radius: 10, y: 4)

                if let device = model.discoveredDevice {
                    Text("想让 \(device.target.device) 做什么？")
                        .font(.title3.weight(.bold))
                        .foregroundStyle(NexusTheme.textPrimary(scheme))
                        .multilineTextAlignment(.center)

                    if model.supportsMirrorMode {
                        Text("当前项目：\(currentProjectName) · 多轮对话与电脑实时同步")
                            .font(.caption)
                            .foregroundStyle(NexusTheme.textMuted(scheme))
                    } else {
                        Text("请在电脑端「设置 → 远程主机」点击「一键开启手机远控」")
                            .font(.caption)
                            .foregroundStyle(NexusTheme.amber)
                            .multilineTextAlignment(.center)
                    }
                } else {
                    Text("正在等待电脑端上线")
                        .font(.title3.weight(.bold))
                        .foregroundStyle(NexusTheme.textPrimary(scheme))
                    Text(model.discoveryError ?? "请在电脑端 NEXUS 点击「一键开启手机远控」")
                        .font(.caption)
                        .foregroundStyle(NexusTheme.textMuted(scheme))
                        .multilineTextAlignment(.center)
                    Button {
                        Task { await model.refreshAll(forcePing: true) }
                    } label: {
                        Label("重新连接", systemImage: "arrow.clockwise")
                            .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(.bordered)
                    .padding(.top, 4)
                }
            }

            if model.discoveredDevice != nil && model.supportsMirrorMode {
                let quickCards: [(icon: String, title: String, prompt: String)] = [
                    ("arrow.triangle.branch", "检查 Git 状态", "检查当前项目的 git 状态和最近改动，总结风险点"),
                    ("doc.text.magnifyingglass", "梳理项目结构", "阅读这个项目的目录结构和 README，总结核心模块与启动命令"),
                    ("checkmark.seal", "运行并排查测试", "运行当前项目的测试套件，汇总结果并定位失败原因"),
                    ("wand.and.stars", "代码审查建议", "审查最近一次改动的代码质量、边界情况与潜在 Bug")
                ]

                LazyVGrid(columns: [GridItem(.flexible(), spacing: 10), GridItem(.flexible(), spacing: 10)], spacing: 10) {
                    ForEach(quickCards, id: \.title) { card in
                        Button {
                            let existing = draft.trimmingCharacters(in: .whitespacesAndNewlines)
                            if existing.isEmpty {
                                draft = card.prompt
                                sendNow()
                            } else {
                                if !existing.contains(card.prompt) {
                                    draft = existing + "\n" + card.prompt
                                }
                                composerFocused = true
                            }
                        } label: {
                            VStack(alignment: .leading, spacing: 8) {
                                Image(systemName: card.icon)
                                    .font(.subheadline)
                                    .foregroundStyle(NexusTheme.accent(scheme))
                                Text(card.title)
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(NexusTheme.textPrimary(scheme))
                                    .lineLimit(1)
                                Text(card.prompt)
                                    .font(.caption2)
                                    .foregroundStyle(NexusTheme.textMuted(scheme))
                                    .lineLimit(2)
                                    .multilineTextAlignment(.leading)
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(12)
                            .background(NexusTheme.panel(scheme, skin: model.skin), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: 16, style: .continuous)
                                    .strokeBorder(NexusTheme.border(scheme, skin: model.skin), lineWidth: 1)
                            )
                        }
                        .buttonStyle(.plain)
                        .disabled(sending)
                    }
                }
            }
        }
        .frame(maxWidth: .infinity)
    }

    // MARK: - Conversation Message Turns

    @ViewBuilder
    private func runView(_ run: DesktopRunItem) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            // User bubble (right-aligned)
            HStack {
                Spacer(minLength: 48)
                VStack(alignment: .trailing, spacing: 6) {
                    if let attachments = run.attachments, !attachments.isEmpty {
                        VStack(alignment: .trailing, spacing: 6) {
                            ForEach(attachments) { att in
                                runAttachmentView(att)
                            }
                        }
                    }
                    if !run.prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        Text(run.prompt)
                            .font(.body)
                            .foregroundStyle(NexusTheme.textPrimary(scheme))
                            .textSelection(.enabled)
                            .padding(.horizontal, 14)
                            .padding(.vertical, 10)
                            .background(NexusTheme.raised(scheme), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                    }
                }
            }

            // Assistant block
            VStack(alignment: .leading, spacing: 10) {
                if run.isActive {
                    HStack(spacing: 8) {
                        ProgressView()
                            .controlSize(.small)
                            .tint(run.status == "waiting" ? NexusTheme.amber(scheme) : NexusTheme.accent(scheme))
                        Text(activeLabel(run))
                            .font(.caption.weight(.medium))
                            .foregroundStyle(run.status == "waiting" ? NexusTheme.amber(scheme) : NexusTheme.textMuted(scheme))
                        Spacer()
                    }
                }

                // Collapsible thinking / tool steps pill
                if let steps = run.steps, !steps.isEmpty {
                    let isExpanded = stepExpansionOverrides[run.id] ?? run.isActive
                    let toggleSteps = {
                        withAnimation(.easeInOut(duration: 0.18)) {
                            stepExpansionOverrides[run.id] = !isExpanded
                        }
                    }
                    VStack(alignment: .leading, spacing: 6) {
                        Button(action: toggleSteps) {
                            HStack(spacing: 6) {
                                Image(systemName: "sparkles")
                                    .font(.caption2)
                                    .foregroundStyle(NexusTheme.accent(scheme))
                                Text("执行过程 · \(steps.count) 步")
                                    .font(.caption.weight(.medium))
                                Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                                    .font(.caption2.weight(.semibold))
                            }
                            .foregroundStyle(NexusTheme.textMuted(scheme))
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .background(NexusTheme.panel(scheme, skin: model.skin), in: Capsule())
                            .overlay(Capsule().strokeBorder(NexusTheme.border(scheme, skin: model.skin), lineWidth: 0.8))
                            .frame(minHeight: 36)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("执行过程，共 \(steps.count) 步，点击\(isExpanded ? "收起" : "展开")")

                        if isExpanded {
                            VStack(alignment: .leading, spacing: 6) {
                                ForEach(steps) { step in
                                    HStack(alignment: .top, spacing: 8) {
                                        stepIcon(step)
                                            .font(.caption2)
                                            .frame(width: 14)
                                            .padding(.top, 2)
                                        VStack(alignment: .leading, spacing: 2) {
                                            Text(step.title)
                                                .font(.caption.weight(.medium))
                                                .foregroundStyle(NexusTheme.textPrimary(scheme))
                                            if let detail = step.detail, !detail.isEmpty {
                                                Text(detail)
                                                    .font(.caption2.monospaced())
                                                    .foregroundStyle(NexusTheme.textMuted(scheme))
                                                    .lineLimit(3)
                                            }
                                        }
                                    }
                                }
                                if steps.count >= 5 {
                                    Divider()
                                        .overlay(NexusTheme.border(scheme, skin: model.skin))
                                        .padding(.top, 4)
                                    Button(action: toggleSteps) {
                                        HStack(spacing: 4) {
                                            Text("收起执行过程")
                                                .font(.caption.weight(.medium))
                                            Image(systemName: "chevron.up")
                                                .font(.caption2.weight(.semibold))
                                        }
                                        .foregroundStyle(NexusTheme.textMuted(scheme))
                                        .frame(maxWidth: .infinity, minHeight: 40)
                                        .contentShape(Rectangle())
                                    }
                                    .buttonStyle(.plain)
                                }
                            }
                            .padding(12)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(NexusTheme.panel(scheme, skin: model.skin), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: 12, style: .continuous)
                                    .strokeBorder(NexusTheme.border(scheme, skin: model.skin), lineWidth: 0.8)
                            )
                        }
                    }
                }

                // Inline approval / question card
                if run.status == "waiting", let interaction = run.pendingInteraction, let tid = activeThreadId {
                    if interaction.kind == "approval_request" {
                        ApprovalCardView(
                            interaction: interaction,
                            isSubmitting: model.resolvingInteractionIds.contains(interaction.id)
                        ) { approved, scope in
                            Task {
                                await model.resolveApproval(
                                    threadId: tid,
                                    runId: run.id,
                                    interaction: interaction,
                                    approved: approved,
                                    scope: scope
                                )
                            }
                        }
                        .id(interaction.id)
                    } else if interaction.kind == "user_question" {
                        QuestionCardView(
                            interaction: interaction,
                            isSubmitting: model.resolvingInteractionIds.contains(interaction.id)
                        ) { answers in
                            Task {
                                await model.resolveQuestion(
                                    threadId: tid,
                                    runId: run.id,
                                    interaction: interaction,
                                    answers: answers
                                )
                            }
                        }
                        .id(interaction.id)
                    }
                }

                // Live streaming text
                if run.isActive, let partial = run.streamingText, !partial.isEmpty {
                    RichMarkdownView(text: partial, isStreaming: true)
                        .equatable()
                        .padding(.vertical, 4)
                }

                // Final answer (clean full-width editorial flow, WorkBuddy/ChatGPT style)
                if let answer = run.answer, !answer.isEmpty {
                    RichMarkdownView(text: answer, isStreaming: false)
                        .equatable()
                        .padding(.vertical, 2)
                }

                if let detail = run.detail, !detail.isEmpty {
                    HStack(alignment: .top, spacing: 8) {
                        Image(systemName: run.status == "cancelled" ? "stop.circle" : "exclamationmark.triangle.fill")
                            .foregroundStyle(run.status == "cancelled" ? NexusTheme.textMuted(scheme) : NexusTheme.danger(scheme))
                        Text(detail)
                            .font(.footnote)
                            .foregroundStyle(run.status == "cancelled" ? NexusTheme.textMuted(scheme) : NexusTheme.danger(scheme))
                    }
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(NexusTheme.panel(scheme, skin: model.skin), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                }

                // Footer action & metadata bar for completed / terminal runs
                if !run.isActive && ((run.answer?.isEmpty == false) || (run.detail?.isEmpty == false)) {
                    HStack(spacing: 4) {
                        if let answer = run.answer, !answer.isEmpty {
                            Button {
                                #if canImport(UIKit)
                                UIPasteboard.general.string = answer
                                #endif
                                copiedRunId = run.id
                                Task {
                                    try? await Task.sleep(nanoseconds: 1_500_000_000)
                                    if copiedRunId == run.id { copiedRunId = nil }
                                }
                            } label: {
                                Label(copiedRunId == run.id ? "已复制" : "复制", systemImage: copiedRunId == run.id ? "checkmark" : "doc.on.doc")
                                    .font(.caption)
                                    .foregroundStyle(copiedRunId == run.id ? NexusTheme.green(scheme) : NexusTheme.textMuted(scheme))
                                    .padding(.horizontal, 6)
                                    .frame(minWidth: 44, minHeight: 44)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .padding(.vertical, -8)
                            .accessibilityLabel(copiedRunId == run.id ? "已复制答复" : "复制答复")
                        }

                        if activeRun == nil && !sending && (!run.prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !(run.attachments?.isEmpty ?? true)) {
                            Button {
                                regenerate(run)
                            } label: {
                                Label("重新生成", systemImage: "arrow.clockwise")
                                    .font(.caption)
                                    .foregroundStyle(NexusTheme.textMuted(scheme))
                                    .padding(.horizontal, 6)
                                    .frame(minWidth: 44, minHeight: 44)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .padding(.vertical, -8)
                            .accessibilityLabel("重新生成答复")
                        }

                        Spacer(minLength: 6)

                        if let rawModel = run.model, !rawModel.isEmpty {
                            Text(RemoteModelOption.formatDisplayName(rawModel))
                                .font(.caption2.monospaced())
                                .foregroundStyle(NexusTheme.textMuted(scheme))
                                .padding(.horizontal, 7)
                                .padding(.vertical, 2)
                                .background(NexusTheme.panel(scheme, skin: model.skin), in: Capsule())
                                .overlay(
                                    Capsule()
                                        .strokeBorder(NexusTheme.border(scheme, skin: model.skin), lineWidth: 0.7)
                                )
                                .lineLimit(1)
                        }

                        if let elapsed = run.elapsedSeconds, elapsed > 0 {
                            Text(formatElapsed(elapsed))
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(NexusTheme.textMuted(scheme))
                        }
                    }
                    .padding(.top, 2)
                }
            }
        }
    }

    // MARK: - WorkBuddy-Style Floating Pill Composer

    private var floatingComposer: some View {
        VStack(spacing: 8) {
            if !pendingAttachments.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(pendingAttachments) { item in
                            pendingAttachmentChip(item)
                        }
                    }
                    .padding(.horizontal, 2)
                    .padding(.top, 2)
                }
                .transition(.opacity.combined(with: .move(edge: .top)))
            }

            if voice.isDictating {
                HStack(spacing: 8) {
                    if voice.isRecording {
                        Circle()
                            .fill(NexusTheme.danger(scheme))
                            .frame(width: 7, height: 7)
                        VoiceLevelBars(level: voice.audioLevel)
                        Text("正在聆听…")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(NexusTheme.danger(scheme))
                    } else {
                        ProgressView()
                            .controlSize(.mini)
                        Text("正在准备语音…")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(NexusTheme.textMuted(scheme))
                    }
                    Spacer()
                    Button {
                        voice.stop()
                    } label: {
                        Text(voice.isRecording ? "完成" : "取消")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(NexusTheme.danger(scheme))
                            .padding(.horizontal, 12)
                            .padding(.vertical, 5)
                            .background(NexusTheme.danger(scheme).opacity(0.14), in: Capsule())
                            .frame(minWidth: 44, minHeight: 44)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .padding(.vertical, -10)
                    .accessibilityLabel(voice.isRecording ? "完成语音输入" : "取消语音输入")
                }
                .padding(.horizontal, 4)
                .transition(.opacity.combined(with: .move(edge: .top)))
            }

            HStack(alignment: .bottom, spacing: 6) {
                let canHoldOnComposer = !composerFocused
                    && draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    && activeRun == nil
                    && !sending
                    && !voice.isDictating

                TextField(
                    activeRun != nil
                        ? "电脑端正在回复…"
                        : (voice.isDictating ? (voice.isRecording ? "正在聆听，请说话…" : "正在准备语音…") : "发消息或按住说话"),
                    text: $draft,
                    axis: .vertical
                )
                .focused($composerFocused)
                .lineLimit(1...6)
                .font(.body)
                .disabled(activeRun != nil || sending || voice.isDictating || isHoldToTalkOverlayVisible)
                .padding(.horizontal, 4)
                .padding(.vertical, 5)
                .frame(minHeight: 34, alignment: .leading)
                .overlay {
                    #if canImport(UIKit)
                    if canHoldOnComposer || isHoldToTalkOverlayVisible {
                        HoldToTalkTouchSurface(
                            isEnabled: canHoldOnComposer,
                            minimumHoldDuration: 0.18,
                            onTap: {
                                composerFocused = true
                            },
                            onPressChanged: { pressing in
                                withAnimation(.easeOut(duration: 0.12)) {
                                    holdToTalkPressing = pressing
                                }
                            },
                            onHoldStart: {
                                startHoldToTalk()
                            },
                            onCancelStateChanged: { cancelling in
                                updateHoldToTalkCancelState(cancelling)
                            },
                            onHoldEnd: { cancelled in
                                endHoldToTalk(cancelled: cancelled)
                            }
                        )
                        .accessibilityLabel("发消息或按住说话")
                        .accessibilityHint("轻点输入文字，按住直接语音发送")
                        .accessibilityAction {
                            composerFocused = true
                        }
                    }
                    #endif
                }

                if activeRun == nil && !sending {
                    Group {
                        if voice.isDictating {
                            Button {
                                toggleVoiceInput()
                            } label: {
                                Group {
                                    if voice.isStarting && !voice.isRecording {
                                        ProgressView()
                                            .controlSize(.mini)
                                            .tint(.white)
                                    } else {
                                        Image(systemName: "stop.fill")
                                            .font(.caption2.weight(.bold))
                                            .foregroundStyle(.white)
                                    }
                                }
                                .frame(width: 32, height: 32)
                                .background(NexusTheme.danger, in: Circle())
                                .frame(minWidth: 44, minHeight: 44)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .padding(.vertical, -6)
                            .padding(.trailing, -6)
                            .accessibilityLabel(voice.isRecording ? "停止语音输入" : "取消语音准备")
                        } else {
                            ZStack {
                                Image(systemName: "mic.fill")
                                    .font(.system(size: 14, weight: .medium))
                                    .foregroundStyle(NexusTheme.textMuted(scheme))
                                    .frame(width: 32, height: 32)
                                    .background(NexusTheme.raised(scheme, skin: model.skin).opacity(0.85), in: Circle())

                                #if canImport(UIKit)
                                HoldToTalkTouchSurface(
                                    isEnabled: true,
                                    minimumHoldDuration: 0.20,
                                    onTap: {
                                        toggleVoiceInput()
                                    },
                                    onPressChanged: { pressing in
                                        withAnimation(.easeOut(duration: 0.12)) {
                                            holdToTalkPressing = pressing
                                        }
                                    },
                                    onHoldStart: {
                                        startHoldToTalk()
                                    },
                                    onCancelStateChanged: { cancelling in
                                        updateHoldToTalkCancelState(cancelling)
                                    },
                                    onHoldEnd: { cancelled in
                                        endHoldToTalk(cancelled: cancelled)
                                    }
                                )
                                .frame(width: 44, height: 44)
                                #else
                                Button {
                                    toggleVoiceInput()
                                } label: {
                                    Color.clear.frame(width: 44, height: 44)
                                }
                                .buttonStyle(.plain)
                                #endif
                            }
                            .frame(width: 44, height: 44)
                            .padding(.vertical, -6)
                            .padding(.trailing, -6)
                            .accessibilityElement(children: .ignore)
                            .accessibilityAddTraits(.isButton)
                            .accessibilityLabel("语音输入")
                            .accessibilityHint("轻点开始语音转文字，按住直接语音发送")
                            .accessibilityAction {
                                toggleVoiceInput()
                            }
                        }
                    }
                }
            }

            HStack(spacing: 4) {
                // Left `+` quick menu (attachments + switch/create project)
                Menu {
                    Button {
                        openAttachmentPicker(.photos)
                    } label: {
                        Label("照片图库", systemImage: "photo.on.rectangle")
                    }
                    #if canImport(UIKit)
                    if UIImagePickerController.isSourceTypeAvailable(.camera) {
                        Button {
                            openAttachmentPicker(.camera)
                        } label: {
                            Label("拍照", systemImage: "camera")
                        }
                    }
                    #endif
                    Button {
                        openAttachmentPicker(.files)
                    } label: {
                        Label("选择文件", systemImage: "doc.badge.plus")
                    }
                    Divider()
                    Button {
                        onOpenProjectPicker()
                    } label: {
                        Label("切换项目（\(currentProjectName)）", systemImage: "folder")
                    }
                    if model.discoveredDevice?.supports("create_project") == true {
                        Button {
                            onOpenCreateProject()
                        } label: {
                            Label("在电脑端新建项目", systemImage: "folder.badge.plus")
                        }
                    }
                } label: {
                    Image(systemName: "plus")
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(NexusTheme.textPrimary(scheme))
                        .frame(width: 32, height: 32)
                        .background(NexusTheme.raised(scheme, skin: model.skin), in: Circle())
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                }
                .padding(.vertical, -6)
                .padding(.leading, -6)
                .accessibilityLabel("添加附件或切换项目")

                // Inline permission pill matching desktop NEXUS (只读 / 请求批准 / 完全访问)
                Button {
                    showPermissionSheet = true
                } label: {
                    let mode = activePermission
                    let tintColor: Color = mode == .fullAccess ? NexusTheme.danger(scheme) : (mode == .workspaceWrite ? NexusTheme.accent(scheme) : NexusTheme.textMuted(scheme))
                    HStack(spacing: 5) {
                        Image(systemName: mode.systemImage)
                            .font(.caption)
                        Text(mode.displayName)
                            .font(.caption.weight(.medium))
                            .lineLimit(1)
                            .minimumScaleFactor(0.85)
                        Image(systemName: "chevron.down")
                            .font(.caption2.weight(.semibold))
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(tintColor.opacity(0.14), in: Capsule())
                    .foregroundStyle(tintColor)
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .padding(.vertical, -6)
                .accessibilityLabel("项目权限：\(activePermission.displayName)，点击切换")

                Spacer(minLength: 4)

                // Model & reasoning effort pill (matching desktop composer)
                if model.discoveredDevice?.supports("models") == true && !model.remoteModels.isEmpty {
                    let modelLabel = model.activeModelOption?.displayName ?? "选择模型"
                    let effortShort = model.effectiveReasoningEffort.map { RemoteModelOption.shortEffortLabel($0) }
                    Button {
                        showModelSheet = true
                    } label: {
                        HStack(spacing: 4) {
                            Text(modelLabel)
                                .font(.caption.weight(.medium))
                                .lineLimit(1)
                                .truncationMode(.tail)
                            if let effortShort, !effortShort.isEmpty {
                                Text(effortShort)
                                    .font(.caption2.weight(.semibold))
                                    .padding(.horizontal, 5)
                                    .padding(.vertical, 1)
                                    .background(NexusTheme.accent(scheme).opacity(0.18), in: Capsule())
                                    .foregroundStyle(NexusTheme.accent(scheme))
                            }
                            Image(systemName: "chevron.down")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(NexusTheme.textMuted(scheme))
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(NexusTheme.raised(scheme, skin: model.skin), in: Capsule())
                        .overlay(Capsule().strokeBorder(NexusTheme.border(scheme, skin: model.skin), lineWidth: 0.7))
                        .foregroundStyle(NexusTheme.textPrimary(scheme))
                        .frame(minHeight: 44)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .padding(.vertical, -6)
                    .layoutPriority(-1)
                    .accessibilityLabel("当前模型 \(modelLabel)，点击切换模型或推理强度")
                }

                // Right Send / Stop action button
                if let running = activeRun, let tid = activeThreadId {
                    let isCancelling = model.cancellingRunIds.contains(running.id)
                    Button {
                        Task { await model.stopRun(threadId: tid, runId: running.id) }
                    } label: {
                        Group {
                            if isCancelling {
                                ProgressView()
                                    .controlSize(.mini)
                                    .tint(.white)
                            } else {
                                Image(systemName: "stop.fill")
                                    .font(.system(size: 13, weight: .bold))
                                    .foregroundStyle(.white)
                            }
                        }
                        .frame(width: 32, height: 32)
                        .background(NexusTheme.danger, in: Circle())
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .padding(.vertical, -6)
                    .padding(.trailing, -6)
                    .disabled(isCancelling)
                    .accessibilityLabel(isCancelling ? "正在停止" : "停止当前回复")
                } else {
                    Button {
                        sendNow()
                    } label: {
                        Image(systemName: "arrow.up")
                            .font(.system(size: 15, weight: .bold))
                            .foregroundStyle(canSend ? .white : NexusTheme.textMuted(scheme))
                            .frame(width: 32, height: 32)
                            .background(
                                canSend ? NexusTheme.accent : NexusTheme.raised(scheme, skin: model.skin),
                                in: Circle()
                            )
                            .frame(minWidth: 44, minHeight: 44)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .padding(.vertical, -6)
                    .padding(.trailing, -6)
                    .disabled(!canSend)
                    .accessibilityLabel("发送消息")
                }
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background {
            ZStack {
                RoundedRectangle(cornerRadius: 22, style: .continuous)
                    .fill(NexusTheme.panel(scheme, skin: model.skin).opacity(model.skin == .winterSnow ? 0.94 : 1.0))
                if model.skin == .winterSnow {
                    ComposerFrostOverlayView()
                        .clipShape(RoundedRectangle(cornerRadius: 22, style: .continuous))
                }
            }
        }
        .overlay(
            RoundedRectangle(cornerRadius: 22, style: .continuous)
                .strokeBorder(
                    voice.isRecording
                        ? NexusTheme.danger(scheme).opacity(0.65)
                        : (composerFocused ? NexusTheme.accent(scheme).opacity(0.55) : NexusTheme.border(scheme, skin: model.skin)),
                    lineWidth: voice.isRecording ? 1.3 : 1
                )
        )
        .overlay(alignment: .top) {
            if model.skin == .winterSnow && !isHoldToTalkOverlayVisible {
                let pauseSnow = isOverlayActive
                    || showPermissionSheet
                    || showModelSheet
                    || previewAttachment != nil
                    || showPhotoPicker
                    || showFileImporter
                    || showCameraPicker
                ComposerSnowHeaderView(isPaused: pauseSnow)
                    .offset(y: -127)
            }
        }
        .animation(.easeInOut(duration: 0.18), value: voice.isDictating)
        .shadow(
            color: .black.opacity(model.skin == .winterSnow ? 0.52 : (scheme == .dark ? 0.25 : 0.06)),
            radius: model.skin == .winterSnow ? 16 : 10,
            y: 2
        )
        .scaleEffect(isHoldToTalkOverlayVisible ? 0.96 : (holdToTalkPressing ? 0.988 : 1.0))
        .opacity(isHoldToTalkOverlayVisible ? 0.001 : 1.0)
        .animation(.spring(response: 0.24, dampingFraction: 0.86), value: isHoldToTalkOverlayVisible)
        .padding(.horizontal, 12)
        .padding(.top, model.skin == .winterSnow ? 12 : 4)
        .padding(.bottom, 8)
    }

    @ViewBuilder
    private func runAttachmentView(_ att: RemoteAttachment) -> some View {
        #if canImport(UIKit)
        if att.isImage {
            if let data = model.attachmentImages[att.id], let uiImage = UIImage(data: data) {
                Button {
                    previewAttachment = att
                } label: {
                    Image(uiImage: uiImage)
                        .resizable()
                        .scaledToFit()
                        .frame(maxWidth: 220, maxHeight: 240)
                        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 14, style: .continuous)
                                .strokeBorder(NexusTheme.border(scheme), lineWidth: 0.8)
                        )
                }
                .buttonStyle(.plain)
                .accessibilityLabel("查看图片 \(att.name)")
            } else {
                Button {
                    model.failedAttachmentIds.remove(att.id)
                    Task {
                        await model.loadAttachmentPreviewIfNeeded(
                            attachment: att,
                            projectId: currentProjectId,
                            threadId: activeThreadId
                        )
                    }
                } label: {
                    VStack(spacing: 6) {
                        if model.failedAttachmentIds.contains(att.id) {
                            Image(systemName: "photo")
                                .font(.title3)
                                .foregroundStyle(NexusTheme.textMuted(scheme))
                            Text("点按加载图片")
                                .font(.caption2)
                                .foregroundStyle(NexusTheme.textMuted(scheme))
                        } else {
                            ProgressView()
                                .controlSize(.small)
                            Text(att.name)
                                .font(.caption2)
                                .foregroundStyle(NexusTheme.textMuted(scheme))
                                .lineLimit(1)
                                .truncationMode(.middle)
                        }
                    }
                    .frame(width: 150, height: 110)
                    .padding(.horizontal, 8)
                    .background(NexusTheme.panel(scheme), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 14, style: .continuous)
                            .strokeBorder(NexusTheme.border(scheme), lineWidth: 0.8)
                    )
                }
                .buttonStyle(.plain)
                .task(id: "\(att.id):\(currentProjectId):\(activeThreadId ?? "")") {
                    await model.loadAttachmentPreviewIfNeeded(
                        attachment: att,
                        projectId: currentProjectId,
                        threadId: activeThreadId
                    )
                }
            }
        } else {
            runFileAttachmentBadge(att)
        }
        #else
        runFileAttachmentBadge(att)
        #endif
    }

    private func runFileAttachmentBadge(_ att: RemoteAttachment) -> some View {
        HStack(spacing: 6) {
            Image(systemName: att.systemImage)
                .font(.caption.weight(.semibold))
                .foregroundStyle(NexusTheme.accent)
            Text(att.name)
                .font(.caption.weight(.medium))
                .foregroundStyle(NexusTheme.textPrimary(scheme))
                .lineLimit(1)
                .truncationMode(.middle)
            Text(att.formattedSize)
                .font(.caption2)
                .foregroundStyle(NexusTheme.textMuted(scheme))
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(NexusTheme.panel(scheme), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(NexusTheme.border(scheme), lineWidth: 0.8)
        )
    }

    // MARK: - Attachment Chips & Upload Helpers

    private enum AttachmentPickerKind {
        case photos, camera, files
    }

    private func openAttachmentPicker(_ kind: AttachmentPickerKind) {
        sendError = nil
        composerFocused = false
        guard model.discoveredDevice != nil else {
            sendError = "当前电脑离线，暂时无法上传附件"
            return
        }
        guard model.supportsAttachments else {
            sendError = "请先更新电脑端 NEXUS 以支持手机附件上传"
            return
        }
        guard pendingAttachments.count < AttachmentProcessor.maxFiles else {
            sendError = AttachmentError.tooManyFiles.localizedDescription
            return
        }
        switch kind {
        case .photos:
            showPhotoPicker = true
        case .camera:
            showCameraPicker = true
        case .files:
            showFileImporter = true
        }
    }

    @ViewBuilder
    private func pendingAttachmentChip(_ item: PendingAttachment) -> some View {
        ZStack(alignment: .topTrailing) {
            Group {
                #if canImport(UIKit)
                if item.kind == "image", let thumb = item.thumbnail {
                    if let err = item.error {
                        HStack(spacing: 8) {
                            ZStack {
                                Image(uiImage: thumb)
                                    .resizable()
                                    .scaledToFill()
                                    .frame(width: 44, height: 44)
                                    .clipShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
                                RoundedRectangle(cornerRadius: 9, style: .continuous)
                                    .fill(NexusTheme.danger.opacity(0.65))
                                    .frame(width: 44, height: 44)
                                Image(systemName: "arrow.clockwise")
                                    .font(.caption.weight(.bold))
                                    .foregroundStyle(.white)
                            }
                            VStack(alignment: .leading, spacing: 2) {
                                Text("上传失败 · 点击重试")
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(NexusTheme.danger(scheme))
                                Text(err)
                                    .font(.caption2)
                                    .foregroundStyle(NexusTheme.textMuted(scheme))
                                    .lineLimit(2)
                            }
                            .frame(maxWidth: 150, alignment: .leading)
                        }
                        .padding(6)
                        .background(NexusTheme.raised(scheme, skin: model.skin), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                .strokeBorder(NexusTheme.danger(scheme), lineWidth: 1)
                        )
                        .contentShape(Rectangle())
                        .onTapGesture {
                            retryAttachmentUpload(item.id)
                        }
                        .accessibilityLabel("图片上传失败：\(err)，点击重试")
                    } else {
                        ZStack {
                            Image(uiImage: thumb)
                                .resizable()
                                .scaledToFill()
                                .frame(width: 56, height: 56)
                                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                            if item.isUploading {
                                RoundedRectangle(cornerRadius: 12, style: .continuous)
                                    .fill(Color.black.opacity(0.45))
                                    .frame(width: 56, height: 56)
                                VStack(spacing: 2) {
                                    ProgressView()
                                        .controlSize(.mini)
                                        .tint(.white)
                                    if item.progress > 0 {
                                        Text("\(Int((item.progress * 100).rounded()))%")
                                            .font(.caption2.weight(.semibold).monospacedDigit())
                                            .foregroundStyle(.white)
                                    }
                                }
                            }
                        }
                        .overlay(
                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                .strokeBorder(NexusTheme.border(scheme, skin: model.skin), lineWidth: 1)
                        )
                    }
                } else {
                    fileAttachmentPill(item)
                }
                #else
                fileAttachmentPill(item)
                #endif
            }
            .padding(.top, 8)
            .padding(.trailing, 8)

            Button {
                removePendingAttachment(item.id)
            } label: {
                Image(systemName: "xmark")
                    .font(.caption2.weight(.bold))
                    .foregroundStyle(.white)
                    .frame(width: 20, height: 20)
                    .background(Color.black.opacity(0.75), in: Circle())
                    .frame(minWidth: 44, minHeight: 44, alignment: .topTrailing)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("移除附件 \(item.name)")
        }
    }

    private func fileAttachmentPill(_ item: PendingAttachment) -> some View {
        HStack(spacing: 8) {
            ZStack {
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill((item.error != nil ? NexusTheme.danger : NexusTheme.accent).opacity(0.14))
                    .frame(width: 34, height: 34)
                if item.isUploading {
                    ProgressView()
                        .controlSize(.mini)
                } else if item.error != nil {
                    Button {
                        retryAttachmentUpload(item.id)
                    } label: {
                        Image(systemName: "arrow.clockwise")
                            .font(.caption.weight(.bold))
                            .foregroundStyle(NexusTheme.danger)
                    }
                    .buttonStyle(.plain)
                } else {
                    Image(systemName: item.systemImage)
                        .font(.subheadline)
                        .foregroundStyle(NexusTheme.accent)
                }
            }
            VStack(alignment: .leading, spacing: 2) {
                Text(item.name)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(NexusTheme.textPrimary(scheme))
                    .lineLimit(1)
                    .truncationMode(.middle)
                if let err = item.error {
                    Text(err)
                        .font(.caption2)
                        .foregroundStyle(NexusTheme.danger)
                        .lineLimit(1)
                } else if item.isUploading {
                    Text(item.progress > 0 ? "上传中 \(Int((item.progress * 100).rounded()))%" : "正在上传…")
                        .font(.caption2)
                        .foregroundStyle(NexusTheme.accent)
                } else {
                    Text(item.formattedSize)
                        .font(.caption2)
                        .foregroundStyle(NexusTheme.textMuted(scheme))
                }
            }
            .frame(maxWidth: 148, alignment: .leading)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .background(NexusTheme.raised(scheme), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(
                    item.error != nil ? NexusTheme.danger : NexusTheme.border(scheme),
                    lineWidth: 1
                )
        )
    }

    private func handlePickedPhotos(_ items: [PhotosPickerItem]) {
        sendError = nil
        Task {
            for (idx, item) in items.enumerated() {
                if pendingAttachments.count >= AttachmentProcessor.maxFiles {
                    sendError = AttachmentError.tooManyFiles.localizedDescription
                    break
                }
                do {
                    guard let rawData = try await item.loadTransferable(type: Data.self) else {
                        throw AttachmentError.imageDecodeFailed
                    }
                    let suggested = "photo-\(Int(Date().timeIntervalSince1970) % 100000)-\(idx + 1).jpg"
                    let prepared = try await Task.detached(priority: .userInitiated) {
                        #if canImport(UIKit)
                        return try AttachmentProcessor.prepareImageData(rawData, suggestedName: suggested)
                        #else
                        throw AttachmentError.imageDecodeFailed
                        #endif
                    }.value
                    enqueuePreparedAttachment(prepared)
                } catch {
                    sendError = error.localizedDescription
                }
            }
        }
    }

    #if canImport(UIKit)
    private func handleCapturedPhoto(_ image: UIImage) {
        sendError = nil
        Task {
            do {
                let prepared = try await Task.detached(priority: .userInitiated) {
                    try AttachmentProcessor.prepareImage(image, suggestedName: nil)
                }.value
                enqueuePreparedAttachment(prepared)
            } catch {
                sendError = error.localizedDescription
            }
        }
    }
    #endif

    private func handleImportedFiles(_ result: Result<[URL], Error>) {
        sendError = nil
        switch result {
        case .failure(let error):
            sendError = error.localizedDescription
        case .success(let urls):
            Task {
                for url in urls {
                    if pendingAttachments.count >= AttachmentProcessor.maxFiles {
                        sendError = AttachmentError.tooManyFiles.localizedDescription
                        break
                    }
                    do {
                        let prepared = try await Task.detached(priority: .userInitiated) {
                            try AttachmentProcessor.prepareFile(url: url)
                        }.value
                        enqueuePreparedAttachment(prepared)
                    } catch {
                        sendError = error.localizedDescription
                    }
                }
            }
        }
    }

    private func enqueuePreparedAttachment(_ prepared: PreparedUpload) {
        let currentTotal = pendingAttachments.reduce(0) { $0 + $1.size }
        guard pendingAttachments.count < AttachmentProcessor.maxFiles else {
            sendError = AttachmentError.tooManyFiles.localizedDescription
            return
        }
        guard currentTotal + prepared.pending.size <= AttachmentProcessor.maxTotalBytes else {
            sendError = AttachmentError.totalSizeExceeded.localizedDescription
            return
        }
        let localId = prepared.pending.id
        attachmentDataCache[localId] = prepared.data
        withAnimation(.easeOut(duration: 0.16)) {
            pendingAttachments.append(prepared.pending)
        }
        startAttachmentUpload(localId: localId, name: prepared.pending.name, data: prepared.data)
    }

    private func startAttachmentUpload(localId: String, name: String, data: Data) {
        let targetProjectId = currentProjectId
        let targetThreadId = activeThreadId
        uploadTasks[localId]?.cancel()
        uploadTasks[localId] = Task {
            do {
                let uploaded = try await model.uploadAttachment(
                    projectId: targetProjectId,
                    threadId: targetThreadId,
                    name: name,
                    data: data
                ) { progress in
                    Task { @MainActor in
                        if let idx = pendingAttachments.firstIndex(where: { $0.id == localId }) {
                            pendingAttachments[idx].progress = progress
                        }
                    }
                }
                guard !Task.isCancelled else { return }
                if uploaded.isImage {
                    model.cacheAttachmentImage(id: uploaded.id, data: data)
                }
                if let idx = pendingAttachments.firstIndex(where: { $0.id == localId }) {
                    pendingAttachments[idx].progress = 1.0
                    pendingAttachments[idx].uploaded = uploaded
                    pendingAttachments[idx].error = nil
                }
                attachmentDataCache.removeValue(forKey: localId)
                uploadTasks.removeValue(forKey: localId)
            } catch {
                guard !Task.isCancelled else { return }
                if let idx = pendingAttachments.firstIndex(where: { $0.id == localId }) {
                    pendingAttachments[idx].error = error.localizedDescription
                }
                uploadTasks.removeValue(forKey: localId)
            }
        }
    }

    private func retryAttachmentUpload(_ localId: String) {
        guard let idx = pendingAttachments.firstIndex(where: { $0.id == localId }),
              let data = attachmentDataCache[localId]
        else { return }
        pendingAttachments[idx].error = nil
        pendingAttachments[idx].progress = 0
        startAttachmentUpload(localId: localId, name: pendingAttachments[idx].name, data: data)
    }

    private func removePendingAttachment(_ localId: String) {
        uploadTasks[localId]?.cancel()
        uploadTasks.removeValue(forKey: localId)
        attachmentDataCache.removeValue(forKey: localId)
        withAnimation(.easeOut(duration: 0.14)) {
            pendingAttachments.removeAll { $0.id == localId }
        }
    }

    private func cancelAllUploads() {
        for (_, task) in uploadTasks {
            task.cancel()
        }
        uploadTasks.removeAll()
    }

    private func clearPendingAttachments() {
        cancelAllUploads()
        attachmentDataCache.removeAll()
        pendingAttachments.removeAll()
    }

    // MARK: - Actions

    private func toggleVoiceInput() {
        sendError = nil
        if !voice.isDictating {
            composerFocused = false
        }
        voice.toggle(existingDraft: draft) { updated in
            draft = updated
        }
    }

    private func startHoldToTalk() {
        guard activeRun == nil && !sending else { return }
        sendError = nil
        voiceHintTask?.cancel()
        voiceHintMessage = nil
        composerFocused = false
        holdToTalkPressing = false
        holdToTalkCancelling = false
        holdToTalkActive = true
        #if canImport(UIKit)
        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        #endif
        voice.beginHoldToTalk(existingDraft: draft)
    }

    private func updateHoldToTalkCancelState(_ cancelling: Bool) {
        guard holdToTalkActive, holdToTalkCancelling != cancelling else { return }
        withAnimation(.easeInOut(duration: 0.16)) {
            holdToTalkCancelling = cancelling
        }
        #if canImport(UIKit)
        UIImpactFeedbackGenerator(style: cancelling ? .rigid : .light).impactOccurred()
        #endif
    }

    private func endHoldToTalk(cancelled: Bool) {
        holdToTalkPressing = false
        guard holdToTalkActive || voice.isHoldToTalkActive else { return }
        holdToTalkActive = false
        let wasCancelling = cancelled || holdToTalkCancelling
        holdToTalkCancelling = false

        if wasCancelling {
            voice.cancelHoldToTalk(triggerHaptic: true)
            return
        }

        Task { @MainActor in
            let result = await voice.finishHoldToTalk()
            switch result {
            case .cancelled:
                return
            case .empty:
                if voice.errorMessage == nil {
                    showVoiceHint("未识别到语音")
                }
                return
            case .recognized(let finalText):
                guard !finalText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                    if voice.errorMessage == nil {
                        showVoiceHint("未识别到语音")
                    }
                    return
                }

                draft = finalText
                if canSend {
                    #if canImport(UIKit)
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    #endif
                    sendNow()
                } else if model.discoveredDevice == nil || !model.supportsMirrorMode {
                    showVoiceHint("电脑暂未连接，语音文字已保留在输入框")
                } else if hasUploadingAttachment {
                    showVoiceHint("附件上传完成后点击发送")
                }
            }
        }
    }

    private func resetHoldToTalkState() {
        holdToTalkActive = false
        holdToTalkCancelling = false
        holdToTalkPressing = false
    }

    private func showVoiceHint(_ message: String) {
        voiceHintTask?.cancel()
        withAnimation(.easeInOut(duration: 0.16)) {
            voiceHintMessage = message
        }
        voiceHintTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 1_800_000_000)
            guard !Task.isCancelled else { return }
            withAnimation(.easeInOut(duration: 0.18)) {
                voiceHintMessage = nil
            }
        }
    }

    private func sendNow() {
        if voice.isRecording || voice.isStarting {
            voice.stop(triggerHaptic: false)
        }
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        let attachmentsSnapshot = pendingAttachments
        let uploadedRefs = attachmentsSnapshot.compactMap(\.uploaded)
        guard (!text.isEmpty || !uploadedRefs.isEmpty),
              !hasUploadingAttachment,
              !hasFailedAttachment,
              !sending
        else { return }
        let targetThreadId = activeThreadId
        draft = ""
        model.clearDraft(for: targetThreadId)
        pendingAttachments = []
        attachmentDataCache.removeAll()
        composerFocused = false
        sending = true
        sendError = nil
        Task {
            do {
                let realThreadId = try await model.sendDirectMessage(
                    prompt: text,
                    attachments: uploadedRefs,
                    threadId: targetThreadId,
                    projectId: currentProjectId,
                    permissionMode: activePermission
                )
                activeThreadId = realThreadId
            } catch {
                draft = text
                model.saveDraft(text, for: targetThreadId)
                pendingAttachments = attachmentsSnapshot
                sendError = error.localizedDescription
            }
            sending = false
        }
    }

    private func regenerate(_ run: DesktopRunItem) {
        let trimmed = run.prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        let originalAttachments = run.attachments ?? []
        guard (!trimmed.isEmpty || !originalAttachments.isEmpty), activeRun == nil, !sending else { return }
        composerFocused = false
        sending = true
        sendError = nil
        Task {
            do {
                let realThreadId = try await model.sendDirectMessage(
                    prompt: trimmed,
                    attachments: originalAttachments,
                    threadId: activeThreadId,
                    projectId: currentProjectId,
                    permissionMode: activePermission
                )
                activeThreadId = realThreadId
            } catch {
                sendError = error.localizedDescription
            }
            sending = false
        }
    }

    private func formatElapsed(_ seconds: Int) -> String {
        if seconds < 60 { return "\(seconds)s" }
        let m = seconds / 60
        let s = seconds % 60
        return s > 0 ? "\(m)m \(s)s" : "\(m)m"
    }

    private func activeLabel(_ run: DesktopRunItem) -> String {
        if run.status == "submitting" { return "正在发送…" }
        var parts = [run.status == "waiting" ? "等待确认" : "思考与执行中"]
        if let r = run.round, r > 0 { parts.append("第 \(r) 轮") }
        if let s = run.elapsedSeconds, s > 0 { parts.append("\(s)s") }
        return parts.joined(separator: " · ")
    }

    @ViewBuilder
    private func stepIcon(_ step: RemoteStep) -> some View {
        switch step.kind {
        case "tool_call": Image(systemName: "terminal").foregroundStyle(NexusTheme.accent(scheme))
        case "tool_result":
            Image(systemName: step.ok == false ? "xmark.circle.fill" : "checkmark.circle.fill")
                .foregroundStyle(step.ok == false ? NexusTheme.danger(scheme) : NexusTheme.green(scheme))
        case "approval_required": Image(systemName: "hand.raised.fill").foregroundStyle(NexusTheme.amber(scheme))
        case "approval_resolved":
            Image(systemName: step.ok == true ? "checkmark.shield.fill" : "xmark.shield.fill")
                .foregroundStyle(step.ok == true ? NexusTheme.green(scheme) : NexusTheme.danger(scheme))
        case "question_required": Image(systemName: "questionmark.bubble.fill").foregroundStyle(NexusTheme.accent(scheme))
        case "artifact": Image(systemName: "doc.badge.plus").foregroundStyle(NexusTheme.green(scheme))
        case "error": Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(NexusTheme.danger(scheme))
        default: Image(systemName: "circle.fill").foregroundStyle(NexusTheme.textMuted(scheme))
        }
    }
}

private struct PermissionPickerSheet: View {
    let projectName: String
    let selectedMode: PermissionMode
    var skin: AppSkin = .none
    let onSelect: (PermissionMode) -> Void

    @Environment(\.colorScheme) private var scheme

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                Text("项目权限 · \(projectName)")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(NexusTheme.textMuted(scheme))
                    .padding(.horizontal, 4)
                    .padding(.top, 12)

                VStack(spacing: 8) {
                    ForEach(PermissionMode.allCases, id: \.rawValue) { mode in
                        let selected = mode == selectedMode
                        let iconColor: Color = mode == .fullAccess ? NexusTheme.danger(scheme) : (mode == .workspaceWrite ? NexusTheme.accent(scheme) : NexusTheme.textPrimary(scheme))
                        Button {
                            onSelect(mode)
                        } label: {
                            HStack(alignment: .top, spacing: 12) {
                                Image(systemName: mode.systemImage)
                                    .font(.body)
                                    .foregroundStyle(iconColor)
                                    .frame(width: 22)
                                    .padding(.top, 2)

                                VStack(alignment: .leading, spacing: 3) {
                                    Text(mode.displayName)
                                        .font(.subheadline.weight(.semibold))
                                        .foregroundStyle(NexusTheme.textPrimary(scheme))
                                    Text(mode.subtitle)
                                        .font(.caption)
                                        .foregroundStyle(NexusTheme.textMuted(scheme))
                                        .fixedSize(horizontal: false, vertical: true)
                                }

                                Spacer(minLength: 8)

                                if selected {
                                    Image(systemName: "checkmark")
                                        .font(.subheadline.weight(.bold))
                                        .foregroundStyle(NexusTheme.accent(scheme))
                                        .padding(.top, 2)
                                }
                            }
                            .padding(12)
                            .background(
                                selected ? NexusTheme.raised(scheme, skin: skin) : NexusTheme.panel(scheme, skin: skin),
                                in: RoundedRectangle(cornerRadius: 14, style: .continuous)
                            )
                            .overlay(
                                RoundedRectangle(cornerRadius: 14, style: .continuous)
                                    .strokeBorder(selected ? NexusTheme.accent(scheme).opacity(0.45) : NexusTheme.border(scheme, skin: skin), lineWidth: 1)
                            )
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.bottom, 20)
        }
        .background(NexusTheme.background(scheme, skin: skin).ignoresSafeArea())
    }
}

private struct ModelPickerSheet: View {
    let models: [RemoteModelOption]
    let activeModel: RemoteModelOption?
    let selectedEffort: String?
    let isRefreshing: Bool
    var skin: AppSkin = .none
    let onSelectModel: (RemoteModelOption) -> Void
    let onSelectEffort: (String?) -> Void
    let onRefresh: () -> Void

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme

    private struct ProviderSection: Identifiable {
        let id: String
        let name: String
        let isOpenAiNative: Bool
        let items: [RemoteModelOption]
    }

    private var sections: [ProviderSection] {
        var order: [String] = []
        var grouped: [String: [RemoteModelOption]] = [:]
        for item in models {
            if grouped[item.providerId] == nil {
                order.append(item.providerId)
            }
            grouped[item.providerId, default: []].append(item)
        }
        return order.compactMap { pid in
            guard let items = grouped[pid], let first = items.first else { return nil }
            return ProviderSection(
                id: pid,
                name: first.providerName,
                isOpenAiNative: first.isOpenAiNative,
                items: items
            )
        }
    }

    private var supportedLevels: [String] {
        activeModel?.effectiveSupportedLevels ?? ["low", "medium", "high", "xhigh"]
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    // Reasoning effort selector
                    VStack(alignment: .leading, spacing: 8) {
                        HStack {
                            Text("推理强度")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(NexusTheme.textMuted(scheme))
                            Spacer()
                            if let active = activeModel, let def = active.defaultReasoningEffort {
                                Text("模型默认：\(RemoteModelOption.effortLabel(def))")
                                    .font(.caption2)
                                    .foregroundStyle(NexusTheme.textMuted(scheme))
                            }
                        }

                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 8) {
                                effortChip(title: "默认", value: nil)
                                ForEach(supportedLevels, id: \.self) { lvl in
                                    effortChip(
                                        title: RemoteModelOption.effortLabel(lvl),
                                        value: lvl
                                    )
                                }
                            }
                        }
                    }

                    Divider().overlay(NexusTheme.border(scheme))

                    // Provider-grouped model list
                    ForEach(sections) { section in
                        VStack(alignment: .leading, spacing: 6) {
                            HStack(spacing: 6) {
                                if section.isOpenAiNative {
                                    Circle()
                                        .fill(NexusTheme.green(scheme))
                                        .frame(width: 7, height: 7)
                                }
                                Text(section.name)
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(NexusTheme.textMuted(scheme))
                            }
                            .padding(.horizontal, 4)

                            VStack(spacing: 6) {
                                ForEach(section.items) { item in
                                    let isSelected = activeModel?.key == item.key
                                    Button {
                                        onSelectModel(item)
                                        dismiss()
                                    } label: {
                                        HStack(spacing: 10) {
                                            VStack(alignment: .leading, spacing: 2) {
                                                HStack(spacing: 6) {
                                                    Text(item.displayName)
                                                        .font(.subheadline.weight(.semibold))
                                                        .foregroundStyle(NexusTheme.textPrimary(scheme))
                                                    if item.isDefault {
                                                        Text("默认")
                                                            .font(.caption2.weight(.semibold))
                                                            .padding(.horizontal, 6)
                                                            .padding(.vertical, 1.5)
                                                            .background(NexusTheme.accent(scheme).opacity(0.16), in: Capsule())
                                                            .foregroundStyle(NexusTheme.accent(scheme))
                                                    }
                                                }
                                                if item.displayName.lowercased() != item.model.lowercased() {
                                                    Text(item.model)
                                                        .font(.caption2.monospaced())
                                                        .foregroundStyle(NexusTheme.textMuted(scheme))
                                                        .lineLimit(1)
                                                }
                                            }
                                            Spacer(minLength: 6)
                                            if let ctx = item.contextLabel {
                                                Text(ctx)
                                                    .font(.caption2.monospaced())
                                                    .foregroundStyle(NexusTheme.textMuted(scheme))
                                                    .padding(.horizontal, 6)
                                                    .padding(.vertical, 2)
                                                    .background(NexusTheme.raised(scheme, skin: skin), in: Capsule())
                                            }
                                            if isSelected {
                                                Image(systemName: "checkmark")
                                                    .font(.subheadline.weight(.bold))
                                                    .foregroundStyle(NexusTheme.accent(scheme))
                                            }
                                        }
                                        .padding(.horizontal, 12)
                                        .padding(.vertical, 10)
                                        .background(
                                            isSelected ? NexusTheme.raised(scheme, skin: skin) : NexusTheme.panel(scheme, skin: skin),
                                            in: RoundedRectangle(cornerRadius: 12, style: .continuous)
                                        )
                                        .overlay(
                                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                                .strokeBorder(isSelected ? NexusTheme.accent(scheme).opacity(0.45) : NexusTheme.border(scheme, skin: skin), lineWidth: 1)
                                        )
                                    }
                                    .buttonStyle(.plain)
                                }
                            }
                        }
                    }
                }
                .padding(16)
            }
            .background(NexusTheme.background(scheme, skin: skin).ignoresSafeArea())
            .navigationTitle("选择模型")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(action: onRefresh) {
                        if isRefreshing {
                            ProgressView().controlSize(.small)
                        } else {
                            Image(systemName: "arrow.clockwise")
                        }
                    }
                    .disabled(isRefreshing)
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("完成") { dismiss() }
                        .font(.subheadline.weight(.semibold))
                }
            }
        }
    }

    private func effortChip(title: String, value: String?) -> some View {
        let isSelected = (value == nil && selectedEffort == nil) || (value != nil && selectedEffort == value)
        return Button {
            onSelectEffort(value)
        } label: {
            Text(title)
                .font(.caption.weight(isSelected ? .semibold : .medium))
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .background(
                    isSelected ? NexusTheme.accent(scheme).opacity(0.2) : NexusTheme.panel(scheme, skin: skin),
                    in: Capsule()
                )
                .overlay(
                    Capsule().strokeBorder(
                        isSelected ? NexusTheme.accent(scheme) : NexusTheme.border(scheme, skin: skin),
                        lineWidth: 1
                    )
                )
                .foregroundStyle(isSelected ? NexusTheme.accent(scheme) : NexusTheme.textPrimary(scheme))
        }
        .buttonStyle(.plain)
    }
}

private struct VoiceLevelBars: View {
    let level: Double
    @Environment(\.colorScheme) private var scheme

    private let weights: [Double] = [0.45, 0.85, 1.0, 0.72, 0.5]

    var body: some View {
        HStack(spacing: 2.5) {
            ForEach(Array(weights.enumerated()), id: \.offset) { _, weight in
                let clamped = max(0.18, min(1.0, level * weight + 0.15))
                Capsule()
                    .fill(NexusTheme.danger(scheme))
                    .frame(width: 2.5, height: CGFloat(4 + clamped * 10))
            }
        }
        .frame(height: 14)
        .animation(.easeOut(duration: 0.08), value: level)
    }
}

// MARK: - Doubao-Style Hold-to-Talk Overlay & Touch Surface

private struct DoubaoHoldToTalkOverlay: View {
    let liveTranscript: String
    let audioLevel: Double
    let levelHistory: [Double]
    let isCancelling: Bool
    var isStarting: Bool = false
    let isFinalizing: Bool

    @Environment(\.colorScheme) private var scheme

    private var gradientStops: [Gradient.Stop] {
        if isCancelling {
            return [
                .init(color: .clear, location: 0.0),
                .init(color: Color(red: 0.96, green: 0.30, blue: 0.30).opacity(0.24), location: 0.24),
                .init(color: Color(red: 0.92, green: 0.25, blue: 0.27).opacity(0.76), location: 0.52),
                .init(color: Color(red: 0.86, green: 0.20, blue: 0.24).opacity(0.95), location: 0.80),
                .init(color: Color(red: 0.76, green: 0.16, blue: 0.20).opacity(0.99), location: 1.0)
            ]
        }
        if scheme == .dark {
            return [
                .init(color: .clear, location: 0.0),
                .init(color: Color(red: 0.15, green: 0.45, blue: 0.98).opacity(0.24), location: 0.22),
                .init(color: Color(red: 0.15, green: 0.51, blue: 1.0).opacity(0.76), location: 0.50),
                .init(color: Color(red: 0.12, green: 0.46, blue: 0.98).opacity(0.95), location: 0.78),
                .init(color: Color(red: 0.09, green: 0.36, blue: 0.89).opacity(0.99), location: 1.0)
            ]
        }
        return [
            .init(color: .clear, location: 0.0),
            .init(color: Color(red: 0.46, green: 0.74, blue: 1.0).opacity(0.26), location: 0.24),
            .init(color: Color(red: 0.22, green: 0.58, blue: 1.0).opacity(0.78), location: 0.52),
            .init(color: Color(red: 0.15, green: 0.50, blue: 0.99).opacity(0.95), location: 0.80),
            .init(color: Color(red: 0.30, green: 0.62, blue: 1.0).opacity(0.98), location: 1.0)
        ]
    }

    private var pulseColor: Color {
        isCancelling
            ? Color(red: 1.0, green: 0.48, blue: 0.45)
            : Color(red: 0.55, green: 0.82, blue: 1.0)
    }

    private var statusText: String {
        if isFinalizing { return "正在识别…" }
        if isCancelling { return "松手取消" }
        if isStarting { return "正在准备语音…" }
        return "松手发送，上移取消"
    }

    var body: some View {
        VStack(spacing: 0) {
            if !liveTranscript.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Text(liveTranscript)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(.white)
                    .multilineTextAlignment(.center)
                    .lineLimit(4)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 10)
                    .background(
                        RoundedRectangle(cornerRadius: 16, style: .continuous)
                            .fill((isCancelling ? Color(red: 0.45, green: 0.10, blue: 0.12) : Color(red: 0.06, green: 0.18, blue: 0.42)).opacity(0.72))
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 16, style: .continuous)
                            .strokeBorder(Color.white.opacity(0.24), lineWidth: 0.8)
                    )
                    .shadow(color: .black.opacity(0.18), radius: 12, y: 4)
                    .padding(.horizontal, 24)
                    .padding(.bottom, 14)
                    .transition(.opacity.combined(with: .scale(scale: 0.95)))
            }

            VStack(spacing: 28) {
                HStack(spacing: 6) {
                    if isCancelling {
                        Image(systemName: "xmark.circle.fill")
                            .font(.subheadline.weight(.semibold))
                    }
                    Text(statusText)
                        .font(.subheadline.weight(isCancelling ? .semibold : .medium))
                }
                .foregroundStyle(Color.white.opacity(isCancelling ? 0.98 : 0.86))
                .shadow(color: .black.opacity(0.12), radius: 4, y: 1)

                DoubaoWaveformView(
                    levelHistory: levelHistory,
                    audioLevel: audioLevel,
                    isCancelling: isCancelling,
                    isFinalizing: isFinalizing
                )
                .frame(height: 34)
                .padding(.horizontal, 38)
            }
            .padding(.top, 96)
            .padding(.bottom, 22)
            .frame(maxWidth: .infinity)
            .background {
                // Full-width atmospheric bottom gradient glow extending through home indicator (Doubao style)
                ZStack {
                    LinearGradient(
                        stops: gradientStops,
                        startPoint: .top,
                        endPoint: .bottom
                    )

                    RadialGradient(
                        colors: [
                            pulseColor.opacity(0.24 + audioLevel * 0.24),
                            pulseColor.opacity(0.0)
                        ],
                        center: UnitPoint(x: 0.5, y: 0.82),
                        startRadius: 10,
                        endRadius: 200 + CGFloat(audioLevel * 55)
                    )
                }
                .ignoresSafeArea(edges: .bottom)
            }
        }
        .animation(.easeInOut(duration: 0.18), value: isCancelling)
        .animation(.easeOut(duration: 0.16), value: liveTranscript.isEmpty)
    }
}

private struct DoubaoWaveformView: View {
    let levelHistory: [Double]
    let audioLevel: Double
    let isCancelling: Bool
    let isFinalizing: Bool

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        TimelineView(.animation(paused: reduceMotion)) { timeline in
            let t = reduceMotion ? 0 : timeline.date.timeIntervalSinceReferenceDate
            Canvas { ctx, size in
                let barCount = 41
                let barWidth: CGFloat = 2.6
                let totalBarsWidth = CGFloat(barCount) * barWidth
                let spacing = max(2.0, (size.width - totalBarsWidth) / CGFloat(max(1, barCount - 1)))
                let usedWidth = totalBarsWidth + spacing * CGFloat(barCount - 1)
                let startX = (size.width - usedWidth) * 0.5
                let midY = size.height * 0.5
                let maxBarHeight = size.height

                let historyCount = levelHistory.count
                let centerIndex = Double(barCount - 1) * 0.5

                for i in 0..<barCount {
                    let u = Double(i) / Double(max(1, barCount - 1))
                    // Smooth taper at left & right edges, matching Doubao's delicate edge fade.
                    let edgeEnvelope = pow(sin(.pi * u), 0.78)
                    let distFromCenter = abs(Double(i) - centerIndex) / max(1.0, centerIndex)

                    // Mirror recent audio levels smoothly from center outward.
                    let histSample: Double
                    if historyCount > 0 {
                        let offsetFromLatest = Int(round(distFromCenter * Double(min(historyCount - 1, 18))))
                        let idx = max(0, min(historyCount - 1, historyCount - 1 - offsetFromLatest))
                        histSample = levelHistory[idx]
                    } else {
                        histSample = audioLevel
                    }

                    let organicWave: Double
                    if isFinalizing {
                        organicWave = 0.22 + 0.14 * sin(t * 7.0 - Double(i) * 0.35)
                    } else {
                        let ripple = 0.5 + 0.5 * sin(t * 5.6 - distFromCenter * 5.2 + Double(i % 3) * 0.7)
                        let energy = max(audioLevel * 0.65 + histSample * 0.35, 0.04)
                        organicWave = (0.12 + 0.08 * ripple) + energy * (0.48 + 0.52 * ripple)
                    }

                    let normalizedHeight = min(1.0, max(0.08, organicWave * (0.32 + 0.68 * edgeEnvelope)))
                    let barHeight = max(3.2, CGFloat(normalizedHeight) * maxBarHeight)
                    let x = startX + CGFloat(i) * (barWidth + spacing)
                    let rect = CGRect(x: x, y: midY - barHeight * 0.5, width: barWidth, height: barHeight)
                    let barAlpha = (0.30 + 0.68 * edgeEnvelope) * (isCancelling ? 0.90 : 0.96)
                    ctx.fill(
                        Path(roundedRect: rect, cornerRadius: barWidth * 0.5),
                        with: .color(Color.white.opacity(barAlpha))
                    )
                }
            }
        }
    }
}

#if canImport(UIKit)
/// Native UIKit touch responder that cleanly separates quick tap (open keyboard / tap action)
/// from press-and-hold + drag-up-to-cancel without SwiftUI gesture cancellation glitches.
private struct HoldToTalkTouchSurface: UIViewRepresentable {
    var isEnabled: Bool
    var minimumHoldDuration: TimeInterval = 0.26
    var cancelDragDistance: CGFloat = 68
    var onTap: () -> Void
    var onPressChanged: (Bool) -> Void
    var onHoldStart: () -> Void
    var onCancelStateChanged: (Bool) -> Void
    var onHoldEnd: (Bool) -> Void

    func makeUIView(context: Context) -> TouchResponderView {
        let view = TouchResponderView()
        view.backgroundColor = .clear
        view.isMultipleTouchEnabled = false
        sync(view)
        return view
    }

    func updateUIView(_ uiView: TouchResponderView, context: Context) {
        sync(uiView)
    }

    private func sync(_ view: TouchResponderView) {
        view.minimumHoldDuration = minimumHoldDuration
        view.cancelDragDistance = cancelDragDistance
        view.onTap = onTap
        view.onPressChanged = onPressChanged
        view.onHoldStart = onHoldStart
        view.onCancelStateChanged = onCancelStateChanged
        view.onHoldEnd = onHoldEnd
        // Never disable interaction mid-hold so touchesEnded always delivers.
        view.isUserInteractionEnabled = isEnabled || view.isHolding
    }

    final class TouchResponderView: UIView {
        var minimumHoldDuration: TimeInterval = 0.26
        var cancelDragDistance: CGFloat = 68
        var onTap: (() -> Void)?
        var onPressChanged: ((Bool) -> Void)?
        var onHoldStart: (() -> Void)?
        var onCancelStateChanged: ((Bool) -> Void)?
        var onHoldEnd: ((Bool) -> Void)?

        private(set) var isHolding = false
        private var isTouching = false
        private var isCancelling = false
        private var movedTooFarForTap = false
        private var startWindowPoint: CGPoint = .zero
        private var holdTimer: DispatchWorkItem?

        override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent?) {
            guard let touch = touches.first else { return }
            holdTimer?.cancel()
            isTouching = true
            isHolding = false
            isCancelling = false
            movedTooFarForTap = false
            startWindowPoint = touch.location(in: window)
            onPressChanged?(true)

            let work = DispatchWorkItem { [weak self] in
                guard let self, self.isTouching, !self.isHolding else { return }
                self.isHolding = true
                self.onPressChanged?(false)
                self.onHoldStart?()
            }
            holdTimer = work
            DispatchQueue.main.asyncAfter(deadline: .now() + minimumHoldDuration, execute: work)
        }

        override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent?) {
            guard isTouching, let touch = touches.first else { return }
            let point = touch.location(in: window)
            let dx = point.x - startWindowPoint.x
            let dy = point.y - startWindowPoint.y

            if !isHolding {
                if hypot(dx, dy) > 22 {
                    movedTooFarForTap = true
                    holdTimer?.cancel()
                    holdTimer = nil
                    onPressChanged?(false)
                }
                return
            }

            let dragUp = max(0, startWindowPoint.y - point.y)
            if !isCancelling && dragUp >= cancelDragDistance {
                isCancelling = true
                onCancelStateChanged?(true)
            } else if isCancelling && dragUp < max(20, cancelDragDistance - 16) {
                isCancelling = false
                onCancelStateChanged?(false)
            }
        }

        override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent?) {
            holdTimer?.cancel()
            holdTimer = nil
            let wasTouching = isTouching
            let wasHolding = isHolding
            let wasCancelling = isCancelling
            let movedTooFar = movedTooFarForTap

            isTouching = false
            isHolding = false
            isCancelling = false
            movedTooFarForTap = false
            onPressChanged?(false)

            if wasHolding {
                onHoldEnd?(wasCancelling)
            } else if wasTouching && !movedTooFar {
                onTap?()
            }
        }

        override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent?) {
            holdTimer?.cancel()
            holdTimer = nil
            let wasHolding = isHolding

            isTouching = false
            isHolding = false
            isCancelling = false
            movedTooFarForTap = false
            onPressChanged?(false)

            if wasHolding {
                onHoldEnd?(true)
            }
        }
    }
}
#endif
