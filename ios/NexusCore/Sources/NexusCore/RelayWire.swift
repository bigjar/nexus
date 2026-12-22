import Foundation

public enum NexusRelayError: LocalizedError, Equatable {
    case invalidOrigin
    case invalidUsername
    case invalidPassword
    case invalidToken
    case unauthorized
    case forbidden
    case conflict
    case rateLimited
    case receiverOffline
    case receiverTimeout
    case responseTooLarge
    case invalidResponse
    case networkFailure(String)
    case serverError(Int)
    case targetMismatch
    case unsupportedAction(String)

    public var errorDescription: String? {
        switch self {
        case .invalidOrigin:
            return "中转必须使用 HTTPS 根地址，只有本机 127.0.0.1 可用 HTTP"
        case .invalidUsername:
            return "账号需为 3 至 48 位英文字母、数字、下划线或短横线"
        case .invalidPassword:
            return "密码至少 12 个字符，最多 512 字节"
        case .invalidToken:
            return "中转访问令牌格式无效"
        case .unauthorized:
            return "账号或密码错误，或登录已过期，请重新登录"
        case .forbidden:
            return "服务未开放注册或本设备无权限"
        case .conflict:
            return "账号已注册，或已有另一台电脑接单"
        case .rateLimited:
            return "请求过于频繁，请稍后重试"
        case .receiverOffline:
            return "当前没有在线的接单电脑"
        case .receiverTimeout:
            return "对方未响应，请核对接单端在线状态和系统时间"
        case .responseTooLarge:
            return "中转响应过大"
        case .invalidResponse:
            return "中转响应格式无效"
        case .networkFailure(let detail):
            return "中转连接失败：\(detail)"
        case .serverError(let code):
            return "中转请求失败（HTTP \(code)），请核对服务地址与状态"
        case .targetMismatch:
            return "对方项目或权限已更改，请重新刷新设备状态"
        case .unsupportedAction(let detail):
            return detail
        }
    }
}

private final class NoRedirectDelegate: NSObject, URLSessionTaskDelegate {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}

public final class RelayWire: @unchecked Sendable {
    public let origin: String
    public let token: String
    public let keyData: Data
    public let channel: String
    public var pairId: String { String(channel.prefix(24)) }

    private let session: URLSession
    private static let maxResponseBytes = 131_072

