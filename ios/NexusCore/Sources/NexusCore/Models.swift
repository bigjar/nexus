import Foundation

public enum PermissionMode: String, Codable, Equatable, CaseIterable, Sendable {
    case readOnly = "read-only"
    case workspaceWrite = "workspace-write"
    case fullAccess = "full-access"

    public var displayName: String {
        switch self {
        case .readOnly: return "只读"
        case .workspaceWrite: return "请求批准"
        case .fullAccess: return "完全访问"
        }
    }

    public var subtitle: String {
        switch self {
        case .readOnly: return "可读取工作区，不修改或运行脚本"
        case .workspaceWrite: return "项目内自动执行，额外目录和网络按需批准"
        case .fullAccess: return "可访问本机文件并运行任意命令，批准后保存为当前项目默认权限"
        }
    }

    public var systemImage: String {
        switch self {
        case .readOnly: return "eye"
        case .workspaceWrite: return "checkmark.shield"
        case .fullAccess: return "exclamationmark.shield"
        }
    }
}

public struct ProjectPermissionPreset: Codable, Equatable, Sendable {
    public let permissionMode: PermissionMode
    public let fullAccessApproved: Bool

    enum CodingKeys: String, CodingKey {
        case permissionMode = "permission_mode"
        case fullAccessApproved = "full_access_approved"
    }

    public init(permissionMode: PermissionMode = .workspaceWrite, fullAccessApproved: Bool = false) {
        self.permissionMode = permissionMode
        self.fullAccessApproved = fullAccessApproved
    }
}

public struct TargetDevice: Codable, Equatable, Sendable {
    public let device: String
    public let name: String
    public let permission: PermissionMode

    public init(device: String, name: String, permission: PermissionMode) {
        self.device = device
        self.name = name
        self.permission = permission
    }

    public var scopeSummary: String {
        "\(name) · \(permission.displayName)"
    }
}

public struct AccountSession: Codable, Equatable, Sendable {
    public let origin: String
    public let username: String
    public let token: String
    public let deviceKey: String
    public let expiresAtMs: Int64?

    public init(origin: String, username: String, token: String, deviceKey: String, expiresAtMs: Int64? = nil) {
        self.origin = origin
        self.username = username
        self.token = token
        self.deviceKey = deviceKey
        self.expiresAtMs = expiresAtMs
    }

    public var sessionId: String {
        String(NexusCrypto.sha256Hex(token).prefix(24))
    }
}

public struct RemoteProjectFolder: Codable, Equatable, Sendable {
    public let id: String?
    public let path: String

    public init(id: String? = nil, path: String) {
        self.id = id
        self.path = path
    }

    public var displayName: String {
        let trimmed = path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        if trimmed.isEmpty { return "/" }
        return trimmed.split(separator: "/").last.map(String.init) ?? path
    }
}

public struct RemoteProject: Codable, Equatable, Identifiable, Sendable {
    public let id: String
    public let name: String
    public let path: String?
    public let folders: [RemoteProjectFolder]?
    public let primaryFolderId: String?
    public let threadCount: Int?
    public var permissionPreset: ProjectPermissionPreset?

    enum CodingKeys: String, CodingKey {
        case id, name, path, folders
        case primaryFolderId = "primary_folder_id"
        case threadCount = "thread_count"
        case permissionPreset = "permission_preset"
    }

    public init(
        id: String,
        name: String,
        path: String? = nil,
        folders: [RemoteProjectFolder]? = nil,
        primaryFolderId: String? = nil,
        threadCount: Int? = nil,
        permissionPreset: ProjectPermissionPreset? = nil
    ) {
        self.id = id
        self.name = name
        self.path = path
        self.folders = folders
        self.primaryFolderId = primaryFolderId
        self.threadCount = threadCount
        self.permissionPreset = permissionPreset
    }

    public var primaryPath: String {
        path ?? folders?.first?.path ?? ""
    }

    public var allFolderPaths: [String] {
        if let folders, !folders.isEmpty {
            return folders.map(\.path)
        }
        let primary = primaryPath
        return primary.isEmpty ? [] : [primary]
    }

    public var additionalFolderCount: Int {
        max(0, allFolderPaths.count - 1)
    }

    public var effectivePermission: PermissionMode {
        permissionPreset?.permissionMode ?? .workspaceWrite
    }
}

