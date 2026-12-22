import Foundation

private struct AnnouncementPayload: Decodable {
    let secret: String
    let target: TargetDevice
}

private struct PingResponse: Decodable {
    let target: TargetDevice
    let capabilities: [String]?
    let allProjects: Bool?
    let defaultRoot: String?

    enum CodingKeys: String, CodingKey {
        case target, capabilities
        case allProjects = "all_projects"
        case defaultRoot = "default_root"
    }
}

public struct ProjectListResponse: Decodable, Equatable, Sendable {
    public let projects: [RemoteProject]
    public let allProjects: Bool?
    public let defaultRoot: String?

    enum CodingKeys: String, CodingKey {
        case projects
        case allProjects = "all_projects"
        case defaultRoot = "default_root"
    }
}

private struct CreateProjectResponse: Decodable {
    let project: RemoteProject
}

private struct ThreadListResponse: Decodable {
    let threads: [DesktopThreadSummary]
}

private struct OkResponse: Decodable {
    let ok: Bool?
}

private struct UploadChunkResponse: Decodable {
    let ok: Bool?
    let received: Int?
}

private struct CommitAttachmentResponse: Decodable {
    let attachment: RemoteAttachment
}

private struct AttachmentPreviewResponse: Decodable {
    let ok: Bool?
    let data: String
}

public struct SetPermissionResponse: Decodable, Equatable, Sendable {
    public let projectId: String
    public let permissionPreset: ProjectPermissionPreset

    enum CodingKeys: String, CodingKey {
        case projectId = "project_id"
        case permissionPreset = "permission_preset"
    }
}

private struct ActiveResponse: Decodable {
    let active: ActiveRemoteTask?
}

public struct CancelResponse: Decodable, Equatable, Sendable {
    public let cancelled: Bool
    public let status: String?
    public let updatedAt: String?

    enum CodingKeys: String, CodingKey {
        case cancelled, status
        case updatedAt = "updated_at"
    }
}

public struct ResolveResponse: Decodable, Equatable, Sendable {
    public let resolved: Bool
    public let interactionId: String?

    enum CodingKeys: String, CodingKey {
        case resolved
        case interactionId = "interaction_id"
    }
}

public final class NexusRemoteClient: Sendable {
    public init() {}

    public func register(origin: String, username: String, password: String) async throws -> AccountSession {
        try await RelayWire.authenticate(origin: origin, action: "register", username: username, password: password)
    }

    public func login(origin: String, username: String, password: String) async throws -> AccountSession {
        try await RelayWire.authenticate(origin: origin, action: "login", username: username, password: password)
    }

    public func logout(session: AccountSession) async -> Bool {
        guard let wire = try? RelayWire(origin: session.origin, token: session.token, secret: session.deviceKey, timeoutSeconds: 4) else {
            return false
        }
        do {
            _ = try await wire.post(path: "logout", body: [:])
            return true
        } catch {
            return false
        }
    }

    public func discoverDevice(session: AccountSession) async throws -> DiscoveredDevice? {
        let wire = try RelayWire(origin: session.origin, token: session.token, secret: session.deviceKey, timeoutSeconds: 12)
        guard let reply = try await wire.post(path: "device", body: [:]) as? [String: Any],
              let announcement = reply["announcement"] as? String
        else {
            return nil
        }
        let clear = try wire.open(announcement, purpose: "nexus-device-v1")
        let decoded = try JSONDecoder().decode(AnnouncementPayload.self, from: clear)
        let deviceWire = try RelayWire(origin: session.origin, token: session.token, secret: decoded.secret)
        return DiscoveredDevice(
            pairId: deviceWire.pairId,
            secret: decoded.secret,
            target: decoded.target
        )
    }

    public func ping(session: AccountSession, device: DiscoveredDevice) async throws -> DiscoveredDevice {
        let wire = try RelayWire(origin: session.origin, token: session.token, secret: device.secret, timeoutSeconds: 10)
        let pong = try await wire.ask(PingResponse.self, action: ["action": "ping"])
        guard pong.target == device.target else {
            throw NexusRelayError.targetMismatch
        }
        var updated = device
        updated.capabilities = pong.capabilities ?? []
        updated.allProjects = pong.allProjects ?? false
        updated.defaultRoot = pong.defaultRoot
        return updated
    }

    public func listProjects(session: AccountSession, device: DiscoveredDevice) async throws -> ProjectListResponse {
        let wire = try RelayWire(origin: session.origin, token: session.token, secret: device.secret, timeoutSeconds: 12)
        return try await wire.ask(ProjectListResponse.self, action: ["action": "list_projects"])
    }

