import Foundation
import NexusCore
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

struct PendingApprovalPopup: Identifiable, Equatable {
    let threadId: String
    let threadTitle: String
    let projectName: String
    let runId: String
    let interaction: PendingInteraction

    var id: String { interaction.id }
}

@MainActor
final class AppViewModel: ObservableObject {
    @Published var session: AccountSession?
    @Published var discoveredDevice: DiscoveredDevice?
    @Published var remoteProjects: [RemoteProject] = []
    @Published var remoteModels: [RemoteModelOption] = []
    @Published var modelsConfigured = true
    @Published var modelsBusy = false
    @Published var desktopThreads: [DesktopThreadSummary] = []
    @Published var threadDetails: [String: DesktopThreadDetail] = [:]
    @Published var loadingThreadIds: Set<String> = []
    @Published var attachmentImages: [String: Data] = [:]
    @Published var loadingAttachmentIds: Set<String> = []
    @Published var failedAttachmentIds: Set<String> = []
    @Published var projectsBusy = false
    @Published var threadsBusy = false
    @Published var selectedProjectFilter: String? // nil = all projects
    @Published var deepLinkThreadId: String?

    @Published var authBusy = false
    @Published var authError: String?
    @Published var authExpired = false
    @Published var discoveryError: String?
    @Published var statusBanner: String?
    @Published var pingBusy = false
    @Published var pingNotice: String?
    @Published var resolvingInteractionIds: Set<String> = []
    @Published var cancellingRunIds: Set<String> = []
    @Published var activePopupInteraction: PendingApprovalPopup?

    @AppStorage("nexus.appearance") var appearanceRaw: String = AppAppearance.dark.rawValue
    @AppStorage("nexus.skin") var skinRaw: String = AppSkin.none.rawValue
    @AppStorage("nexus.lastOrigin") var lastOrigin: String = ""
    @AppStorage("nexus.lastUsername") var lastUsername: String = ""
    @AppStorage("nexus.selectedProjectId") var selectedProjectId: String = ""
    @AppStorage("nexus.permissionMode") var permissionModeRaw: String = PermissionMode.workspaceWrite.rawValue
    @AppStorage("nexus.selectedModelKey") var selectedModelKey: String = ""
    @AppStorage("nexus.reasoningEffort") var selectedReasoningEffort: String = ""

    var appearance: AppAppearance {
        get { AppAppearance(rawValue: appearanceRaw) ?? .dark }
        set { appearanceRaw = newValue.rawValue }
    }

    var skin: AppSkin {
        get { AppSkin(rawValue: skinRaw) ?? .none }
        set { skinRaw = newValue.rawValue }
    }

    var preferredPermission: PermissionMode {
        get { PermissionMode(rawValue: permissionModeRaw) ?? .workspaceWrite }
        set { permissionModeRaw = newValue.rawValue }
    }

    var pendingAttentionCount: Int {
        desktopThreads.filter { $0.hasPendingInteraction }.count
    }

    var supportsMirrorMode: Bool {
        discoveredDevice?.supports("remote_control") == true
    }

    var supportsAttachments: Bool {
        discoveredDevice?.supports("attachments") == true
    }

    var activeModelOption: RemoteModelOption? {
        if !selectedModelKey.isEmpty,
           let match = remoteModels.first(where: { $0.key == selectedModelKey }) {
            return match
        }
        return remoteModels.first(where: { $0.isDefault }) ?? remoteModels.first
    }

    var effectiveReasoningEffort: String? {
        if !selectedReasoningEffort.isEmpty {
            return selectedReasoningEffort
        }
        return activeModelOption?.defaultReasoningEffort
    }

    /// The `model` override to send to desktop (`nil` means follow desktop default).
    var requestModelOverride: String? {
        guard let active = activeModelOption else { return nil }
        return active.isDefault ? nil : active.key
    }

    /// The `reasoning_effort` override to send to desktop (`nil` means follow model default).
    var requestReasoningEffortOverride: String? {
        guard !selectedReasoningEffort.isEmpty else { return nil }
        if selectedReasoningEffort == activeModelOption?.defaultReasoningEffort {
            return nil
        }
        return selectedReasoningEffort
    }

    let notifier: LocalNotifier
    private let client: NexusRemoteClient
    private let sessionStore: SessionStore

    private var syncLoop: Task<Void, Never>?
    private var runPollTasks: [String: Task<Void, Never>] = [:]
    private var runPollThreadMap: [String: String] = [:]
    private var draftCache: [String: String] = [:]
    private var lastPingedPairId: String?
    private var isInBackground = false
    private var dismissedPopupIds: Set<String> = []
    private var notifiedInteractionIds: Set<String> = []

    private static let newThreadDraftKey = "__nexus_new_thread__"

    func cachedDraft(for threadId: String?) -> String {
        draftCache[threadId ?? Self.newThreadDraftKey] ?? ""
    }

    func saveDraft(_ text: String, for threadId: String?) {
        let key = threadId ?? Self.newThreadDraftKey
        if text.isEmpty {
            draftCache.removeValue(forKey: key)
        } else {
            draftCache[key] = text
        }
    }

    func clearDraft(for threadId: String?) {
        draftCache.removeValue(forKey: threadId ?? Self.newThreadDraftKey)
    }

    init(
        client: NexusRemoteClient = NexusRemoteClient(),
        sessionStore: SessionStore = KeychainSessionStore(),
        notifier: LocalNotifier? = nil
    ) {
        self.client = client
        self.sessionStore = sessionStore
        self.notifier = notifier ?? LocalNotifier()
        self.session = sessionStore.load()
        self.notifier.onOpenThread = { [weak self] tid in
            self?.deepLinkThreadId = tid
        }
        if session != nil {
            startSyncLoop()
        }
    }