public struct RemoteDirShortcut: Codable, Equatable, Identifiable, Sendable {
    public var id: String { path }
    public let label: String
    public let path: String
    public let kind: String?

    public init(label: String, path: String, kind: String? = nil) {
        self.label = label
        self.path = path
        self.kind = kind
    }

    public var systemImage: String {
        switch kind {
        case "default": return "sparkles.rectangle.stack"
        case "home": return "house"
        case "desktop": return "menubar.dock.rectangle"
        case "documents": return "doc.text"
        case "downloads": return "arrow.down.circle"
        default: return "folder"
        }
    }
}

public struct RemoteDirEntry: Codable, Equatable, Identifiable, Sendable {
    public var id: String { path }
    public let name: String
    public let path: String
    public let hasGit: Bool
    public let alreadyProject: Bool

    enum CodingKeys: String, CodingKey {
        case name, path
        case hasGit = "has_git"
        case alreadyProject = "already_project"
    }

    public init(name: String, path: String, hasGit: Bool = false, alreadyProject: Bool = false) {
        self.name = name
        self.path = path
        self.hasGit = hasGit
        self.alreadyProject = alreadyProject
    }
}

public struct RemoteDirListing: Codable, Equatable, Sendable {
    public let currentPath: String
    public let currentName: String
    public let parentPath: String?
    public let homePath: String?
    public let alreadyProject: Bool
    public let shortcuts: [RemoteDirShortcut]
    public let entries: [RemoteDirEntry]
    public let truncated: Bool

    enum CodingKeys: String, CodingKey {
        case shortcuts, entries, truncated
        case currentPath = "current_path"
        case currentName = "current_name"
        case parentPath = "parent_path"
        case homePath = "home_path"
        case alreadyProject = "already_project"
    }

    public init(
        currentPath: String,
        currentName: String,
        parentPath: String? = nil,
        homePath: String? = nil,
        alreadyProject: Bool = false,
        shortcuts: [RemoteDirShortcut] = [],
        entries: [RemoteDirEntry] = [],
        truncated: Bool = false
    ) {
        self.currentPath = currentPath
        self.currentName = currentName
        self.parentPath = parentPath
        self.homePath = homePath
        self.alreadyProject = alreadyProject
        self.shortcuts = shortcuts
        self.entries = entries
        self.truncated = truncated
    }
}

public struct RemoteModelOption: Codable, Equatable, Identifiable, Sendable {
    public let key: String
    public let model: String
    public let providerId: String
    public let providerName: String
    public let authMode: String?
    public let isDefault: Bool
    public let defaultReasoningEffort: String?
    public let supportedReasoningLevels: [String]?
    public let contextTokens: Int64?

    public var id: String { key }

    enum CodingKeys: String, CodingKey {
        case key, model
        case providerId = "provider_id"
        case providerName = "provider_name"
        case authMode = "auth_mode"
        case isDefault = "is_default"
        case defaultReasoningEffort = "default_reasoning_effort"
        case supportedReasoningLevels = "supported_reasoning_levels"
        case contextTokens = "context_tokens"
    }

    public init(
        key: String,
        model: String,
        providerId: String,
        providerName: String,
        authMode: String? = nil,
        isDefault: Bool = false,
        defaultReasoningEffort: String? = nil,
        supportedReasoningLevels: [String]? = nil,
        contextTokens: Int64? = nil
    ) {
        self.key = key
        self.model = model
        self.providerId = providerId
        self.providerName = providerName
        self.authMode = authMode
        self.isDefault = isDefault
        self.defaultReasoningEffort = defaultReasoningEffort
        self.supportedReasoningLevels = supportedReasoningLevels
        self.contextTokens = contextTokens
    }

    public var isOpenAiNative: Bool {
        authMode == "openai_native"
    }

    public var displayName: String {
        Self.formatDisplayName(model)
    }

    public var contextLabel: String? {
        guard let tokens = contextTokens, tokens > 0 else { return nil }
        if tokens >= 1_000_000 {
            let m = Double(tokens) / 1_000_000.0
            return String(format: "%.1fM", m).replacingOccurrences(of: ".0M", with: "M")
        }
        return "\(Int((Double(tokens) / 1000.0).rounded()))K"
    }