    public func listModels(session: AccountSession, device: DiscoveredDevice) async throws -> ModelCatalogResponse {
        let wire = try RelayWire(origin: session.origin, token: session.token, secret: device.secret, timeoutSeconds: 12)
        return try await wire.ask(ModelCatalogResponse.self, action: ["action": "list_models"])
    }

    public func listDirs(
        session: AccountSession,
        device: DiscoveredDevice,
        path: String? = nil,
        showHidden: Bool = false
    ) async throws -> RemoteDirListing {
        let wire = try RelayWire(origin: session.origin, token: session.token, secret: device.secret, timeoutSeconds: 12)
        var action: [String: Any] = [
            "action": "list_dirs",
            "show_hidden": showHidden
        ]
        if let path, !path.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            action["path"] = path.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return try await wire.ask(RemoteDirListing.self, action: action)
    }

    public func createProject(
        session: AccountSession,
        device: DiscoveredDevice,
        name: String,
        path: String? = nil,
        createDir: Bool = true,
        folders: [String]? = nil,
        primaryPath: String? = nil,
        reviewed: Bool = false,
        permissionMode: PermissionMode? = nil,
        fullAccessApproved: Bool = false
    ) async throws -> RemoteProject {
        let wire = try RelayWire(origin: session.origin, token: session.token, secret: device.secret, timeoutSeconds: 15)
        var action: [String: Any] = [
            "action": "create_project",
            "create_dir": createDir
        ]
        let trimmedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedName.isEmpty {
            action["name"] = trimmedName
        }
        if let path, !path.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            action["path"] = path.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        if let folders {
            let cleaned = folders
                .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                .filter { !$0.isEmpty }
            if !cleaned.isEmpty {
                action["folders"] = cleaned
                if cleaned.count > 1 || reviewed {
                    action["reviewed"] = reviewed
                }
            }
        }
        if let primaryPath, !primaryPath.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            action["primary_path"] = primaryPath.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        if let permissionMode {
            action["permission_mode"] = permissionMode.rawValue
            if permissionMode == .fullAccess {
                action["full_access_approved"] = fullAccessApproved
            }
        }
        let resp = try await wire.ask(CreateProjectResponse.self, action: action)
        return resp.project
    }

    public func updateProjectFolders(
        session: AccountSession,
        device: DiscoveredDevice,
        projectId: String,
        folders: [String],
        primaryPath: String? = nil,
        reviewed: Bool
    ) async throws -> RemoteProject {
        let wire = try RelayWire(origin: session.origin, token: session.token, secret: device.secret, timeoutSeconds: 15)
        let cleaned = folders
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        var action: [String: Any] = [
            "action": "update_project_folders",
            "project_id": projectId,
            "folders": cleaned,
            "reviewed": reviewed
        ]
        if let primaryPath, !primaryPath.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            action["primary_path"] = primaryPath.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        let resp = try await wire.ask(CreateProjectResponse.self, action: action)
        return resp.project
    }

    public func fetchActiveTask(session: AccountSession, device: DiscoveredDevice) async throws -> ActiveRemoteTask? {
        let wire = try RelayWire(origin: session.origin, token: session.token, secret: device.secret, timeoutSeconds: 10)
        let raw = try await wire.askRaw(action: ["action": "active"])
        let decoded = try JSONDecoder().decode(ActiveResponse.self, from: raw)
        return decoded.active
    }

    /// Submit a text prompt once. Callers must NOT retry `submit` after an ambiguous transport failure;
    /// switch to `pollStatus` with the same `taskId` instead.
    public func submitTask(
        session: AccountSession,
        device: DiscoveredDevice,
        taskId: String,
        prompt: String,
        projectId: String? = nil
    ) async throws -> RemoteTaskStatus {
        let wire = try RelayWire(origin: session.origin, token: session.token, secret: device.secret, timeoutSeconds: 20)
        var action: [String: Any] = [
            "action": "submit",
            "task_id": taskId,
            "prompt": prompt
        ]
        if let projectId, !projectId.isEmpty {
            action["project_id"] = projectId
        }
        return try await wire.ask(RemoteTaskStatus.self, action: action)
    }

    public func pollStatus(
        session: AccountSession,
        device: DiscoveredDevice,
        taskId: String,
        offset: Int = 0
    ) async throws -> RemoteTaskStatus {
        let wire = try RelayWire(origin: session.origin, token: session.token, secret: device.secret, timeoutSeconds: 18)
        return try await wire.ask(
            RemoteTaskStatus.self,
            action: [
                "action": "status",
                "task_id": taskId,
                "offset": offset
            ]
        )
    }