    func handleScenePhase(_ phase: ScenePhase) {
        switch phase {
        case .active:
            isInBackground = false
            notifier.endBackgroundGracePeriod()
            Task { await notifier.refreshAuthorizationStatus() }
            if session != nil && !authExpired {
                startSyncLoop()
            }
        case .background:
            isInBackground = true
            let hasActive = !runPollTasks.isEmpty || desktopThreads.contains { $0.isActive }
            stopRunPolls()
            if hasActive {
                notifier.beginBackgroundGracePeriod { [weak self] in
                    self?.stopAllLoops()
                }
            } else {
                stopSyncLoop()
            }
        default:
            break
        }
    }

    // MARK: - Auth

    func authenticate(register: Bool, origin: String, username: String, password: String) async {
        authBusy = true
        authError = nil
        defer { authBusy = false }
        do {
            let newSession = register
                ? try await client.register(origin: origin, username: username, password: password)
                : try await client.login(origin: origin, username: username, password: password)
            try sessionStore.save(newSession)
            lastOrigin = newSession.origin
            lastUsername = newSession.username
            session = newSession
            authExpired = false
            discoveredDevice = nil
            remoteProjects = []
            remoteModels = []
            desktopThreads = []
            threadDetails = [:]
            draftCache.removeAll()
            activePopupInteraction = nil
            dismissedPopupIds.removeAll()
            notifiedInteractionIds.removeAll()
            lastPingedPairId = nil
            discoveryError = nil
            haptic(.success)
            startSyncLoop()
        } catch {
            authError = error.localizedDescription
            haptic(.error)
        }
    }

    /// Returns to LoginView after 401 expiration while preserving `lastOrigin` and `lastUsername`.
    func relogin() {
        stopAllLoops()
        sessionStore.clear()
        session = nil
        authExpired = false
        authError = nil
        discoveredDevice = nil
        remoteProjects = []
        remoteModels = []
        desktopThreads = []
        threadDetails = [:]
        draftCache.removeAll()
        activePopupInteraction = nil
        dismissedPopupIds.removeAll()
        notifiedInteractionIds.removeAll()
        lastPingedPairId = nil
        discoveryError = nil
        pingNotice = nil
        notifier.updateBadge(0)
    }

    func logout() async {
        stopAllLoops()
        let current = session
        sessionStore.clear()
        session = nil
        authExpired = false
        discoveredDevice = nil
        remoteProjects = []
        remoteModels = []
        desktopThreads = []
        threadDetails = [:]
        draftCache.removeAll()
        activePopupInteraction = nil
        dismissedPopupIds.removeAll()
        notifiedInteractionIds.removeAll()
        lastPingedPairId = nil
        discoveryError = nil
        pingNotice = nil
        notifier.updateBadge(0)
        if let current {
            let confirmed = await client.logout(session: current)
            if !confirmed {
                statusBanner = "已在本机退出登录（中转未确认注销，原令牌将在到期后失效）。"
            }
        }
    }

    private func handleUnauthorized(_ error: NexusRelayError) {
        authExpired = true
        discoveryError = error.localizedDescription
        discoveredDevice = nil
        stopAllLoops()
    }

    // MARK: - Sync Loop (Device + Projects + Desktop Threads)

    func startSyncLoop() {
        syncLoop?.cancel()
        syncLoop = Task { [weak self] in
            guard let self else { return }
            while !Task.isCancelled {
                await self.refreshAll(forcePing: false)
                try? await Task.sleep(nanoseconds: 5_000_000_000)
            }
        }
    }

    func stopSyncLoop() {
        syncLoop?.cancel()
        syncLoop = nil
    }

    private func stopRunPolls() {
        for (_, task) in runPollTasks {
            task.cancel()
        }
        runPollTasks.removeAll()
        runPollThreadMap.removeAll()
    }

    private func stopAllLoops() {
        stopSyncLoop()
        stopRunPolls()
    }

    func refreshAll(forcePing: Bool) async {
        guard let session else { return }
        do {
            let found = try await client.discoverDevice(session: session)
            authExpired = false
            discoveryError = nil
            guard var found else {
                discoveredDevice = nil
                lastPingedPairId = nil
                return
            }
            if let existing = discoveredDevice, existing.pairId == found.pairId, !forcePing {
                found.capabilities = existing.capabilities
                found.allProjects = existing.allProjects
                found.defaultRoot = existing.defaultRoot
            }
            let pairChanged = lastPingedPairId != found.pairId
            if forcePing || pairChanged {
                if let pinged = try? await client.ping(session: session, device: found) {
                    found = pinged
                    lastPingedPairId = found.pairId
                }
            }
            discoveredDevice = found

            if found.supports("projects") && (pairChanged || forcePing || remoteProjects.isEmpty) {
                await refreshProjects()
            }
            if found.supports("models") && (pairChanged || forcePing || remoteModels.isEmpty) {
                await refreshModels()
            }
            if found.supports("threads") {
                await refreshThreads()
            }
        } catch let relayError as NexusRelayError where relayError == .unauthorized {
            handleUnauthorized(relayError)
        } catch {
            if !Self.isCancellation(error) {
                discoveryError = error.localizedDescription
            }
        }
    }