    public var effectiveSupportedLevels: [String] {
        if let explicit = supportedReasoningLevels, !explicit.isEmpty {
            return explicit
        }
        let lower = model.lowercased()
        if isOpenAiNative || lower.hasPrefix("gpt-6") {
            if lower.contains("6.3") {
                return ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"]
            }
            return ["low", "medium", "high", "xhigh", "max", "ultra"]
        }
        return ["low", "medium", "high", "xhigh"]
    }

    public static func formatDisplayName(_ rawModel: String) -> String {
        let plain: String
        if let idx = rawModel.range(of: "::")?.upperBound {
            plain = String(rawModel[idx...])
        } else {
            plain = rawModel
        }
        let trimmed = plain.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "配置模型" }
        let leaf = trimmed.split(separator: "/").last.map(String.init) ?? trimmed
        let lower = leaf.lowercased()
        if lower.hasPrefix("gpt-") {
            let rest = String(leaf.dropFirst(4))
            let parts = rest.split(separator: "-").map(String.init)
            if let ver = parts.first, !ver.isEmpty {
                if parts.count == 1 {
                    return "GPT-\(ver)"
                }
                let tail = parts.dropFirst().map { part -> String in
                    guard let first = part.first else { return part }
                    return first.uppercased() + part.dropFirst()
                }.joined(separator: " ")
                return "GPT-\(ver) \(tail)"
            }
        }
        return leaf
    }

    public static func effortLabel(_ effort: String) -> String {
        switch effort {
        case "none": return "关闭"
        case "minimal": return "极低"
        case "low": return "低"
        case "medium": return "中"
        case "high": return "高"
        case "xhigh": return "超高"
        case "max": return "极高"
        case "ultra": return "极致"
        case "persistent": return "持久"
        default: return effort
        }
    }

    public static func shortEffortLabel(_ effort: String) -> String {
        switch effort {
        case "none": return "关"
        case "persistent": return "∞"
        default: return effortLabel(effort)
        }
    }
}

public struct ModelCatalogResponse: Codable, Equatable, Sendable {
    public let configured: Bool
    public let defaultModel: String
    public let defaultProviderId: String?
    public let defaultReasoningEffort: String?
    public let models: [RemoteModelOption]

    enum CodingKeys: String, CodingKey {
        case configured, models
        case defaultModel = "default_model"
        case defaultProviderId = "default_provider_id"
        case defaultReasoningEffort = "default_reasoning_effort"
    }

    public init(
        configured: Bool,
        defaultModel: String,
        defaultProviderId: String? = nil,
        defaultReasoningEffort: String? = nil,
        models: [RemoteModelOption]
    ) {
        self.configured = configured
        self.defaultModel = defaultModel
        self.defaultProviderId = defaultProviderId
        self.defaultReasoningEffort = defaultReasoningEffort
        self.models = models
    }
}

public struct DesktopThreadSummary: Codable, Equatable, Identifiable, Sendable {
    public let id: String
    public var title: String
    public let workspaceId: String
    public let projectName: String
    public var updatedAt: String?
    public var pinned: Bool
    public var activeStatus: String?
    public var activeRunId: String?
    public var hasPendingInteraction: Bool

    enum CodingKeys: String, CodingKey {
        case id, title, pinned
        case workspaceId = "workspace_id"
        case projectName = "project_name"
        case updatedAt = "updated_at"
        case activeStatus = "active_status"
        case activeRunId = "active_run_id"
        case hasPendingInteraction = "has_pending_interaction"
    }

    public init(
        id: String,
        title: String,
        workspaceId: String,
        projectName: String,
        updatedAt: String? = nil,
        pinned: Bool = false,
        activeStatus: String? = nil,
        activeRunId: String? = nil,
        hasPendingInteraction: Bool = false
    ) {
        self.id = id
        self.title = title
        self.workspaceId = workspaceId
        self.projectName = projectName
        self.updatedAt = updatedAt
        self.pinned = pinned
        self.activeStatus = activeStatus
        self.activeRunId = activeRunId
        self.hasPendingInteraction = hasPendingInteraction
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        title = try c.decodeIfPresent(String.self, forKey: .title) ?? "新聊天"
        workspaceId = try c.decodeIfPresent(String.self, forKey: .workspaceId) ?? "default"
        projectName = try c.decodeIfPresent(String.self, forKey: .projectName) ?? workspaceId
        updatedAt = try c.decodeIfPresent(String.self, forKey: .updatedAt)
        pinned = try c.decodeIfPresent(Bool.self, forKey: .pinned) ?? false
        activeStatus = try c.decodeIfPresent(String.self, forKey: .activeStatus)
        activeRunId = try c.decodeIfPresent(String.self, forKey: .activeRunId)
        hasPendingInteraction = try c.decodeIfPresent(Bool.self, forKey: .hasPendingInteraction) ?? false
    }