    /// Collect all 1000-character pages of a completed answer safely.
    public func collectFullAnswer(
        session: AccountSession,
        device: DiscoveredDevice,
        taskId: String,
        initialStatus: RemoteTaskStatus
    ) async throws -> String {
        guard var answer = initialStatus.answer else {
            throw NexusRelayError.invalidResponse
        }
        var nextOffset = initialStatus.nextOffset
        var expectedOffset = 0
        while let next = nextOffset {
            guard next == expectedOffset + 1000, answer.utf8.count <= 16_000_000 else {
                throw NexusRelayError.invalidResponse
            }
            expectedOffset = next
            let pageStatus = try await pollStatus(session: session, device: device, taskId: taskId, offset: next)
            guard pageStatus.status == "completed", let page = pageStatus.answer, page.count <= 1000 else {
                throw NexusRelayError.invalidResponse
            }
            answer += page
            nextOffset = pageStatus.nextOffset
        }
        return answer
    }

    public func cancelTask(
        session: AccountSession,
        device: DiscoveredDevice,
        taskId: String
    ) async throws -> CancelResponse {
        let wire = try RelayWire(origin: session.origin, token: session.token, secret: device.secret, timeoutSeconds: 15)
        return try await wire.ask(
            CancelResponse.self,
            action: [
                "action": "cancel",
                "task_id": taskId
            ]
        )
    }

    public func resolveApproval(
        session: AccountSession,
        device: DiscoveredDevice,
        taskId: String,
        interactionId: String,
        approved: Bool,
        scope: String? = nil
    ) async throws -> ResolveResponse {
        let wire = try RelayWire(origin: session.origin, token: session.token, secret: device.secret, timeoutSeconds: 15)
        var action: [String: Any] = [
            "action": "resolve_approval",
            "task_id": taskId,
            "interaction_id": interactionId,
            "approved": approved
        ]
        if let scope {
            action["scope"] = scope
        }
        return try await wire.ask(ResolveResponse.self, action: action)
    }

    public func resolveQuestion(
        session: AccountSession,
        device: DiscoveredDevice,
        taskId: String,
        interactionId: String,
        answers: [String: String]
    ) async throws -> ResolveResponse {
        let wire = try RelayWire(origin: session.origin, token: session.token, secret: device.secret, timeoutSeconds: 15)
        return try await wire.ask(
            ResolveResponse.self,
            action: [
                "action": "resolve_question",
                "task_id": taskId,
                "interaction_id": interactionId,
                "answers": answers
            ]
        )
    }

    // MARK: - Direct Desktop-Mirror Remote Control APIs

    public func listThreads(
        session: AccountSession,
        device: DiscoveredDevice,
        projectId: String? = nil,
        limit: Int = 50
    ) async throws -> [DesktopThreadSummary] {
        let wire = try RelayWire(origin: session.origin, token: session.token, secret: device.secret, timeoutSeconds: 12)
        var action: [String: Any] = ["action": "list_threads", "limit": limit]
        if let projectId, !projectId.isEmpty {
            action["project_id"] = projectId
        }
        let resp = try await wire.ask(ThreadListResponse.self, action: action)
        return resp.threads
    }

    public func getThread(
        session: AccountSession,
        device: DiscoveredDevice,
        threadId: String,
        limit: Int = 20
    ) async throws -> DesktopThreadDetail {
        let wire = try RelayWire(origin: session.origin, token: session.token, secret: device.secret, timeoutSeconds: 15)
        return try await wire.ask(
            DesktopThreadDetail.self,
            action: [
                "action": "get_thread",
                "thread_id": threadId,
                "limit": limit
            ]
        )
    }