    func testConnection() async {
        guard let session, let device = discoveredDevice else {
            pingNotice = "未连接到电脑端 NEXUS。"
            return
        }
        pingBusy = true
        pingNotice = nil
        defer { pingBusy = false }
        do {
            let pinged = try await client.ping(session: session, device: device)
            discoveredDevice = pinged
            lastPingedPairId = pinged.pairId
            if pinged.supports("remote_control") {
                pingNotice = "已连接 \(pinged.target.device)，支持全部项目、多轮历史同步、实时流式输出与远程审批。"
                await refreshProjects()
                if pinged.supports("models") {
                    await refreshModels()
                }
                await refreshThreads()
            } else {
                pingNotice = "已连接 \(pinged.target.device)，请在电脑端「设置 → 远程主机」点击「一键开启手机远控」以启用完整镜像模式。"
            }
            haptic(.success)
        } catch let relayError as NexusRelayError where relayError == .unauthorized {
            handleUnauthorized(relayError)
            pingNotice = relayError.localizedDescription
            haptic(.error)
        } catch {
            if !Self.isCancellation(error) {
                pingNotice = error.localizedDescription
                haptic(.error)
            }
        }
    }

    // MARK: - Models

    func refreshModels() async {
        guard let session, let device = discoveredDevice, device.supports("models") else { return }
        modelsBusy = true
        defer { modelsBusy = false }
        do {
            let catalog = try await client.listModels(session: session, device: device)
            modelsConfigured = catalog.configured
            remoteModels = catalog.models
            if !selectedModelKey.isEmpty,
               !catalog.models.contains(where: { $0.key == selectedModelKey }) {
                selectedModelKey = ""
                selectedReasoningEffort = ""
            }
        } catch {
            // Retain cached model list during transient hiccups.
        }
    }

    func selectModel(_ option: RemoteModelOption) {
        selectedModelKey = option.isDefault ? "" : option.key
        if !selectedReasoningEffort.isEmpty,
           !option.effectiveSupportedLevels.contains(selectedReasoningEffort) {
            selectedReasoningEffort = ""
        }
        haptic(.light)
    }

    func selectReasoningEffort(_ effort: String?) {
        guard let effort, !effort.isEmpty else {
            selectedReasoningEffort = ""
            haptic(.light)
            return
        }
        if effort == activeModelOption?.defaultReasoningEffort {
            selectedReasoningEffort = ""
        } else {
            selectedReasoningEffort = effort
        }
        haptic(.light)
    }

    // MARK: - Projects

    func refreshProjects() async {
        guard let session, let device = discoveredDevice, device.supports("projects") else { return }
        projectsBusy = true
        defer { projectsBusy = false }
        do {
            let resp = try await client.listProjects(session: session, device: device)
            remoteProjects = resp.projects
            if var updated = discoveredDevice, updated.pairId == device.pairId {
                if let all = resp.allProjects { updated.allProjects = all }
                if let root = resp.defaultRoot { updated.defaultRoot = root }
                discoveredDevice = updated
            }
            if !remoteProjects.contains(where: { $0.id == selectedProjectId }) {
                selectedProjectId = remoteProjects.first(where: { $0.id == "default" })?.id
                    ?? remoteProjects.first?.id
                    ?? ""
            }
        } catch {
            // Retain cached project list on temporary hiccup.
        }
    }

    func defaultProject() -> RemoteProject? {
        if let filter = selectedProjectFilter,
           let match = remoteProjects.first(where: { $0.id == filter }) {
            return match
        }
        if let match = remoteProjects.first(where: { $0.id == selectedProjectId }) {
            return match
        }
        return remoteProjects.first(where: { $0.id == "default" }) ?? remoteProjects.first
    }

    func permissionMode(for projectId: String) -> PermissionMode {
        if let project = remoteProjects.first(where: { $0.id == projectId }),
           let preset = project.permissionPreset {
            return preset.permissionMode
        }
        return preferredPermission
    }

    func setProjectPermission(
        projectId: String,
        mode: PermissionMode,
        fullAccessApproved: Bool
    ) async {
        guard let session, let device = discoveredDevice else {
            statusBanner = "电脑离线，无法修改权限。"
            return
        }
        do {
            let saved = try await client.setProjectPermission(
                session: session,
                device: device,
                projectId: projectId,
                permissionMode: mode,
                fullAccessApproved: fullAccessApproved
            )
            if let idx = remoteProjects.firstIndex(where: { $0.id == projectId }) {
                remoteProjects[idx].permissionPreset = saved
            }
            preferredPermission = saved.permissionMode
            haptic(.light)
        } catch let relayError as NexusRelayError where relayError == .unauthorized {
            handleUnauthorized(relayError)
            haptic(.error)
        } catch {
            statusBanner = "修改权限失败：\(error.localizedDescription)"
            haptic(.error)
        }
    }

    func listRemoteDirs(path: String? = nil, showHidden: Bool = false) async throws -> RemoteDirListing {
        guard let session, let device = discoveredDevice else {
            throw NexusRelayError.receiverOffline
        }
        guard device.supports("browse_dirs") else {
            throw NexusRelayError.unsupportedAction("请先升级并重启电脑端 NEXUS 以支持远程目录浏览")
        }
        return try await client.listDirs(
            session: session,
            device: device,
            path: path,
            showHidden: showHidden
        )
    }

    func createRemoteProject(
        name: String,
        path: String?,
        createDir: Bool,
        folders: [String]? = nil,
        primaryPath: String? = nil,
        reviewed: Bool = false,
        permissionMode: PermissionMode? = nil,
        fullAccessApproved: Bool = false
    ) async throws -> RemoteProject {
        guard let session, let device = discoveredDevice else {
            throw NexusRelayError.receiverOffline
        }
        guard device.supports("create_project") else {
            throw NexusRelayError.unsupportedAction("请先在电脑端点击「一键开启手机远控」以允许新建项目")
        }
        let created = try await client.createProject(
            session: session,
            device: device,
            name: name,
            path: path,
            createDir: createDir,
            folders: folders,
            primaryPath: primaryPath,
            reviewed: reviewed,
            permissionMode: permissionMode,
            fullAccessApproved: fullAccessApproved
        )
        remoteProjects.removeAll { $0.id == created.id }
        remoteProjects.insert(created, at: 0)
        selectedProjectId = created.id
        if let preset = created.permissionPreset {
            preferredPermission = preset.permissionMode
        }
        haptic(.success)
        return created
    }

