import NexusCore
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

/// WorkBuddy-inspired Chat-First mobile workspace:
/// - Opens directly into the chat canvas (no bottom TabBar clutter)
/// - Top bar: Sidebar drawer button (`≡`), interactive Project/Device pill (`● Mac · Project ⌄`), and New Chat (`+`)
/// - Left slide-over drawer (supports edge-swipe): Search, New Chat, Projects (+ Create), time-grouped History, bottom Settings bar
struct MainWorkspaceView: View {
    @EnvironmentObject private var model: AppViewModel
    @Environment(\.colorScheme) private var scheme

    private enum ActiveSheet: Identifiable, Equatable {
        case projectPicker
        case createProject
        case settings
        case interaction(PendingApprovalPopup)

        var id: String {
            switch self {
            case .projectPicker: return "projectPicker"
            case .createProject: return "createProject"
            case .settings: return "settings"
            case .interaction(let popup): return "interaction-\(popup.id)"
            }
        }
    }

    @State private var activeThreadId: String?
    @State private var draftProjectId: String?
    @State private var drawerOpen = false
    @State private var dragOffset: CGFloat = 0
    @State private var activeSheet: ActiveSheet?
    @State private var presentedInteractionId: String?

    private var currentDetail: DesktopThreadDetail? {
        guard let tid = activeThreadId else { return nil }
        return model.threadDetails[tid]
    }

    private var currentProjectId: String {
        currentDetail?.thread.workspaceId
            ?? draftProjectId
            ?? model.defaultProject()?.id
            ?? "default"
    }

    private var currentProjectName: String {
        if let name = currentDetail?.thread.projectName { return name }
        if let match = model.remoteProjects.first(where: { $0.id == currentProjectId }) {
            return match.name
        }
        return model.discoveredDevice?.target.name ?? "选择项目"
    }

    private var waitingThreadForBanner: DesktopThreadSummary? {
        if let other = model.desktopThreads.first(where: { $0.hasPendingInteraction && $0.id != activeThreadId }) {
            return other
        }
        // Also keep banner visible for current thread if user dismissed the modal popup without deciding.
        if model.activePopupInteraction == nil {
            return model.desktopThreads.first(where: { $0.hasPendingInteraction })
        }
        return nil
    }