    public func uploadAttachment(
        session: AccountSession,
        device: DiscoveredDevice,
        projectId: String?,
        threadId: String?,
        name: String,
        data: Data,
        onProgress: (@Sendable (Double) -> Void)? = nil
    ) async throws -> RemoteAttachment {
        let maxTotalBytes = 5_000_000
        let chunkSize = 56 * 1024
        guard !data.isEmpty else {
            throw NexusRelayError.unsupportedAction("附件内容为空")
        }
        guard data.count <= maxTotalBytes else {
            throw NexusRelayError.unsupportedAction("附件超过 5 MB 上限")
        }
        let cleanedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanedName.isEmpty else {
            throw NexusRelayError.unsupportedAction("附件文件名无效")
        }

        let sha256 = NexusCrypto.sha256Hex(data)
        let totalChunks = (data.count + chunkSize - 1) / chunkSize
        let uploadId = "up-\(UUID().uuidString.lowercased())"
        let wire = try RelayWire(origin: session.origin, token: session.token, secret: device.secret, timeoutSeconds: 20)

        if totalChunks == 1 {
            var action: [String: Any] = [
                "action": "upload_attachment_chunk",
                "upload_id": uploadId,
                "name": cleanedName,
                "chunk_index": 0,
                "total_chunks": 1,
                "data": data.base64EncodedString(),
                "commit": true,
                "sha256": sha256
            ]
            if let projectId, !projectId.isEmpty {
                action["project_id"] = projectId
            }
            if let threadId, !threadId.isEmpty {
                action["thread_id"] = threadId
            }
            let resp = try await wire.ask(CommitAttachmentResponse.self, action: action)
            onProgress?(1.0)
            return resp.attachment
        }

        for index in 0..<totalChunks {
            try Task.checkCancellation()
            let start = index * chunkSize
            let end = min(start + chunkSize, data.count)
            let chunk = data.subdata(in: start..<end)
            var action: [String: Any] = [
                "action": "upload_attachment_chunk",
                "upload_id": uploadId,
                "name": cleanedName,
                "chunk_index": index,
                "total_chunks": totalChunks,
                "data": chunk.base64EncodedString()
            ]
            if let projectId, !projectId.isEmpty {
                action["project_id"] = projectId
            }
            if let threadId, !threadId.isEmpty {
                action["thread_id"] = threadId
            }
            do {
                _ = try await wire.ask(UploadChunkResponse.self, action: action)
            } catch NexusRelayError.receiverTimeout, NexusRelayError.networkFailure {
                // Chunk upload is idempotent by chunk_index — retry once on transient relay timeout.
                _ = try await wire.ask(UploadChunkResponse.self, action: action)
            }
            onProgress?(Double(index + 1) / Double(totalChunks + 1))
        }

        try Task.checkCancellation()
        let commitResp = try await wire.ask(
            CommitAttachmentResponse.self,
            action: [
                "action": "commit_attachment",
                "upload_id": uploadId,
                "sha256": sha256
            ]
        )
        onProgress?(1.0)
        return commitResp.attachment
    }

    public func fetchAttachmentPreview(
        session: AccountSession,
        device: DiscoveredDevice,
        attachmentId: String,
        projectId: String?,
        threadId: String?,
        maxDim: Int = 640
    ) async throws -> Data {
        let wire = try RelayWire(origin: session.origin, token: session.token, secret: device.secret, timeoutSeconds: 18)
        var action: [String: Any] = [
            "action": "get_attachment_preview",
            "attachment_id": attachmentId,
            "max_dim": maxDim
        ]
        if let projectId, !projectId.isEmpty {
            action["project_id"] = projectId
        }
        if let threadId, !threadId.isEmpty {
            action["thread_id"] = threadId
        }
        let resp = try await wire.ask(AttachmentPreviewResponse.self, action: action)
        guard let decoded = Data(base64Encoded: resp.data), !decoded.isEmpty else {
            throw NexusRelayError.invalidResponse
        }
        return decoded
    }

    public func sendMessage(
        session: AccountSession,
        device: DiscoveredDevice,
        projectId: String?,
        threadId: String?,
        prompt: String,
        attachments: [RemoteAttachment] = [],
        permissionMode: PermissionMode = .workspaceWrite,
        fullAccessApproved: Bool = false,
        model: String? = nil,
        reasoningEffort: String? = nil,
        clientRequestId: String = UUID().uuidString
    ) async throws -> SendMessageResponse {
        let wire = try RelayWire(origin: session.origin, token: session.token, secret: device.secret, timeoutSeconds: 20)
        var action: [String: Any] = [
            "action": "send_message",
            "prompt": prompt,
            "permission_mode": permissionMode.rawValue,
            "full_access_approved": permissionMode == .fullAccess && fullAccessApproved,
            "client_request_id": clientRequestId
        ]
        if !attachments.isEmpty {
            action["attachments"] = attachments.map { ["id": $0.id] }
        }
        if let projectId, !projectId.isEmpty {
            action["project_id"] = projectId
        }
        if let threadId, !threadId.isEmpty {
            action["thread_id"] = threadId
        }
        if let model = model?.trimmingCharacters(in: .whitespacesAndNewlines), !model.isEmpty {
            action["model"] = model
        }
        if let effort = reasoningEffort?.trimmingCharacters(in: .whitespacesAndNewlines), !effort.isEmpty {
            action["reasoning_effort"] = effort
        }
        return try await wire.ask(SendMessageResponse.self, action: action)
    }