    func updateRemoteProjectFolders(
        projectId: String,
        folders: [String],
        primaryPath: String,
        reviewed: Bool
    ) async throws -> RemoteProject {
        guard let session, let device = discoveredDevice else {
            throw NexusRelayError.receiverOffline
        }
        guard device.supports("project_folders") else {
            throw NexusRelayError.unsupportedAction("当前电脑端版本暂不支持远程修改项目目录，请升级电脑端后重试")
        }
        let updated = try await client.updateProjectFolders(
            session: session,
            device: device,
            projectId: projectId,
            folders: folders,
            primaryPath: primaryPath,
            reviewed: reviewed
        )
        if let idx = remoteProjects.firstIndex(where: { $0.id == updated.id }) {
            remoteProjects[idx] = updated
        } else {
            remoteProjects.insert(updated, at: 0)
        }
        haptic(.success)
        return updated
    }

    // MARK: - Desktop Mirror Threads

    func refreshThreads() async {
        guard let session, let device = discoveredDevice, device.supports("threads") else { return }
        threadsBusy = true
        defer { threadsBusy = false }
        do {
            let list = try await client.listThreads(session: session, device: device, projectId: nil, limit: 60)
            desktopThreads = list
            notifier.updateBadge(pendingAttentionCount)

            // Sync desktop-initiated runs & pending approvals immediately to iOS!
            for thread in list {
                guard let runId = thread.activeRunId, !runId.isEmpty else { continue }
                if thread.hasPendingInteraction {
                    if threadDetails[thread.id]?.runs.contains(where: { $0.id == runId }) != true,
                       !loadingThreadIds.contains(thread.id) {
                        Task { [weak self] in await self?.loadThread(thread.id) }
                    }
                    if !isInBackground {
                        startPollingRun(threadId: thread.id, runId: runId, device: device)
                    } else if !loadingThreadIds.contains(thread.id) {
                        Task { [weak self] in await self?.loadThread(thread.id) }
                    }
                } else if thread.isActive,
                          let loaded = threadDetails[thread.id] {
                    if !loaded.runs.contains(where: { $0.id == runId }),
                       !loadingThreadIds.contains(thread.id) {
                        Task { [weak self] in await self?.loadThread(thread.id) }
                    } else if !isInBackground {
                        startPollingRun(threadId: thread.id, runId: runId, device: device)
                    }
                }
            }

            // Reconcile any locally cached threads still marked active (e.g. after returning from background).
            let remoteById = Dictionary(uniqueKeysWithValues: list.map { ($0.id, $0) })
            for (tid, detail) in threadDetails {
                let locallyActive = detail.thread.isActive || detail.runs.contains(where: { $0.isActive })
                guard locallyActive else { continue }

                if let remote = remoteById[tid], remote.isActive, let runId = remote.activeRunId, !runId.isEmpty {
                    if !detail.runs.contains(where: { $0.id == runId }) {
                        if !loadingThreadIds.contains(tid) {
                            Task { [weak self] in await self?.loadThread(tid) }
                        }
                    } else if !isInBackground {
                        startPollingRun(threadId: tid, runId: runId, device: device)
                    }
                } else if !loadingThreadIds.contains(tid) {
                    let wasWaiting = detail.runs.contains(where: { $0.status == "waiting" })
                    let title = detail.thread.title
                    Task { [weak self] in
                        guard let self else { return }
                        await self.loadThread(tid)
                        if self.isInBackground && !wasWaiting {
                            self.notifier.notify(
                                id: "done-\(tid)",
                                title: "NEXUS 回复已完成",
                                body: title,
                                threadId: tid
                            )
                        }
                    }
                }
            }

            // Auto-dismiss popup if the desktop already resolved or ended the interaction.
            if let popup = activePopupInteraction {
                let match = remoteById[popup.threadId]
                if match == nil || match?.hasPendingInteraction == false {
                    notifier.removeDelivered(ids: ["wait-\(popup.id)"])
                    activePopupInteraction = nil
                }
            }
        } catch let relayError as NexusRelayError where relayError == .unauthorized {
            handleUnauthorized(relayError)
        } catch {
            // Keep existing list visible during transient network hiccups.
        }
    }

    func dismissPopup(_ interactionId: String) {
        dismissedPopupIds.insert(interactionId)
        if activePopupInteraction?.id == interactionId {
            activePopupInteraction = nil
        }
    }

    func reopenPendingPopup(for threadId: String) {
        if let detail = threadDetails[threadId],
           let waitingRun = detail.runs.last(where: { $0.status == "waiting" && $0.pendingInteraction != nil }),
           let interaction = waitingRun.pendingInteraction {
            dismissedPopupIds.remove(interaction.id)
            presentInteractionIfNeeded(threadId: threadId, runId: waitingRun.id, interaction: interaction)
            return
        }
        Task { [weak self] in
            guard let self else { return }
            await self.loadThread(threadId)
            if let detail = self.threadDetails[threadId],
               let waitingRun = detail.runs.last(where: { $0.status == "waiting" && $0.pendingInteraction != nil }),
               let interaction = waitingRun.pendingInteraction {
                self.dismissedPopupIds.remove(interaction.id)
                self.presentInteractionIfNeeded(threadId: threadId, runId: waitingRun.id, interaction: interaction)
            }
        }
    }