    public var isActive: Bool {
        activeStatus == "running" || activeStatus == "waiting"
    }
}

public struct RemoteAttachment: Codable, Equatable, Identifiable, Sendable {
    public let id: String
    public let name: String
    public let kind: String
    public let mimeType: String?
    public let size: Int

    enum CodingKeys: String, CodingKey {
        case id, name, kind, size
        case mimeType = "mime_type"
    }

    public init(id: String, name: String, kind: String, mimeType: String? = nil, size: Int) {
        self.id = id
        self.name = name
        self.kind = kind
        self.mimeType = mimeType
        self.size = size
    }

    public var isImage: Bool {
        kind == "image"
    }

    public var formattedSize: String {
        if size < 1024 { return "\(size) B" }
        if size < 1_048_576 { return String(format: "%.0f KB", Double(size) / 1024.0) }
        return String(format: "%.1f MB", Double(size) / 1_048_576.0)
    }

    public var systemImage: String {
        switch kind {
        case "image": return "photo"
        case "document": return "doc.richtext"
        default: return "doc.text"
        }
    }
}

public struct DesktopRunItem: Codable, Equatable, Identifiable, Sendable {
    public let id: String
    public var status: String
    public let prompt: String
    public var attachments: [RemoteAttachment]?
    public var permissionMode: String?
    public var model: String?
    public var reasoningEffort: String?
    public var createdAt: String?
    public var updatedAt: String?
    public var round: Int?
    public var elapsedSeconds: Int?
    public var streamingText: String?
    public var steps: [RemoteStep]?
    public var pendingInteraction: PendingInteraction?
    public var answer: String?
    public var nextOffset: Int?
    public var detail: String?

    enum CodingKeys: String, CodingKey {
        case id, status, prompt, attachments, model, round, steps, answer, detail
        case permissionMode = "permission_mode"
        case reasoningEffort = "reasoning_effort"
        case createdAt = "created_at"
        case updatedAt = "updated_at"
        case elapsedSeconds = "elapsed_seconds"
        case streamingText = "streaming_text"
        case pendingInteraction = "pending_interaction"
        case nextOffset = "next_offset"
    }

    public init(
        id: String,
        status: String,
        prompt: String,
        attachments: [RemoteAttachment]? = nil,
        permissionMode: String? = nil,
        model: String? = nil,
        reasoningEffort: String? = nil,
        createdAt: String? = nil,
        updatedAt: String? = nil,
        round: Int? = nil,
        elapsedSeconds: Int? = nil,
        streamingText: String? = nil,
        steps: [RemoteStep]? = nil,
        pendingInteraction: PendingInteraction? = nil,
        answer: String? = nil,
        nextOffset: Int? = nil,
        detail: String? = nil
    ) {
        self.id = id
        self.status = status
        self.prompt = prompt
        self.attachments = attachments
        self.permissionMode = permissionMode
        self.model = model
        self.reasoningEffort = reasoningEffort
        self.createdAt = createdAt
        self.updatedAt = updatedAt
        self.round = round
        self.elapsedSeconds = elapsedSeconds
        self.streamingText = streamingText
        self.steps = steps
        self.pendingInteraction = pendingInteraction
        self.answer = answer
        self.nextOffset = nextOffset
        self.detail = detail
    }

    public var isActive: Bool {
        status == "running" || status == "waiting" || status == "submitting"
    }
}

public struct DesktopThreadDetail: Codable, Equatable, Sendable {
    public var thread: DesktopThreadSummary
    public var runs: [DesktopRunItem]

    public init(thread: DesktopThreadSummary, runs: [DesktopRunItem]) {
        self.thread = thread
        self.runs = runs
    }
}

public struct SendMessageResponse: Codable, Equatable, Sendable {
    public let threadId: String?
    public let runId: String?
    public let status: String
    public let title: String?
    public let workspaceId: String?
    public let model: String?
    public let reasoningEffort: String?
    public let attachments: [RemoteAttachment]?
    public let detail: String?