    public static func normalizeOrigin(_ raw: String) throws -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.utf8.count <= 512 else {
            throw NexusRelayError.invalidOrigin
        }
        let withoutSlash = trimmed.hasSuffix("/") ? String(trimmed.dropLast()) : trimmed
        guard let components = URLComponents(string: withoutSlash),
              let scheme = components.scheme?.lowercased(),
              let host = components.host, !host.isEmpty,
              components.user == nil,
              components.password == nil,
              components.query == nil,
              components.fragment == nil,
              components.path.isEmpty
        else {
            throw NexusRelayError.invalidOrigin
        }
        let allowed = (scheme == "https") || (scheme == "http" && host == "127.0.0.1")
        guard allowed else {
            throw NexusRelayError.invalidOrigin
        }
        var canonical = "\(scheme)://\(host.lowercased())"
        if let port = components.port {
            let defaultPort = (scheme == "https" && port == 443) || (scheme == "http" && port == 80)
            if !defaultPort {
                canonical += ":\(port)"
            }
        }
        return canonical
    }

    public static func validateUsername(_ raw: String) throws -> String {
        let normalized = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard (3...48).contains(normalized.count) else {
            throw NexusRelayError.invalidUsername
        }
        let valid = normalized.unicodeScalars.allSatisfy { s in
            let v = s.value
            return (v >= 97 && v <= 122) || (v >= 48 && v <= 57) || v == 95 || v == 45
        }
        guard valid else {
            throw NexusRelayError.invalidUsername
        }
        return normalized
    }

    public static func validatePassword(_ password: String) throws {
        guard password.count >= 12, password.utf8.count <= 512 else {
            throw NexusRelayError.invalidPassword
        }
    }

    private static func makeSession(timeoutSeconds: TimeInterval = 28) -> URLSession {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = timeoutSeconds
        config.timeoutIntervalForResource = timeoutSeconds + 4
        config.httpShouldSetCookies = false
        config.httpCookieAcceptPolicy = .never
        config.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        return URLSession(configuration: config, delegate: NoRedirectDelegate(), delegateQueue: nil)
    }

    public static func authenticate(
        origin rawOrigin: String,
        action: String,
        username rawUsername: String,
        password: String
    ) async throws -> AccountSession {
        guard action == "register" || action == "login" else {
            throw NexusRelayError.invalidResponse
        }
        let origin = try normalizeOrigin(rawOrigin)
        let username = try validateUsername(rawUsername)
        try validatePassword(password)

        let derived = try await Task.detached(priority: .userInitiated) {
            try NexusCrypto.deriveAccountKeys(origin: origin, username: username, password: password)
        }.value

        let body: [String: Any] = ["username": username, "proof": derived.proof]
        let payload = try JSONSerialization.data(withJSONObject: body)
        guard let url = URL(string: "\(origin)/v1/\(action)") else {
            throw NexusRelayError.invalidOrigin
        }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = payload

        let session = makeSession(timeoutSeconds: 20)
        defer { session.finishTasksAndInvalidate() }
        let json = try await send(request: request, using: session)
        guard let dict = json as? [String: Any],
              let token = dict["token"] as? String,
              token.count == 43
        else {
            throw NexusRelayError.invalidResponse
        }
        let expires = (dict["expires"] as? NSNumber)?.int64Value
        return AccountSession(
            origin: origin,
            username: username,
            token: token,
            deviceKey: derived.deviceKey,
            expiresAtMs: expires
        )
    }

    public init(origin: String, token: String, secret: String, timeoutSeconds: TimeInterval = 28) throws {
        self.origin = try Self.normalizeOrigin(origin)
        guard (32...128).contains(token.count),
              token.unicodeScalars.allSatisfy({ s in
                  let v = s.value
                  return (v >= 65 && v <= 90) || (v >= 97 && v <= 122) || (v >= 48 && v <= 57) || v == 45 || v == 95
              })
        else {
            throw NexusRelayError.invalidToken
        }
        let decodedKey = try Base64URL.decode(secret)
        guard decodedKey.count == 32 else {
            throw NexusCryptoError.invalidKeyLength
        }
        self.token = token
        self.keyData = decodedKey
        self.channel = NexusCrypto.sha256Hex(decodedKey)
        self.session = Self.makeSession(timeoutSeconds: timeoutSeconds)
    }

    deinit {
        session.finishTasksAndInvalidate()
    }

    public func seal(_ object: Any, purpose: String) throws -> String {
        let data = try JSONSerialization.data(withJSONObject: object, options: [])
        return try NexusCrypto.sealXChaCha20Poly1305(
            plaintext: data,
            key: keyData,
            aad: Data(purpose.utf8)
        )
    }

    public func open(_ envelope: String, purpose: String) throws -> Data {
        try NexusCrypto.openXChaCha20Poly1305(
            envelope: envelope,
            key: keyData,
            aad: Data(purpose.utf8)
        )
    }

    public func openJSON(_ envelope: String, purpose: String) throws -> [String: Any] {
        let clear = try open(envelope, purpose: purpose)
        guard let obj = try JSONSerialization.jsonObject(with: clear) as? [String: Any] else {
            throw NexusRelayError.invalidResponse
        }
        return obj
    }

    public func post(path: String, body: [String: Any] = [:]) async throws -> Any? {
        var mutable = body
        mutable["channel"] = channel
        let data = try JSONSerialization.data(withJSONObject: mutable)
        guard let url = URL(string: "\(origin)/v1/\(path)") else {
            throw NexusRelayError.invalidOrigin
        }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.httpBody = data
        return try await Self.send(request: request, using: session)
    }

    public func askRaw(action: [String: Any]) async throws -> Data {
        let nonce = UUID().uuidString.lowercased()
        let envelopeObj: [String: Any] = [
            "at": Int64(Date().timeIntervalSince1970),
            "nonce": nonce,
            "action": action
        ]
        let sealed = try seal(envelopeObj, purpose: "nexus-task-v1")
        let reply = try await post(path: "ask", body: ["data": sealed])
        guard let dict = reply as? [String: Any],
              let encryptedReply = dict["data"] as? String
        else {
            throw NexusRelayError.invalidResponse
        }
        return try open(encryptedReply, purpose: "nexus-reply-v1:\(nonce)")
    }

    public func ask<T: Decodable>(_ type: T.Type, action: [String: Any]) async throws -> T {
        let data = try await askRaw(action: action)
        do {
            return try JSONDecoder().decode(T.self, from: data)
        } catch {
            if let dict = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               let status = dict["status"] as? String,
               status == "unavailable" || status == "error",
               let detail = dict["detail"] as? String,
               !detail.isEmpty
            {
                throw NexusRelayError.unsupportedAction(detail)
            }
            throw error
        }
    }

    public func askJSON(action: [String: Any]) async throws -> [String: Any] {
        let data = try await askRaw(action: action)
        guard let dict = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw NexusRelayError.invalidResponse
        }
        return dict
    }

    private static func send(request: URLRequest, using session: URLSession) async throws -> Any? {
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: request)
        } catch is CancellationError {
            throw CancellationError()
        } catch let urlError as URLError where urlError.code == .cancelled {
            throw CancellationError()
        } catch {
            if Task.isCancelled {
                throw CancellationError()
            }
            throw NexusRelayError.networkFailure(error.localizedDescription)
        }
        guard let http = response as? HTTPURLResponse else {
            throw NexusRelayError.invalidResponse
        }
        switch http.statusCode {
        case 204:
            return nil
        case 200:
            guard data.count <= maxResponseBytes else {
                throw NexusRelayError.responseTooLarge
            }
            guard let json = try? JSONSerialization.jsonObject(with: data) else {
                throw NexusRelayError.invalidResponse
            }
            return json
        case 401:
            throw NexusRelayError.unauthorized
        case 403:
            throw NexusRelayError.forbidden
        case 409:
            throw NexusRelayError.conflict
        case 429:
            throw NexusRelayError.rateLimited
        case 503:
            throw NexusRelayError.receiverOffline
        case 504:
            throw NexusRelayError.receiverTimeout
        default:
            throw NexusRelayError.serverError(http.statusCode)
        }
    }
}