    var body: some View {
        GeometryReader { geo in
            let drawerWidth = min(geo.size.width * 0.84, 332)
            let drawerProgress: CGFloat = drawerOpen
                ? max(0, min(1, 1 + dragOffset / max(1, drawerWidth)))
                : max(0, min(1, dragOffset / max(1, drawerWidth)))

            ZStack(alignment: .leading) {
                // Main Chat-First Workspace
                ZStack {
                    NexusTheme.background(scheme, skin: model.skin).ignoresSafeArea()

                    VStack(spacing: 0) {
                        topNavBar

                        globalConnectionBanner

                        if let waiting = waitingThreadForBanner {
                            waitingBanner(waiting)
                        }

                        ChatView(
                            activeThreadId: $activeThreadId,
                            draftProjectId: $draftProjectId,
                            isOverlayActive: drawerOpen || activeSheet != nil,
                            onOpenProjectPicker: { activeSheet = .projectPicker },
                            onOpenCreateProject: { activeSheet = .createProject }
                        )
                    }
                }
                .accessibilityHidden(drawerOpen)
                .overlay {
                    if drawerProgress > 0.001 {
                        Color.black.opacity(0.45 * drawerProgress)
                            .ignoresSafeArea()
                            .allowsHitTesting(drawerOpen)
                            .onTapGesture { closeDrawer() }
                            .gesture(drawerCloseDragGesture(drawerWidth: drawerWidth))
                            .accessibilityLabel("关闭侧边栏")
                            .accessibilityAddTraits(.isButton)
                            .accessibilityHidden(!drawerOpen)
                    }
                }

                // Left Edge Swipe Detector when closed (avoids top 56pt nav bar)
                if !drawerOpen {
                    Color.clear
                        .frame(width: 24)
                        .padding(.top, 56)
                        .contentShape(Rectangle())
                        .gesture(
                            DragGesture(minimumDistance: 12)
                                .onChanged { value in
                                    let dx = value.translation.width
                                    let dy = abs(value.translation.height)
                                    if dx > 0 && dx > dy * 1.25 {
                                        dragOffset = min(dx, drawerWidth)
                                    } else if dragOffset > 0 && dx > 0 {
                                        dragOffset = min(dx, drawerWidth)
                                    }
                                }
                                .onEnded { value in
                                    let dx = value.translation.width
                                    let dy = abs(value.translation.height)
                                    if (dx > 64 || value.predictedEndTranslation.width > 140) && dx > dy {
                                        openDrawer()
                                    } else {
                                        withAnimation(.spring(response: 0.28, dampingFraction: 0.88)) {
                                            dragOffset = 0
                                        }
                                    }
                                }
                        )
                }

                // Slide-over Sidebar Drawer
                SidebarDrawerView(
                    activeThreadId: activeThreadId,
                    onSelectThread: { tid in
                        activeThreadId = tid
                        closeDrawer()
                    },
                    onNewChat: { projectId in
                        activeThreadId = nil
                        if let projectId {
                            draftProjectId = projectId
                            model.selectedProjectId = projectId
                        }
                        closeDrawer()
                    },
                    onCreateProject: {
                        closeDrawer()
                        activeSheet = .createProject
                    },
                    onOpenSettings: {
                        closeDrawer()
                        activeSheet = .settings
                    },
                    onArchivedThread: { archivedId in
                        if activeThreadId == archivedId {
                            activeThreadId = nil
                        }
                    }
                )
                .frame(width: drawerWidth)
                .offset(x: drawerOpen ? min(0, dragOffset) : -drawerWidth + max(0, dragOffset))
                .shadow(color: .black.opacity(0.35 * drawerProgress), radius: 18, x: 4)
                .accessibilityHidden(!drawerOpen)
                .gesture(drawerCloseDragGesture(drawerWidth: drawerWidth))
            }
        }
        .sheet(item: $activeSheet, onDismiss: {
            if let dismissedId = presentedInteractionId {
                presentedInteractionId = nil
                if model.activePopupInteraction?.id == dismissedId {
                    model.dismissPopup(dismissedId)
                }
            } else if let pending = model.activePopupInteraction {
                presentedInteractionId = pending.id
                activeSheet = .interaction(pending)
            }
        }) { sheet in
            switch sheet {
            case .projectPicker:
                ProjectPickerSheet(selectedProjectId: currentProjectId) { picked in
                    draftProjectId = picked.id
                    model.selectedProjectId = picked.id
                    if activeThreadId != nil && currentDetail?.thread.workspaceId != picked.id {
                        activeThreadId = nil
                    }
                }
            case .createProject:
                CreateProjectSheet { created in
                    draftProjectId = created.id
                    model.selectedProjectId = created.id
                    activeThreadId = nil
                }
            case .settings:
                SettingsView(isSheet: true)
            case .interaction(let popup):
                SyncedInteractionSheet(
                    popup: popup,
                    deviceName: model.discoveredDevice?.target.device ?? "电脑端",
                    isSubmitting: model.resolvingInteractionIds.contains(popup.interaction.id),
                    skin: model.skin,
                    onOpenThread: {
                        activeThreadId = popup.threadId
                        presentedInteractionId = nil
                        model.dismissPopup(popup.id)
                        activeSheet = nil
                    },
                    onDismiss: {
                        presentedInteractionId = nil
                        model.dismissPopup(popup.id)
                        activeSheet = nil
                    },
                    onApprove: { approved, scope in
                        Task {
                            await model.resolveApproval(
                                threadId: popup.threadId,
                                runId: popup.runId,
                                interaction: popup.interaction,
                                approved: approved,
                                scope: scope
                            )
                        }
                    },
                    onAnswer: { answers in
                        Task {
                            await model.resolveQuestion(
                                threadId: popup.threadId,
                                runId: popup.runId,
                                interaction: popup.interaction,
                                answers: answers
                            )
                        }
                    }
                )
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
            }
        }
        .onChange(of: model.activePopupInteraction) { _, popup in
            if let popup {
                if activeSheet == nil {
                    presentedInteractionId = popup.id
                    activeSheet = .interaction(popup)
                } else if case .interaction(let current) = activeSheet, current.id != popup.id {
                    presentedInteractionId = popup.id
                    activeSheet = .interaction(popup)
                }
            } else if case .interaction = activeSheet {
                presentedInteractionId = nil
                activeSheet = nil
            }
        }
        .onChange(of: model.deepLinkThreadId) { _, tid in
            guard let tid else { return }
            if tid.hasPrefix("new-draft:") {
                let pid = String(tid.dropFirst("new-draft:".count))
                if !pid.isEmpty { draftProjectId = pid }
                activeThreadId = nil
            } else {
                activeThreadId = tid
            }
            closeDrawer()
            model.deepLinkThreadId = nil
        }
        .onAppear {
            if draftProjectId == nil {
                draftProjectId = model.defaultProject()?.id
            }
            if let popup = model.activePopupInteraction, activeSheet == nil {
                presentedInteractionId = popup.id
                activeSheet = .interaction(popup)
            }
        }
    }