    public func setProjectPermission(
        session: AccountSession,
        device: DiscoveredDevice,
        projectId: String,
        permissionMode: PermissionMode,
        fullAccessApproved: Bool = false
    ) async throws -> ProjectPermissionPreset {
        let wire = try RelayWire(origin: session.origin, token: session.token, secret: device.secret, timeoutSeconds: 12)
        let resp = try await wire.ask(
            SetPermissionResponse.self,
            action: [
                "action": "set_project_permission",
                "project_id": projectId,
                "permission_mode": permissionMode.rawValue,
                "full_access_approved": permissionMode == .fullAccess && fullAccessApproved
            ]
        )
        return resp.permissionPreset
    }

    public func pollRun(
        session: AccountSession,
        device: DiscoveredDevice,
        runId: String,
        offset: Int = 0
    ) async throws -> PollRunResponse {
        let wire = try RelayWire(origin: session.origin, token: session.token, secret: device.secret, timeoutSeconds: 18)
        return try await wire.ask(
            PollRunResponse.self,
            action: [
                "action": "poll_run",
                "run_id": runId,
                "offset": offset
            ]
        )
    }

    public func collectFullRunAnswer(
        session: AccountSession,
        device: DiscoveredDevice,
        runId: String,
        initialText: String,
        initialNextOffset: Int?
    ) async throws -> String {
        var answer = initialText
        var nextOffset = initialNextOffset
        while let next = nextOffset {
            guard answer.utf8.count <= 16_000_000 else {
                throw NexusRelayError.invalidResponse
            }
            let page = try await pollRun(session: session, device: device, runId: runId, offset: next)
            guard let chunk = page.answer else {
                throw NexusRelayError.invalidResponse
            }
            answer += chunk
            nextOffset = page.nextOffset
        }
        return answer
    }

    public func cancelRun(
        session: AccountSession,
        device: DiscoveredDevice,
        runId: String
    ) async throws -> CancelResponse {
        let wire = try RelayWire(origin: session.origin, token: session.token, secret: device.secret, timeoutSeconds: 15)
        return try await wire.ask(
            CancelResponse.self,
            action: [
                "action": "cancel_run",
                "run_id": runId
            ]
        )
    }

    public func resolveApprovalByRun(
        session: AccountSession,
        device: DiscoveredDevice,
        runId: String,
        interactionId: String,
        approved: Bool,
        scope: String? = nil
    ) async throws -> ResolveResponse {
        let wire = try RelayWire(origin: session.origin, token: session.token, secret: device.secret, timeoutSeconds: 15)
        var action: [String: Any] = [
            "action": "resolve_approval",
            "run_id": runId,
            "interaction_id": interactionId,
            "approved": approved
        ]
        if let scope {
            action["scope"] = scope
        }
        return try await wire.ask(ResolveResponse.self, action: action)
    }

    public func resolveQuestionByRun(
        session: AccountSession,
        device: DiscoveredDevice,
        runId: String,
        interactionId: String,
        answers: [String: String]
    ) async throws -> ResolveResponse {
        let wire = try RelayWire(origin: session.origin, token: session.token, secret: device.secret, timeoutSeconds: 15)
        return try await wire.ask(
            ResolveResponse.self,
            action: [
                "action": "resolve_question",
                "run_id": runId,
                "interaction_id": interactionId,
                "answers": answers
            ]
        )
    }

    public func renameThread(
        session: AccountSession,
        device: DiscoveredDevice,
        threadId: String,
        title: String
    ) async throws {
        let wire = try RelayWire(origin: session.origin, token: session.token, secret: device.secret, timeoutSeconds: 12)
        _ = try await wire.ask(
            OkResponse.self,
            action: [
                "action": "rename_thread",
                "thread_id": threadId,
                "title": title
            ]
        )
    }

    public func archiveThread(
        session: AccountSession,
        device: DiscoveredDevice,
        threadId: String
    ) async throws {
        let wire = try RelayWire(origin: session.origin, token: session.token, secret: device.secret, timeoutSeconds: 12)
        _ = try await wire.ask(
            OkResponse.self,
            action: [
                "action": "archive_thread",
                "thread_id": threadId
            ]
        )
    }
}