    enum CodingKeys: String, CodingKey {
        case status, title, model, attachments, detail
        case threadId = "thread_id"
        case runId = "run_id"
        case workspaceId = "workspace_id"
        case reasoningEffort = "reasoning_effort"
    }
}

public struct PollRunResponse: Codable, Equatable, Sendable {
    public let runId: String
    public let threadId: String?
    public let status: String
    public let updatedAt: String?
    public let round: Int?
    public let elapsedSeconds: Int?
    public let steps: [RemoteStep]?
    public let streamingText: String?
    public let pendingInteraction: PendingInteraction?
    public let answer: String?
    public let nextOffset: Int?
    public let detail: String?

    enum CodingKeys: String, CodingKey {
        case status, round, steps, answer, detail
        case runId = "run_id"
        case threadId = "thread_id"
        case updatedAt = "updated_at"
        case elapsedSeconds = "elapsed_seconds"
        case streamingText = "streaming_text"
        case pendingInteraction = "pending_interaction"
        case nextOffset = "next_offset"
    }
}

public struct DiscoveredDevice: Codable, Equatable, Sendable {
    public let pairId: String
    public let secret: String
    public let target: TargetDevice
    public var capabilities: [String]
    public var allProjects: Bool
    public var defaultRoot: String?

    public init(
        pairId: String,
        secret: String,
        target: TargetDevice,
        capabilities: [String] = [],
        allProjects: Bool = false,
        defaultRoot: String? = nil
    ) {
        self.pairId = pairId
        self.secret = secret
        self.target = target
        self.capabilities = capabilities
        self.allProjects = allProjects
        self.defaultRoot = defaultRoot
    }

    public func supports(_ capability: String) -> Bool {
        capabilities.contains(capability)
    }
}

public struct RemoteStep: Codable, Equatable, Identifiable, Sendable {
    public let seq: Int64
    public let kind: String
    public let title: String
    public let detail: String?
    public let ok: Bool?

    public var id: Int64 { seq }

    public init(seq: Int64, kind: String, title: String, detail: String? = nil, ok: Bool? = nil) {
        self.seq = seq
        self.kind = kind
        self.title = title
        self.detail = detail
        self.ok = ok
    }
}

public struct QuestionOption: Codable, Equatable, Identifiable, Sendable {
    public let label: String
    public let description: String?

    public var id: String { label }

    public init(label: String, description: String? = nil) {
        self.label = label
        self.description = description
    }
}

public struct RemoteQuestion: Codable, Equatable, Identifiable, Sendable {
    public let id: String
    public let header: String?
    public let question: String
    public let options: [QuestionOption]?

    public init(id: String, header: String? = nil, question: String, options: [QuestionOption]? = nil) {
        self.id = id
        self.header = header
        self.question = question
        self.options = options
    }
}

public struct PermissionPathView: Codable, Equatable, Sendable {
    public let path: String
    public let write: Bool?

    public init(path: String, write: Bool? = nil) {
        self.path = path
        self.write = write
    }
}

public struct PendingInteraction: Codable, Equatable, Identifiable, Sendable {
    public let id: String
    public let kind: String
    public let tool: String?
    public let risk: String?
    public let summary: String?
    public let diff: String?
    public let permissionRequest: Bool?
    public let permissionPaths: [PermissionPathView]?
    public let network: Bool?
    public let questions: [RemoteQuestion]?
    public let expiresAt: String?

    enum CodingKeys: String, CodingKey {
        case id, kind, tool, risk, summary, diff, network, questions
        case permissionRequest = "permission_request"
        case permissionPaths = "permission_paths"
        case expiresAt = "expires_at"
    }
}

public struct RemoteTaskStatus: Codable, Equatable, Sendable {
    public let status: String
    public let updatedAt: String?
    public let round: Int?
    public let elapsedSeconds: Int?
    public let checksPassed: Int?
    public let answer: String?
    public let nextOffset: Int?
    public let detail: String?
    public let steps: [RemoteStep]?
    public let pendingInteraction: PendingInteraction?

    enum CodingKeys: String, CodingKey {
        case status, round, answer, detail, steps
        case updatedAt = "updated_at"
        case elapsedSeconds = "elapsed_seconds"
        case checksPassed = "checks_passed"
        case nextOffset = "next_offset"
        case pendingInteraction = "pending_interaction"
    }
}