    private func presentInteractionIfNeeded(threadId: String, runId: String, interaction: PendingInteraction?) {
        guard let interaction else {
            if let popup = activePopupInteraction, popup.runId == runId {
                notifier.removeDelivered(ids: ["wait-\(popup.id)"])
                activePopupInteraction = nil
            }
            return
        }
        if !notifiedInteractionIds.contains(interaction.id) {
            notifiedInteractionIds.insert(interaction.id)
            haptic(.warning)
            // Only send system notification banner in background; foreground uses in-app popup/banner.
            if isInBackground {
                let title = interaction.kind == "user_question" ? "NEXUS 需要你的回答" : "NEXUS 等待审批"
                let body = interaction.summary ?? interaction.questions?.first?.question ?? "点击确认"
                notifier.notify(id: "wait-\(interaction.id)", title: title, body: body, threadId: threadId)
            }
        }
        guard !dismissedPopupIds.contains(interaction.id) else { return }
        if activePopupInteraction?.id != interaction.id {
            let summary = desktopThreads.first(where: { $0.id == threadId }) ?? threadDetails[threadId]?.thread
            activePopupInteraction = PendingApprovalPopup(
                threadId: threadId,
                threadTitle: summary?.title ?? "电脑端对话",
                projectName: summary?.projectName ?? "",
                runId: runId,
                interaction: interaction
            )
        }
    }

    func loadThread(_ threadId: String) async {
        guard let session, let device = discoveredDevice, device.supports("threads") else { return }
        loadingThreadIds.insert(threadId)
        defer { loadingThreadIds.remove(threadId) }
        do {
            var detail = try await client.getThread(session: session, device: device, threadId: threadId, limit: 25)
            // Expand any truncated long answers cleanly on demand for the latest run.
            if let lastIdx = detail.runs.indices.last,
               detail.runs[lastIdx].status == "completed",
               let next = detail.runs[lastIdx].nextOffset,
               let head = detail.runs[lastIdx].answer {
                if let full = try? await client.collectFullRunAnswer(
                    session: session,
                    device: device,
                    runId: detail.runs[lastIdx].id,
                    initialText: head,
                    initialNextOffset: next
                ) {
                    detail.runs[lastIdx].answer = full
                    detail.runs[lastIdx].nextOffset = nil
                }
            }
            threadDetails[threadId] = detail
            if let activeRun = detail.runs.last(where: { $0.isActive }) {
                if activeRun.status == "waiting" {
                    presentInteractionIfNeeded(threadId: threadId, runId: activeRun.id, interaction: activeRun.pendingInteraction)
                }
                if !isInBackground {
                    startPollingRun(threadId: threadId, runId: activeRun.id, device: device)
                }
            }
        } catch let relayError as NexusRelayError where relayError == .unauthorized {
            handleUnauthorized(relayError)
        } catch {
            if !Self.isCancellation(error) {
                statusBanner = "加载对话失败：\(error.localizedDescription)"
            }
        }
    }

    func renameThread(_ threadId: String, title: String) async {
        guard let session, let device = discoveredDevice else { return }
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        do {
            try await client.renameThread(session: session, device: device, threadId: threadId, title: trimmed)
            if let idx = desktopThreads.firstIndex(where: { $0.id == threadId }) {
                desktopThreads[idx].title = trimmed
            }
            threadDetails[threadId]?.thread.title = trimmed
        } catch let relayError as NexusRelayError where relayError == .unauthorized {
            handleUnauthorized(relayError)
        } catch {
            statusBanner = "重命名失败：\(error.localizedDescription)"
        }
    }

    @discardableResult
    func archiveThread(_ threadId: String) async -> Bool {
        guard let session, let device = discoveredDevice else { return false }
        do {
            try await client.archiveThread(session: session, device: device, threadId: threadId)

            // Cancel any run polling tasks tied to this thread.
            var runIdsToCancel = Set(runPollThreadMap.filter { $0.value == threadId }.map(\.key))
            if let activeRunId = desktopThreads.first(where: { $0.id == threadId })?.activeRunId {
                runIdsToCancel.insert(activeRunId)
            }
            if let cachedRuns = threadDetails[threadId]?.runs {
                for r in cachedRuns { runIdsToCancel.insert(r.id) }
            }
            for runId in runIdsToCancel {
                runPollTasks[runId]?.cancel()
                runPollTasks.removeValue(forKey: runId)
                runPollThreadMap.removeValue(forKey: runId)
            }

            if let popup = activePopupInteraction, popup.threadId == threadId {
                notifier.removeDelivered(ids: ["wait-\(popup.id)"])
                activePopupInteraction = nil
            }

            desktopThreads.removeAll { $0.id == threadId }
            threadDetails.removeValue(forKey: threadId)
            clearDraft(for: threadId)
            notifier.updateBadge(pendingAttentionCount)
            haptic(.light)
            return true
        } catch let relayError as NexusRelayError where relayError == .unauthorized {
            handleUnauthorized(relayError)
            return false
        } catch {
            statusBanner = "归档失败：\(error.localizedDescription)"
            return false
        }
    }

    // MARK: - Direct Instant Messaging & Live Streaming