    private func drawerCloseDragGesture(drawerWidth: CGFloat) -> some Gesture {
        DragGesture(minimumDistance: 12)
            .onChanged { value in
                guard drawerOpen else { return }
                let dx = value.translation.width
                let dy = abs(value.translation.height)
                if dx < 0 && abs(dx) > dy * 1.2 {
                    dragOffset = max(dx, -drawerWidth)
                } else if dragOffset < 0 && dx < 0 {
                    dragOffset = max(dx, -drawerWidth)
                }
            }
            .onEnded { value in
                guard drawerOpen else { return }
                if value.translation.width < -64 || value.predictedEndTranslation.width < -140 {
                    closeDrawer()
                } else {
                    withAnimation(.spring(response: 0.28, dampingFraction: 0.88)) {
                        dragOffset = 0
                    }
                }
            }
    }

    // MARK: - Top Bar & Global Banners

    private var topNavBar: some View {
        HStack(spacing: 6) {
            // Left: Sidebar Hamburger + Attention Dot
            Button {
                toggleDrawer()
            } label: {
                ZStack(alignment: .topTrailing) {
                    Image(systemName: "line.3.horizontal")
                        .font(.system(size: 18, weight: .semibold))
                        .foregroundStyle(NexusTheme.textPrimary(scheme))
                        .frame(width: 38, height: 38)
                        .background(NexusTheme.panel(scheme, skin: model.skin), in: Circle())
                        .overlay(Circle().strokeBorder(NexusTheme.border(scheme, skin: model.skin), lineWidth: 0.8))

                    if model.pendingAttentionCount > 0 {
                        Circle()
                            .fill(NexusTheme.amber(scheme))
                            .frame(width: 9, height: 9)
                            .offset(x: -1, y: 1)
                    }
                }
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(model.pendingAttentionCount > 0 ? "打开侧边栏，有 \(model.pendingAttentionCount) 条待确认事项" : "打开侧边栏")

            Spacer(minLength: 4)

            // Center: Interactive Project & Device Pill
            Button {
                if model.discoveredDevice != nil {
                    activeSheet = .projectPicker
                } else {
                    activeSheet = .settings
                }
            } label: {
                let statusColor: Color = model.authExpired
                    ? NexusTheme.danger(scheme)
                    : (model.discoveredDevice != nil ? NexusTheme.green(scheme) : NexusTheme.amber(scheme))
                let pillTitle: String = model.authExpired
                    ? "登录已过期"
                    : (model.discoveredDevice != nil ? currentProjectName : "未连接电脑")
                HStack(spacing: 6) {
                    Circle()
                        .fill(statusColor)
                        .frame(width: 7, height: 7)
                    Text(pillTitle)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(NexusTheme.textPrimary(scheme))
                        .lineLimit(1)
                    Image(systemName: "chevron.down")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(NexusTheme.textMuted(scheme))
                }
                .padding(.horizontal, 13)
                .padding(.vertical, 8)
                .background(NexusTheme.panel(scheme, skin: model.skin), in: Capsule())
                .overlay(Capsule().strokeBorder(NexusTheme.border(scheme, skin: model.skin), lineWidth: 0.8))
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(
                model.authExpired
                    ? "登录已过期，点击打开设置"
                    : (model.discoveredDevice != nil ? "当前项目 \(currentProjectName)，点击切换项目" : "未连接电脑，点击查看连接设置")
            )

            Spacer(minLength: 4)

            // Right: New Chat
            Button {
                activeThreadId = nil
                lightHaptic()
            } label: {
                Image(systemName: "square.and.pencil")
                    .font(.system(size: 17, weight: .medium))
                    .foregroundStyle(activeThreadId != nil ? NexusTheme.textPrimary(scheme) : NexusTheme.textMuted(scheme))
                    .frame(width: 38, height: 38)
                    .background(NexusTheme.panel(scheme, skin: model.skin), in: Circle())
                    .overlay(Circle().strokeBorder(NexusTheme.border(scheme, skin: model.skin), lineWidth: 0.8))
                    .frame(minWidth: 44, minHeight: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("新建对话")
        }
        .padding(.horizontal, 12)
        .padding(.top, 4)
        .padding(.bottom, 6)
        .background(model.skin == .winterSnow ? Color.clear : NexusTheme.background(scheme))
    }

    @ViewBuilder
    private var globalConnectionBanner: some View {
        if model.authExpired {
            HStack(spacing: 8) {
                Image(systemName: "person.crop.circle.badge.exclamationmark")
                    .font(.subheadline)
                    .foregroundStyle(NexusTheme.danger(scheme))
                VStack(alignment: .leading, spacing: 1) {
                    Text("登录状态已过期")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NexusTheme.danger(scheme))
                    Text("已暂停同步，请重新登录中转账号")
                        .font(.caption2)
                        .foregroundStyle(NexusTheme.textMuted(scheme))
                        .lineLimit(1)
                }
                Spacer(minLength: 6)
                Button {
                    model.relogin()
                } label: {
                    Text("重新登录")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(NexusTheme.danger, in: Capsule())
                        .frame(minHeight: 36)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("重新登录中转账号")
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(NexusTheme.danger(scheme).opacity(0.12), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .strokeBorder(NexusTheme.danger(scheme).opacity(0.35), lineWidth: 1)
            )
            .padding(.horizontal, 14)
            .padding(.bottom, 6)
        } else if model.discoveredDevice == nil {
            HStack(spacing: 8) {
                Image(systemName: "wifi.slash")
                    .font(.caption)
                    .foregroundStyle(NexusTheme.amber(scheme))
                Text(model.discoveryError ?? "电脑端离线，当前显示本地缓存")
                    .font(.caption.weight(.medium))
                    .foregroundStyle(NexusTheme.textPrimary(scheme))
                    .lineLimit(2)
                Spacer(minLength: 6)
                Button {
                    Task { await model.refreshAll(forcePing: true) }
                } label: {
                    Text("重连")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NexusTheme.amber(scheme))
                        .padding(.horizontal, 10)
                        .padding(.vertical, 5)
                        .background(NexusTheme.amber(scheme).opacity(0.16), in: Capsule())
                        .frame(minHeight: 36)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("重新连接电脑端")
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 7)
            .background(NexusTheme.amber(scheme).opacity(0.12), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .strokeBorder(NexusTheme.amber(scheme).opacity(0.32), lineWidth: 1)
            )
            .padding(.horizontal, 14)
            .padding(.bottom, 6)
        } else if !model.supportsMirrorMode {
            HStack(spacing: 8) {
                Image(systemName: "desktopcomputer.trianglebadge.exclamationmark")
                    .font(.caption)
                    .foregroundStyle(NexusTheme.amber(scheme))
                Text("请在电脑端点击「一键开启手机远控」以启用完整交互")
                    .font(.caption.weight(.medium))
                    .foregroundStyle(NexusTheme.textPrimary(scheme))
                    .lineLimit(2)
                Spacer(minLength: 6)
                Button {
                    Task { await model.refreshAll(forcePing: true) }
                } label: {
                    Text("刷新")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NexusTheme.amber(scheme))
                        .padding(.horizontal, 10)
                        .padding(.vertical, 5)
                        .background(NexusTheme.amber(scheme).opacity(0.16), in: Capsule())
                        .frame(minHeight: 36)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("刷新电脑端连接状态")
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 7)
            .background(NexusTheme.amber(scheme).opacity(0.12), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .strokeBorder(NexusTheme.amber(scheme).opacity(0.32), lineWidth: 1)
            )
            .padding(.horizontal, 14)
            .padding(.bottom, 6)
        }
    }

    private func waitingBanner(_ thread: DesktopThreadSummary) -> some View {
        Button {
            activeThreadId = thread.id
            model.reopenPendingPopup(for: thread.id)
            lightHaptic()
        } label: {
            HStack(spacing: 8) {
                Image(systemName: "hand.raised.fill")
                    .font(.caption)
                    .foregroundStyle(NexusTheme.amber(scheme))
                Text("「\(thread.title)」等待你的审批或回答")
                    .font(.caption.weight(.medium))
                    .foregroundStyle(NexusTheme.textPrimary(scheme))
                    .lineLimit(1)
                Spacer()
                Text("去处理")
                    .font(.caption.weight(.bold))
                    .foregroundStyle(NexusTheme.amber(scheme))
                Image(systemName: "chevron.right")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(NexusTheme.amber(scheme))
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .frame(minHeight: 40)
            .background(NexusTheme.amber(scheme).opacity(0.14), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .strokeBorder(NexusTheme.amber(scheme).opacity(0.35), lineWidth: 1)
            )
            .padding(.horizontal, 14)
            .padding(.bottom, 6)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("对话 \(thread.title) 等待审批或回答，点击处理")
    }

    // MARK: - Drawer Transitions

    private func toggleDrawer() {
        if drawerOpen { closeDrawer() } else { openDrawer() }
    }

    private func dismissKeyboard() {
        #if canImport(UIKit)
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
        #endif
    }

    private func openDrawer() {
        dismissKeyboard()
        lightHaptic()
        withAnimation(.spring(response: 0.28, dampingFraction: 0.88)) {
            drawerOpen = true
            dragOffset = 0
        }
        Task { await model.refreshThreads() }
    }

    private func closeDrawer() {
        dismissKeyboard()
        withAnimation(.spring(response: 0.26, dampingFraction: 0.9)) {
            drawerOpen = false
            dragOffset = 0
        }
    }

    private func lightHaptic() {
        #if canImport(UIKit)
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        #endif
    }
}

// MARK: - Slide-Over Sidebar Drawer (WorkBuddy Style)

private struct SidebarDrawerView: View {
    let activeThreadId: String?
    let onSelectThread: (String) -> Void
    let onNewChat: (String?) -> Void
    let onCreateProject: () -> Void
    let onOpenSettings: () -> Void
    let onArchivedThread: (String) -> Void

    @EnvironmentObject private var model: AppViewModel
    @Environment(\.colorScheme) private var scheme

    @State private var searchText = ""
    @State private var projectsExpanded = true
    @State private var renamingThread: DesktopThreadSummary?
    @State private var renameDraft = ""
    @State private var archivingThread: DesktopThreadSummary?
    @State private var managingFoldersProject: RemoteProject?

    private var filteredThreads: [DesktopThreadSummary] {
        let byProject = model.selectedProjectFilter.map { pid in
            model.desktopThreads.filter { $0.workspaceId == pid }
        } ?? model.desktopThreads

        let q = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !q.isEmpty else { return byProject }
        return byProject.filter {
            $0.title.lowercased().contains(q) || $0.projectName.lowercased().contains(q)
        }
    }

    private struct TimeGroup: Identifiable {
        let id: String
        let title: String
        let items: [DesktopThreadSummary]
    }

    private var groupedThreads: [TimeGroup] {
        let cal = Calendar.current
        let now = Date()
        var active: [DesktopThreadSummary] = []
        var today: [DesktopThreadSummary] = []
        var yesterday: [DesktopThreadSummary] = []
        var week: [DesktopThreadSummary] = []
        var earlier: [DesktopThreadSummary] = []

        for item in filteredThreads {
            if item.isActive || item.hasPendingInteraction {
                active.append(item)
                continue
            }
            guard let date = parseISO(item.updatedAt) else {
                earlier.append(item)
                continue
            }
            if cal.isDateInToday(date) {
                today.append(item)
            } else if cal.isDateInYesterday(date) {
                yesterday.append(item)
            } else if let diff = cal.dateComponents([.day], from: date, to: now).day, diff <= 7 {
                week.append(item)
            } else {
                earlier.append(item)
            }
        }

        var groups: [TimeGroup] = []
        if !active.isEmpty { groups.append(TimeGroup(id: "active", title: "进行中", items: active)) }
        if !today.isEmpty { groups.append(TimeGroup(id: "today", title: "今天", items: today)) }
        if !yesterday.isEmpty { groups.append(TimeGroup(id: "yesterday", title: "昨天", items: yesterday)) }
        if !week.isEmpty { groups.append(TimeGroup(id: "week", title: "过去 7 天", items: week)) }
        if !earlier.isEmpty { groups.append(TimeGroup(id: "earlier", title: "更早", items: earlier)) }
        return groups
    }

    var body: some View {
        VStack(spacing: 0) {
            // Top Search + New Chat
            VStack(spacing: 10) {
                HStack(spacing: 10) {
                    BrandMarkView(size: 28)
                    Text("NEXUS")
                        .font(.headline.weight(.bold))
                        .foregroundStyle(NexusTheme.textPrimary(scheme))
                    Spacer()
                    Button {
                        Task { await model.refreshAll(forcePing: true) }
                    } label: {
                        Image(systemName: "arrow.clockwise")
                            .font(.subheadline)
                            .foregroundStyle(NexusTheme.textMuted(scheme))
                            .frame(minWidth: 44, minHeight: 44)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .padding(.vertical, -8)
                    .padding(.trailing, -8)
                    .accessibilityLabel("刷新连接与对话列表")
                }

                HStack(spacing: 8) {
                    Image(systemName: "magnifyingglass")
                        .font(.footnote)
                        .foregroundStyle(NexusTheme.textMuted(scheme))
                    TextField("搜索对话或项目", text: $searchText)
                        .font(.subheadline)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    if !searchText.isEmpty {
                        Button { searchText = "" } label: {
                            Image(systemName: "xmark.circle.fill")
                                .font(.caption)
                                .foregroundStyle(NexusTheme.textMuted(scheme))
                                .frame(minWidth: 44, minHeight: 44)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .padding(.vertical, -12)
                        .padding(.trailing, -10)
                        .accessibilityLabel("清除搜索内容")
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .background(NexusTheme.raised(scheme, skin: model.skin), in: RoundedRectangle(cornerRadius: 10, style: .continuous))

                Button {
                    onNewChat(model.selectedProjectFilter)
                } label: {
                    HStack(spacing: 8) {
                        Image(systemName: "square.and.pencil")
                        Text("新建对话")
                            .font(.subheadline.weight(.semibold))
                        Spacer()
                    }
                    .foregroundStyle(NexusTheme.textPrimary(scheme))
                    .padding(.horizontal, 12)
                    .padding(.vertical, 10)
                    .frame(minHeight: 44)
                    .background(NexusTheme.raised(scheme, skin: model.skin), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                            .strokeBorder(NexusTheme.border(scheme, skin: model.skin), lineWidth: 0.8)
                    )
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 14)
            .padding(.top, 12)
            .padding(.bottom, 10)

            Divider().overlay(NexusTheme.border(scheme, skin: model.skin))

            // Scrollable Projects + Time-Grouped Threads
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 14) {
                    // Projects section
                    if !model.remoteProjects.isEmpty || model.discoveredDevice?.supports("create_project") == true {
                        VStack(alignment: .leading, spacing: 6) {
                            HStack {
                                Button {
                                    withAnimation(.easeInOut(duration: 0.18)) {
                                        projectsExpanded.toggle()
                                    }
                                } label: {
                                    HStack(spacing: 5) {
                                        Image(systemName: projectsExpanded ? "chevron.down" : "chevron.right")
                                            .font(.caption2.weight(.semibold))
                                        Text("项目（\(model.remoteProjects.count)）")
                                            .font(.caption.weight(.semibold))
                                    }
                                    .foregroundStyle(NexusTheme.textMuted(scheme))
                                    .frame(minHeight: 36, alignment: .leading)
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel(projectsExpanded ? "收起项目列表" : "展开项目列表")

                                Spacer()

                                if model.discoveredDevice?.supports("create_project") == true {
                                    Button {
                                        onCreateProject()
                                    } label: {
                                        Label("新建", systemImage: "plus")
                                            .font(.caption2.weight(.semibold))
                                            .foregroundStyle(NexusTheme.accent(scheme))
                                            .padding(.horizontal, 6)
                                            .frame(minWidth: 44, minHeight: 36)
                                            .contentShape(Rectangle())
                                    }
                                    .buttonStyle(.plain)
                                    .accessibilityLabel("在电脑端新建项目")
                                }
                            }
                            .padding(.horizontal, 6)

                            if projectsExpanded {
                                VStack(spacing: 2) {
                                    projectRow(id: nil, name: "全部项目", count: model.desktopThreads.count, extraFolders: 0, project: nil)
                                    ForEach(model.remoteProjects) { proj in
                                        projectRow(
                                            id: proj.id,
                                            name: proj.name,
                                            count: proj.threadCount,
                                            extraFolders: proj.additionalFolderCount,
                                            project: proj
                                        )
                                    }
                                }
                            }
                        }
                    }

                    // Time-grouped threads
                    if groupedThreads.isEmpty {
                        Text(model.discoveredDevice == nil ? "电脑端离线" : "暂无历史对话")
                            .font(.caption)
                            .foregroundStyle(NexusTheme.textMuted(scheme))
                            .frame(maxWidth: .infinity, alignment: .center)
                            .padding(.vertical, 24)
                    } else {
                        ForEach(groupedThreads) { group in
                            VStack(alignment: .leading, spacing: 4) {
                                Text(group.title)
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(NexusTheme.textMuted(scheme))
                                    .padding(.horizontal, 6)
                                    .padding(.top, 2)

                                ForEach(group.items) { thread in
                                    drawerThreadRow(thread)
                                }
                            }
                        }
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 12)
            }
            .scrollDismissesKeyboard(.interactively)

            Divider().overlay(NexusTheme.border(scheme, skin: model.skin))

            // Pinned Bottom Device & Settings Bar
            Button {
                onOpenSettings()
            } label: {
                HStack(spacing: 10) {
                    Circle()
                        .fill(model.authExpired ? NexusTheme.danger(scheme) : (model.discoveredDevice != nil ? NexusTheme.green(scheme) : NexusTheme.amber(scheme)))
                        .frame(width: 9, height: 9)
                    VStack(alignment: .leading, spacing: 1) {
                        Text(model.authExpired ? "登录已过期" : (model.discoveredDevice?.target.device ?? "等待电脑上线"))
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(NexusTheme.textPrimary(scheme))
                            .lineLimit(1)
                        Text(model.session?.username ?? "设置")
                            .font(.caption2)
                            .foregroundStyle(NexusTheme.textMuted(scheme))
                            .lineLimit(1)
                    }
                    Spacer()
                    Image(systemName: "gearshape")
                        .font(.body)
                        .foregroundStyle(NexusTheme.textMuted(scheme))
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 12)
                .frame(minHeight: 48)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("打开设置")
        }
        .background(NexusTheme.panel(scheme, skin: model.skin).ignoresSafeArea())
        .alert("重命名对话", isPresented: Binding(
            get: { renamingThread != nil },
            set: { if !$0 { renamingThread = nil } }
        )) {
            TextField("对话标题", text: $renameDraft)
            Button("取消", role: .cancel) { renamingThread = nil }
            Button("保存") {
                if let target = renamingThread {
                    Task { await model.renameThread(target.id, title: renameDraft) }
                }
                renamingThread = nil
            }
        }
        .confirmationDialog(
            "确认归档此对话？",
            isPresented: Binding(
                get: { archivingThread != nil },
                set: { if !$0 { archivingThread = nil } }
            ),
            titleVisibility: .visible
        ) {
            if let target = archivingThread {
                Button("归档「\(target.title)」", role: .destructive) {
                    let targetId = target.id
                    archivingThread = nil
                    Task {
                        if await model.archiveThread(targetId) {
                            onArchivedThread(targetId)
                        }
                    }
                }
            }
            Button("取消", role: .cancel) {
                archivingThread = nil
            }
        } message: {
            Text("归档后该对话将从移动端与电脑端列表中隐藏，正在进行的同步会停止。")
        }
        .sheet(item: $managingFoldersProject) { project in
            ProjectFoldersSheet(project: project)
        }
    }

    private func projectRow(id: String?, name: String, count: Int?, extraFolders: Int, project: RemoteProject?) -> some View {
        let isSelected = model.selectedProjectFilter == id
        let canManage = project != nil && (model.discoveredDevice?.supports("project_folders") == true || extraFolders > 0)
        return Button {
            model.selectedProjectFilter = id
            if let id {
                model.selectedProjectId = id
            }
        } label: {
            HStack(spacing: 8) {
                Image(systemName: id == nil ? "square.grid.2x2" : (isSelected ? "folder.fill" : "folder"))
                    .font(.caption)
                    .foregroundStyle(isSelected ? NexusTheme.accent(scheme) : NexusTheme.textMuted(scheme))
                    .frame(width: 16)
                Text(name)
                    .font(.subheadline.weight(isSelected ? .semibold : .regular))
                    .foregroundStyle(NexusTheme.textPrimary(scheme))
                    .lineLimit(1)
                Spacer()
                if let count, count > 0 {
                    Text("\(count)")
                        .font(.caption2)
                        .foregroundStyle(NexusTheme.textMuted(scheme))
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .frame(minHeight: 40)
            .background(
                isSelected ? NexusTheme.raised(scheme, skin: model.skin) : Color.clear,
                in: RoundedRectangle(cornerRadius: 8, style: .continuous)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .contextMenu {
            if let project, canManage {
                Button {
                    managingFoldersProject = project
                } label: {
                    Label("管理项目目录", systemImage: "folder.badge.gearshape")
                }
            }
            if let project {
                Button {
                    onNewChat(project.id)
                } label: {
                    Label("在此项目新建对话", systemImage: "square.and.pencil")
                }
            }
        }
    }

    private func drawerThreadRow(_ thread: DesktopThreadSummary) -> some View {
        let isSelected = activeThreadId == thread.id
        return Button {
            onSelectThread(thread.id)
        } label: {
            HStack(spacing: 8) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(thread.title)
                        .font(.subheadline.weight(isSelected ? .semibold : .regular))
                        .foregroundStyle(NexusTheme.textPrimary(scheme))
                        .lineLimit(1)
                    if model.selectedProjectFilter == nil {
                        Text(thread.projectName)
                            .font(.caption2)
                            .foregroundStyle(NexusTheme.textMuted(scheme))
                            .lineLimit(1)
                    }
                }
                Spacer(minLength: 4)
                if thread.hasPendingInteraction {
                    Text("待确认")
                        .font(.caption2.weight(.bold))
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(NexusTheme.amber(scheme).opacity(0.20), in: Capsule())
                        .foregroundStyle(NexusTheme.amber(scheme))
                } else if thread.isActive {
                    ProgressView()
                        .controlSize(.mini)
                        .tint(NexusTheme.accent(scheme))
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .frame(minHeight: 42)
            .background(
                isSelected ? NexusTheme.raised(scheme, skin: model.skin) : Color.clear,
                in: RoundedRectangle(cornerRadius: 9, style: .continuous)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .contextMenu {
            Button {
                renameDraft = thread.title
                renamingThread = thread
            } label: {
                Label("重命名", systemImage: "pencil")
            }
            Button(role: .destructive) {
                archivingThread = thread
            } label: {
                Label("归档", systemImage: "archivebox")
            }
        }
    }

    private func parseISO(_ iso: String?) -> Date? {
        guard let iso else { return nil }
        let f1 = ISO8601DateFormatter()
        f1.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f1.date(from: iso) ?? ISO8601DateFormatter().date(from: iso)
    }
}

private struct SyncedInteractionSheet: View {
    let popup: PendingApprovalPopup
    let deviceName: String
    let isSubmitting: Bool
    var skin: AppSkin = .none
    let onOpenThread: () -> Void
    let onDismiss: () -> Void
    let onApprove: (_ approved: Bool, _ scope: String?) -> Void
    let onAnswer: ([String: String]) -> Void

    @Environment(\.colorScheme) private var scheme

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    HStack(spacing: 8) {
                        Image(systemName: "desktopcomputer")
                            .font(.caption)
                            .foregroundStyle(NexusTheme.accent(scheme))
                        Text(popup.projectName.isEmpty ? deviceName : "\(deviceName) · \(popup.projectName)")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(NexusTheme.textMuted(scheme))
                            .lineLimit(1)
                        Spacer()
                        Button("查看对话", action: onOpenThread)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(NexusTheme.accent(scheme))
                            .frame(minHeight: 36)
                            .contentShape(Rectangle())
                    }

                    Text(popup.threadTitle)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(NexusTheme.textPrimary(scheme))
                        .lineLimit(2)

                    if popup.interaction.kind == "approval_request" {
                        ApprovalCardView(
                            interaction: popup.interaction,
                            isSubmitting: isSubmitting,
                            onDecide: onApprove
                        )
                        .id(popup.interaction.id)
                    } else if popup.interaction.kind == "user_question" {
                        QuestionCardView(
                            interaction: popup.interaction,
                            isSubmitting: isSubmitting,
                            onSubmit: onAnswer
                        )
                        .id(popup.interaction.id)
                    } else {
                        Text(popup.interaction.summary ?? "电脑端有待处理的交互请求，请前往确认。")
                            .font(.footnote)
                            .foregroundStyle(NexusTheme.textPrimary(scheme))
                            .padding(12)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(NexusTheme.panel(scheme, skin: skin), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    }
                }
                .padding(16)
            }
            .background(NexusTheme.background(scheme, skin: skin).ignoresSafeArea())
            .navigationTitle(popup.interaction.kind == "user_question" ? "电脑端等待回答" : "电脑端请求授权")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("稍后", action: onDismiss)
                        .font(.subheadline)
                }
            }
        }
    }
}
