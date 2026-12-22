import Foundation
import Security

public protocol SessionStore: Sendable {
    func load() -> AccountSession?
    func save(_ session: AccountSession) throws
    func clear()
}

public final class KeychainSessionStore: SessionStore, @unchecked Sendable {
    private let service: String
    private let account: String

    public init(service: String = "com.nexus.workbench.mobile", account: String = "relay-account-v1") {
        self.service = service
        self.account = account
    }

    public func load() -> AccountSession? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne
        ]
        var result: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        guard status == errSecSuccess, let data = result as? Data else {
            return nil
        }
        return try? JSONDecoder().decode(AccountSession.self, from: data)
    }

    public func save(_ session: AccountSession) throws {
        let data = try JSONEncoder().encode(session)
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account
        ]
        SecItemDelete(query as CFDictionary)
        var attributes = query
        attributes[kSecValueData as String] = data
        attributes[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let status = SecItemAdd(attributes as CFDictionary, nil)
        guard status == errSecSuccess else {
            throw NSError(domain: NSOSStatusErrorDomain, code: Int(status))
        }
    }

    public func clear() {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account
        ]
        SecItemDelete(query as CFDictionary)
    }
}

public final class FileThreadStore: @unchecked Sendable {
    private let fileURL: URL
    private let queue = DispatchQueue(label: "com.nexus.mobile.threadstore")

    public init(directory: URL? = nil) {
        let base = directory ?? FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("NexusMobile", isDirectory: true)
        self.fileURL = base.appendingPathComponent("threads-v1.json")
    }

    public func load() -> [MobileThread] {
        queue.sync {
            guard let data = try? Data(contentsOf: fileURL) else { return [] }
            let decoder = JSONDecoder()
            decoder.dateDecodingStrategy = .iso8601
            return (try? decoder.decode([MobileThread].self, from: data)) ?? []
        }
    }

    public func save(_ threads: [MobileThread]) {
        queue.sync {
            let folder = fileURL.deletingLastPathComponent()
            try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            let encoder = JSONEncoder()
            encoder.dateEncodingStrategy = .iso8601
            guard let data = try? encoder.encode(threads) else { return }
            #if os(iOS)
            try? data.write(to: fileURL, options: [.atomic, .completeFileProtection])
            #else
            try? data.write(to: fileURL, options: [.atomic])
            #endif
        }
    }

    public func clear() {
        queue.sync {
            try? FileManager.default.removeItem(at: fileURL)
        }
    }
}