    private static func attachmentCacheURL(for id: String) -> URL? {
        let safe = id.filter { $0.isLetter || $0.isNumber || $0 == "-" || $0 == "_" }
        guard !safe.isEmpty,
              let base = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first
        else { return nil }
        let dir = base.appendingPathComponent("nexus-attachments", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir.appendingPathComponent("\(safe).img")
    }

    func cacheAttachmentImage(id: String, data: Data) {
        guard !id.isEmpty, !data.isEmpty else { return }
        attachmentImages[id] = data
        failedAttachmentIds.remove(id)
        if let url = Self.attachmentCacheURL(for: id) {
            Task.detached(priority: .utility) {
                try? data.write(to: url, options: .atomic)
            }
        }
    }

    func loadAttachmentPreviewIfNeeded(
        attachment: RemoteAttachment,
        projectId: String,
        threadId: String?
    ) async {
        guard attachment.isImage else { return }
        let id = attachment.id
        if attachmentImages[id] != nil || loadingAttachmentIds.contains(id) {
            return
        }
        if let url = Self.attachmentCacheURL(for: id),
           let cached = try? Data(contentsOf: url),
           !cached.isEmpty {
            attachmentImages[id] = cached
            failedAttachmentIds.remove(id)
            return
        }
        guard let session, let device = discoveredDevice, device.supports("attachments") else {
            return
        }
        loadingAttachmentIds.insert(id)
        defer { loadingAttachmentIds.remove(id) }
        do {
            let data = try await client.fetchAttachmentPreview(
                session: session,
                device: device,
                attachmentId: id,
                projectId: projectId,
                threadId: threadId,
                maxDim: 640
            )
            cacheAttachmentImage(id: id, data: data)
        } catch {
            if !Self.isCancellation(error) {
                failedAttachmentIds.insert(id)
            }
        }
    }

    func uploadAttachment(
        projectId: String?,
        threadId: String?,
        name: String,
        data: Data,
        onProgress: (@Sendable (Double) -> Void)? = nil
    ) async throws -> RemoteAttachment {
        guard let session, let device = discoveredDevice else {
            throw NexusRelayError.receiverOffline
        }
        guard device.supports("attachments") else {
            throw NexusRelayError.unsupportedAction("电脑端 NEXUS 尚未更新，暂不支持手机附件上传")
        }
        let chosenProjectId = projectId ?? defaultProject()?.id ?? "default"
        return try await client.uploadAttachment(
            session: session,
            device: device,
            projectId: chosenProjectId,
            threadId: threadId,
            name: name,
            data: data,
            onProgress: onProgress
        )
    }

    /// Sends immediately into the real desktop thread (or creates one if `threadId == nil`) — NO confirmation modal.
    /// Returns the real desktop `threadId`.
    func sendDirectMessage(
        prompt rawPrompt: String,
        attachments: [RemoteAttachment] = [],
        threadId: String?,
        projectId: String?,
        permissionMode: PermissionMode,
        model: String? = nil,
        reasoningEffort: String? = nil
    ) async throws -> String {
        let prompt = rawPrompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !prompt.isEmpty || !attachments.isEmpty else {
            throw NexusRelayError.unsupportedAction("请输入内容或添加附件")
        }
        guard let session, let device = discoveredDevice else {
            throw NexusRelayError.receiverOffline
        }
        guard device.supports("remote_control") else {
            throw NexusRelayError.unsupportedAction("请先在电脑端 NEXUS 点击「一键开启手机远控」")
        }

        let chosenProjectId = projectId ?? defaultProject()?.id ?? "default"
        let chosenModel = model ?? requestModelOverride
        let chosenEffort = reasoningEffort ?? requestReasoningEffortOverride
        let tempRunId = "optimistic-\(UUID().uuidString)"
        if let threadId {
            let optimistic = DesktopRunItem(
                id: tempRunId,
                status: "submitting",
                prompt: prompt,
                attachments: attachments.isEmpty ? nil : attachments,
                permissionMode: permissionMode.rawValue,
                model: chosenModel,
                reasoningEffort: chosenEffort
            )
            if threadDetails[threadId] != nil {
                threadDetails[threadId]?.runs.append(optimistic)
            }
        }
        haptic(.light)
        Task { await notifier.requestPermissionIfNeeded() }

        do {
            let resp = try await client.sendMessage(
                session: session,
                device: device,
                projectId: chosenProjectId,
                threadId: threadId,
                prompt: prompt,
                attachments: attachments,
                permissionMode: permissionMode,
                fullAccessApproved: permissionMode == .fullAccess,
                model: chosenModel,
                reasoningEffort: chosenEffort
            )
            if resp.status == "busy" {
                if let threadId {
                    threadDetails[threadId]?.runs.removeAll { $0.id == tempRunId }
                }
                throw NexusRelayError.unsupportedAction(resp.detail ?? "当前对话正在执行中")
            }
            guard let realThreadId = resp.threadId, let realRunId = resp.runId else {
                if let threadId {
                    threadDetails[threadId]?.runs.removeAll { $0.id == tempRunId }
                }
                if let detail = resp.detail, !detail.isEmpty {
                    throw NexusRelayError.unsupportedAction(detail)
                }
                throw NexusRelayError.invalidResponse
            }

            let projectName = remoteProjects.first(where: { $0.id == (resp.workspaceId ?? chosenProjectId) })?.name
                ?? (resp.workspaceId ?? chosenProjectId)
            let resolvedAttachments = resp.attachments ?? (attachments.isEmpty ? nil : attachments)
            let realRun = DesktopRunItem(
                id: realRunId,
                status: "running",
                prompt: prompt,
                attachments: resolvedAttachments,
                permissionMode: permissionMode.rawValue
            )

            if var existing = threadDetails[realThreadId] {
                existing.runs.removeAll { $0.id == tempRunId }
                if !existing.runs.contains(where: { $0.id == realRunId }) {
                    existing.runs.append(realRun)
                }
                if let newTitle = resp.title, !newTitle.isEmpty {
                    existing.thread.title = newTitle
                }
                existing.thread.activeStatus = "running"
                existing.thread.activeRunId = realRunId
                threadDetails[realThreadId] = existing
            } else {
                let fallbackTitle = !prompt.isEmpty
                    ? String(prompt.prefix(40))
                    : (attachments.first.map { "附件：\($0.name)" } ?? "附件消息")
                let summary = DesktopThreadSummary(
                    id: realThreadId,
                    title: resp.title ?? fallbackTitle,
                    workspaceId: resp.workspaceId ?? chosenProjectId,
                    projectName: projectName,
                    activeStatus: "running",
                    activeRunId: realRunId
                )
                threadDetails[realThreadId] = DesktopThreadDetail(thread: summary, runs: [realRun])
            }

            // Mirror immediately in the thread list so switching back shows it at the top.
            let updatedSummary = threadDetails[realThreadId]!.thread
            desktopThreads.removeAll { $0.id == realThreadId }
            desktopThreads.insert(updatedSummary, at: 0)

            startPollingRun(threadId: realThreadId, runId: realRunId, device: device)
            return realThreadId
        } catch let relayError as NexusRelayError where relayError == .unauthorized {
            if let threadId {
                threadDetails[threadId]?.runs.removeAll { $0.id == tempRunId }
            }
            handleUnauthorized(relayError)
            throw relayError
        } catch {
            if let threadId {
                threadDetails[threadId]?.runs.removeAll { $0.id == tempRunId }
            }
            throw error
        }
    }

    func resolveApproval(
        threadId: String,
        runId: String,
        interaction: PendingInteraction,
        approved: Bool,
        scope: String?
    ) async {
        guard let session, let device = discoveredDevice else {
            statusBanner = "电脑已离线，无法提交审批。"
            return
        }
        resolvingInteractionIds.insert(interaction.id)
        defer { resolvingInteractionIds.remove(interaction.id) }
        do {
            _ = try await client.resolveApprovalByRun(
                session: session,
                device: device,
                runId: runId,
                interactionId: interaction.id,
                approved: approved,
                scope: scope
            )
            mutateRun(threadId: threadId, runId: runId) { run in
                run.pendingInteraction = nil
                run.status = "running"
            }
            notifier.removeDelivered(ids: ["wait-\(interaction.id)"])
            if activePopupInteraction?.id == interaction.id {
                activePopupInteraction = nil
            }
            updateThreadActiveState(threadId: threadId, status: "running", runId: runId, hasPending: false)
            haptic(approved ? .success : .warning)
        } catch let relayError as NexusRelayError where relayError == .unauthorized {
            handleUnauthorized(relayError)
            haptic(.error)
        } catch {
            statusBanner = "审批提交失败：\(error.localizedDescription)"
            haptic(.error)
        }
    }

    func resolveQuestion(
        threadId: String,
        runId: String,
        interaction: PendingInteraction,
        answers: [String: String]
    ) async {
        guard let session, let device = discoveredDevice else {
            statusBanner = "电脑已离线，无法提交回答。"
            return
        }
        resolvingInteractionIds.insert(interaction.id)
        defer { resolvingInteractionIds.remove(interaction.id) }
        do {
            _ = try await client.resolveQuestionByRun(
                session: session,
                device: device,
                runId: runId,
                interactionId: interaction.id,
                answers: answers
            )
            mutateRun(threadId: threadId, runId: runId) { run in
                run.pendingInteraction = nil
                run.status = "running"
            }
            notifier.removeDelivered(ids: ["wait-\(interaction.id)"])
            if activePopupInteraction?.id == interaction.id {
                activePopupInteraction = nil
            }
            updateThreadActiveState(threadId: threadId, status: "running", runId: runId, hasPending: false)
            haptic(.success)
        } catch let relayError as NexusRelayError where relayError == .unauthorized {
            handleUnauthorized(relayError)
            haptic(.error)
        } catch {
            statusBanner = "回答提交失败：\(error.localizedDescription)"
            haptic(.error)
        }
    }

    func stopRun(threadId: String, runId: String) async {
        guard let session, let device = discoveredDevice else { return }
        cancellingRunIds.insert(runId)
        defer { cancellingRunIds.remove(runId) }
        do {
            let res = try await client.cancelRun(session: session, device: device, runId: runId)
            runPollTasks[runId]?.cancel()
            runPollTasks.removeValue(forKey: runId)
            runPollThreadMap.removeValue(forKey: runId)
            if let popup = activePopupInteraction, popup.runId == runId {
                notifier.removeDelivered(ids: ["wait-\(popup.id)"])
                activePopupInteraction = nil
            }
            mutateRun(threadId: threadId, runId: runId) { run in
                run.status = res.status ?? "cancelled"
                run.pendingInteraction = nil
                run.detail = "已停止"
            }
            updateThreadActiveState(threadId: threadId, status: nil, runId: nil, hasPending: false)
            haptic(.warning)
        } catch let relayError as NexusRelayError where relayError == .unauthorized {
            handleUnauthorized(relayError)
        } catch {
            statusBanner = "停止失败：\(error.localizedDescription)"
            if !isInBackground {
                startPollingRun(threadId: threadId, runId: runId, device: device)
            }
        }
    }

    // MARK: - Live Streaming Run Poller

    private func startPollingRun(threadId: String, runId: String, device: DiscoveredDevice) {
        guard !isInBackground else { return }
        if runPollTasks[runId] != nil { return }
        runPollThreadMap[runId] = threadId
        runPollTasks[runId] = Task { [weak self] in
            guard let self else { return }
            defer {
                self.runPollTasks.removeValue(forKey: runId)
                self.runPollThreadMap.removeValue(forKey: runId)
            }

            var failures = 0

            while !Task.isCancelled {
                guard let session = self.session else { return }
                do {
                    let poll = try await self.client.pollRun(session: session, device: device, runId: runId)
                    failures = 0

                    switch poll.status {
                    case "completed":
                        self.presentInteractionIfNeeded(threadId: threadId, runId: runId, interaction: nil)
                        let fullAnswer: String
                        if let head = poll.answer {
                            fullAnswer = (try? await self.client.collectFullRunAnswer(
                                session: session,
                                device: device,
                                runId: runId,
                                initialText: head,
                                initialNextOffset: poll.nextOffset
                            )) ?? head
                        } else {
                            fullAnswer = ""
                        }
                        self.mutateRun(threadId: threadId, runId: runId) { run in
                            run.status = "completed"
                            run.round = poll.round ?? run.round
                            run.elapsedSeconds = poll.elapsedSeconds ?? run.elapsedSeconds
                            if let steps = poll.steps { run.steps = steps }
                            run.streamingText = nil
                            run.pendingInteraction = nil
                            run.answer = fullAnswer
                            run.nextOffset = nil
                            run.detail = nil
                        }
                        self.updateThreadActiveState(threadId: threadId, status: nil, runId: nil, hasPending: false)
                        self.haptic(.success)
                        if self.isInBackground {
                            self.notifier.notify(
                                id: "done-\(runId)",
                                title: "NEXUS 回复已完成",
                                body: self.threadDetails[threadId]?.thread.title ?? "点击查看答复",
                                threadId: threadId
                            )
                        }
                        await self.refreshThreads()
                        return

                    case "waiting":
                        let interaction = poll.pendingInteraction
                        self.mutateRun(threadId: threadId, runId: runId) { run in
                            run.status = "waiting"
                            run.round = poll.round ?? run.round
                            run.elapsedSeconds = poll.elapsedSeconds ?? run.elapsedSeconds
                            if let steps = poll.steps { run.steps = steps }
                            if let stream = poll.streamingText, !stream.isEmpty { run.streamingText = stream }
                            run.pendingInteraction = interaction
                        }
                        self.updateThreadActiveState(threadId: threadId, status: "waiting", runId: runId, hasPending: interaction != nil)
                        self.presentInteractionIfNeeded(threadId: threadId, runId: runId, interaction: interaction)

                    case "running":
                        self.presentInteractionIfNeeded(threadId: threadId, runId: runId, interaction: nil)
                        self.mutateRun(threadId: threadId, runId: runId) { run in
                            run.status = "running"
                            run.round = poll.round ?? run.round
                            run.elapsedSeconds = poll.elapsedSeconds ?? run.elapsedSeconds
                            if let steps = poll.steps { run.steps = steps }
                            if let stream = poll.streamingText, !stream.isEmpty { run.streamingText = stream }
                            run.pendingInteraction = nil
                        }
                        self.updateThreadActiveState(threadId: threadId, status: "running", runId: runId, hasPending: false)

                    case "cancelled", "failed", "interrupted":
                        self.presentInteractionIfNeeded(threadId: threadId, runId: runId, interaction: nil)
                        self.mutateRun(threadId: threadId, runId: runId) { run in
                            run.status = poll.status
                            if let steps = poll.steps { run.steps = steps }
                            run.pendingInteraction = nil
                            run.detail = poll.detail ?? (poll.status == "cancelled" ? "已停止" : "执行未完成")
                        }
                        self.updateThreadActiveState(threadId: threadId, status: nil, runId: nil, hasPending: false)
                        if poll.status != "cancelled" { self.haptic(.error) }
                        await self.refreshThreads()
                        return

                    default:
                        break
                    }
                } catch let relayError as NexusRelayError where relayError == .unauthorized {
                    self.handleUnauthorized(relayError)
                    return
                } catch {
                    if Self.isCancellation(error) { break }
                    failures += 1
                    if failures > 10 {
                        self.mutateRun(threadId: threadId, runId: runId) { run in
                            run.detail = "网络暂时中断，下拉刷新可恢复同步"
                        }
                        return
                    }
                }

                try? await Task.sleep(nanoseconds: 1_200_000_000)
            }
        }
    }

    // MARK: - Helpers

    private static func isCancellation(_ error: Error) -> Bool {
        if error is CancellationError || Task.isCancelled { return true }
        if let urlError = error as? URLError, urlError.code == .cancelled { return true }
        let nsError = error as NSError
        return nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled
    }

    private func mutateRun(threadId: String, runId: String, _ block: (inout DesktopRunItem) -> Void) {
        guard var detail = threadDetails[threadId],
              let idx = detail.runs.firstIndex(where: { $0.id == runId })
        else { return }
        block(&detail.runs[idx])
        threadDetails[threadId] = detail
    }

    private func updateThreadActiveState(threadId: String, status: String?, runId: String?, hasPending: Bool) {
        if let idx = desktopThreads.firstIndex(where: { $0.id == threadId }) {
            desktopThreads[idx].activeStatus = status
            desktopThreads[idx].activeRunId = runId
            desktopThreads[idx].hasPendingInteraction = hasPending
        }
        threadDetails[threadId]?.thread.activeStatus = status
        threadDetails[threadId]?.thread.activeRunId = runId
        threadDetails[threadId]?.thread.hasPendingInteraction = hasPending
        notifier.updateBadge(pendingAttentionCount)
    }

    enum HapticKind { case light, success, warning, error }

    private func haptic(_ kind: HapticKind) {
        #if canImport(UIKit)
        switch kind {
        case .light: UIImpactFeedbackGenerator(style: .light).impactOccurred()
        case .success: UINotificationFeedbackGenerator().notificationOccurred(.success)
        case .warning: UINotificationFeedbackGenerator().notificationOccurred(.warning)
        case .error: UINotificationFeedbackGenerator().notificationOccurred(.error)
        }
        #endif
    }
}