public struct ActiveRemoteTask: Codable, Equatable, Sendable {
    public let taskId: String
    public let status: String
    public let promptPreview: String
    public let projectId: String?
    public let projectName: String?
    public let updatedAt: String?
    public let round: Int?
    public let elapsedSeconds: Int?
    public let pendingInteraction: PendingInteraction?

    enum CodingKeys: String, CodingKey {
        case status, round
        case taskId = "task_id"
        case promptPreview = "prompt_preview"
        case projectId = "project_id"
        case projectName = "project_name"
        case updatedAt = "updated_at"
        case elapsedSeconds = "elapsed_seconds"
        case pendingInteraction = "pending_interaction"
    }
}

public enum TaskRunState: String, Codable, Equatable, Sendable {
    case submitting
    case running
    case waiting
    case completed
    case cancelled
    case failed
    case interrupted

    public var isActive: Bool {
        switch self {
        case .submitting, .running, .waiting: return true
        default: return false
        }
    }

    public var label: String {
        switch self {
        case .submitting: return "正在派发…"
        case .running: return "电脑端执行中"
        case .waiting: return "等待确认"
        case .completed: return "已完成"
        case .cancelled: return "已停止"
        case .failed: return "执行失败"
        case .interrupted: return "连接中断"
        }
    }
}

public struct RemoteTurn: Codable, Equatable, Identifiable, Sendable {
    public let id: String
    public let taskId: String
    public let prompt: String
    public let target: TargetDevice
    public let pairId: String
    public let createdAt: Date
    public var updatedAt: Date
    public var state: TaskRunState
    public var round: Int
    public var elapsedSeconds: Int
    public var steps: [RemoteStep]
    public var pendingInteraction: PendingInteraction?
    public var answer: String?
    public var statusNote: String?

    public init(
        id: String = UUID().uuidString,
        taskId: String,
        prompt: String,
        target: TargetDevice,
        pairId: String,
        createdAt: Date = Date(),
        updatedAt: Date = Date(),
        state: TaskRunState = .submitting,
        round: Int = 0,
        elapsedSeconds: Int = 0,
        steps: [RemoteStep] = [],
        pendingInteraction: PendingInteraction? = nil,
        answer: String? = nil,
        statusNote: String? = nil
    ) {
        self.id = id
        self.taskId = taskId
        self.prompt = prompt
        self.target = target
        self.pairId = pairId
        self.createdAt = createdAt
        self.updatedAt = updatedAt
        self.state = state
        self.round = round
        self.elapsedSeconds = elapsedSeconds
        self.steps = steps
        self.pendingInteraction = pendingInteraction
        self.answer = answer
        self.statusNote = statusNote
    }
}

public struct MobileThread: Codable, Equatable, Identifiable, Sendable {
    public let id: String
    public var title: String
    public let createdAt: Date
    public var updatedAt: Date
    public var pinned: Bool
    public var projectId: String?
    public var projectName: String?
    public var turns: [RemoteTurn]

    public init(
        id: String = UUID().uuidString,
        title: String = "新任务",
        createdAt: Date = Date(),
        updatedAt: Date = Date(),
        pinned: Bool = false,
        projectId: String? = nil,
        projectName: String? = nil,
        turns: [RemoteTurn] = []
    ) {
        self.id = id
        self.title = title
        self.createdAt = createdAt
        self.updatedAt = updatedAt
        self.pinned = pinned
        self.projectId = projectId
        self.projectName = projectName
        self.turns = turns
    }

    enum CodingKeys: String, CodingKey {
        case id, title, createdAt, updatedAt, pinned, projectId, projectName, turns
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        title = try c.decode(String.self, forKey: .title)
        createdAt = try c.decode(Date.self, forKey: .createdAt)
        updatedAt = try c.decode(Date.self, forKey: .updatedAt)
        pinned = try c.decodeIfPresent(Bool.self, forKey: .pinned) ?? false
        projectId = try c.decodeIfPresent(String.self, forKey: .projectId)
        projectName = try c.decodeIfPresent(String.self, forKey: .projectName)
        turns = try c.decode([RemoteTurn].self, forKey: .turns)
    }

    public var hasActiveTurn: Bool {
        turns.contains { $0.state.isActive }
    }

    public var hasPendingInteraction: Bool {
        turns.contains { $0.state == .waiting && $0.pendingInteraction != nil }
    }
}
