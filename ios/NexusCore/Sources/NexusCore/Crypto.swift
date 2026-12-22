import CommonCrypto
import CryptoKit
import Foundation
import Security

public enum NexusCryptoError: LocalizedError, Equatable {
    case invalidBase64URL
    case invalidKeyLength
    case invalidNonceLength
    case invalidEnvelope
    case decryptionFailed
    case keyDerivationFailed
    case randomGenerationFailed

    public var errorDescription: String? {
        switch self {
        case .invalidBase64URL: return "编码格式无效"
        case .invalidKeyLength: return "配对密钥长度无效"
        case .invalidNonceLength: return "随机数长度无效"
        case .invalidEnvelope: return "任务信封无效"
        case .decryptionFailed: return "任务密文验证失败"
        case .keyDerivationFailed: return "密钥派生失败"
        case .randomGenerationFailed: return "安全随机数生成失败"
        }
    }
}

public enum Base64URL {
    public static func encode(_ data: Data) -> String {
        data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    public static func decode(_ string: String) throws -> Data {
        guard !string.isEmpty else { throw NexusCryptoError.invalidBase64URL }
        for scalar in string.unicodeScalars {
            let v = scalar.value
            let valid = (v >= 65 && v <= 90)
                || (v >= 97 && v <= 122)
                || (v >= 48 && v <= 57)
                || v == 45 // '-'
                || v == 95 // '_'
            guard valid else { throw NexusCryptoError.invalidBase64URL }
        }
        var base64 = string
            .replacingOccurrences(of: "-", with: "+")
            .replacingOccurrences(of: "_", with: "/")
        let remainder = base64.count % 4
        if remainder == 1 {
            throw NexusCryptoError.invalidBase64URL
        } else if remainder > 0 {
            base64 += String(repeating: "=", count: 4 - remainder)
        }
        guard let data = Data(base64Encoded: base64) else {
            throw NexusCryptoError.invalidBase64URL
        }
        return data
    }
}

public enum NexusCrypto {
    public static func randomBytes(count: Int) throws -> Data {
        var bytes = Data(count: count)
        let status = bytes.withUnsafeMutableBytes { ptr in
            SecRandomCopyBytes(kSecRandomDefault, count, ptr.baseAddress!)
        }
        guard status == errSecSuccess else {
            throw NexusCryptoError.randomGenerationFailed
        }
        return bytes
    }

    public static func sha256(_ data: Data) -> Data {
        Data(SHA256.hash(data: data))
    }

    public static func sha256Hex(_ data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }

    public static func sha256Hex(_ string: String) -> String {
        sha256Hex(Data(string.utf8))
    }

    public static func newTaskID() throws -> String {
        let bytes = try randomBytes(count: 32)
        return bytes.map { String(format: "%02x", $0) }.joined()
    }

    /// Mirrors `codex-rs/workbench/src/nexus_tasks/account.rs`:
    /// PBKDF2-HMAC-SHA256(600_000, salt="nexus-account-v1:<origin>:<username>", password)
    /// -> proof = Base64URL(SHA256("auth-v1" || master))
    /// -> deviceKey = Base64URL(SHA256("device-v1" || master))
    public static func deriveAccountKeys(
        origin: String,
        username: String,
        password: String,
        rounds: UInt32 = 600_000
    ) throws -> (proof: String, deviceKey: String) {
        let salt = Data("nexus-account-v1:\(origin):\(username)".utf8)
        let passwordData = Data(password.utf8)
        var master = Data(count: 32)
        let status: CCCryptorStatus = master.withUnsafeMutableBytes { masterPtr in
            salt.withUnsafeBytes { saltPtr in
                passwordData.withUnsafeBytes { passPtr in
                    CCKeyDerivationPBKDF(
                        CCPBKDFAlgorithm(kCCPBKDF2),
                        passPtr.bindMemory(to: Int8.self).baseAddress,
                        passwordData.count,
                        saltPtr.bindMemory(to: UInt8.self).baseAddress,
                        salt.count,
                        CCPseudoRandomAlgorithm(kCCPRFHmacAlgSHA256),
                        rounds,
                        masterPtr.bindMemory(to: UInt8.self).baseAddress,
                        32
                    )
                }
            }
        }
        guard status == kCCSuccess else {
            throw NexusCryptoError.keyDerivationFailed
        }
        var authInput = Data("auth-v1".utf8)
        authInput.append(master)
        var deviceInput = Data("device-v1".utf8)
        deviceInput.append(master)
        return (
            proof: Base64URL.encode(sha256(authInput)),
            deviceKey: Base64URL.encode(sha256(deviceInput))
        )
    }

    /// HChaCha20 subkey derivation per draft-irtf-cfrg-xchacha-03.
    public static func hChaCha20(key: Data, nonce16: Data) throws -> Data {
        guard key.count == 32 else { throw NexusCryptoError.invalidKeyLength }
        guard nonce16.count == 16 else { throw NexusCryptoError.invalidNonceLength }

        func readLE32(_ data: Data, offset: Int) -> UInt32 {
            let start = data.startIndex + offset
            return UInt32(data[start])
                | (UInt32(data[start + 1]) << 8)
                | (UInt32(data[start + 2]) << 16)
                | (UInt32(data[start + 3]) << 24)
        }

        var state: [UInt32] = [
            0x6170_7865, 0x3320_646e, 0x7962_2d32, 0x6b20_6574,
            readLE32(key, offset: 0), readLE32(key, offset: 4),
            readLE32(key, offset: 8), readLE32(key, offset: 12),
            readLE32(key, offset: 16), readLE32(key, offset: 20),
            readLE32(key, offset: 24), readLE32(key, offset: 28),
            readLE32(nonce16, offset: 0), readLE32(nonce16, offset: 4),
            readLE32(nonce16, offset: 8), readLE32(nonce16, offset: 12),
        ]

        @inline(__always)
        func rotl(_ v: UInt32, _ n: UInt32) -> UInt32 {
            (v << n) | (v >> (32 - n))
        }

        @inline(__always)
        func quarterRound(_ a: Int, _ b: Int, _ c: Int, _ d: Int) {
            state[a] &+= state[b]; state[d] ^= state[a]; state[d] = rotl(state[d], 16)
            state[c] &+= state[d]; state[b] ^= state[c]; state[b] = rotl(state[b], 12)
            state[a] &+= state[b]; state[d] ^= state[a]; state[d] = rotl(state[d], 8)
            state[c] &+= state[d]; state[b] ^= state[c]; state[b] = rotl(state[b], 7)
        }

        for _ in 0..<10 {
            // Column rounds
            quarterRound(0, 4, 8, 12)
            quarterRound(1, 5, 9, 13)
            quarterRound(2, 6, 10, 14)
            quarterRound(3, 7, 11, 15)
            // Diagonal rounds
            quarterRound(0, 5, 10, 15)
            quarterRound(1, 6, 11, 12)
            quarterRound(2, 7, 8, 13)
            quarterRound(3, 4, 9, 14)
        }

        var output = Data(capacity: 32)
        for index in [0, 1, 2, 3, 12, 13, 14, 15] {
            var le = state[index].littleEndian
            withUnsafeBytes(of: &le) { output.append(contentsOf: $0) }
        }
        return output
    }

    /// XChaCha20-Poly1305 seal returning Base64URL(nonce24 || ciphertext || tag16).
    public static func sealXChaCha20Poly1305(
        plaintext: Data,
        key: Data,
        aad: Data,
        nonce24: Data? = nil
    ) throws -> String {
        guard key.count == 32 else { throw NexusCryptoError.invalidKeyLength }
        let nonce = try nonce24 ?? randomBytes(count: 24)
        guard nonce.count == 24 else { throw NexusCryptoError.invalidNonceLength }

        let subkey = try hChaCha20(key: key, nonce16: Data(nonce.prefix(16)))
        var ietfNonceBytes = Data([0, 0, 0, 0])
        ietfNonceBytes.append(nonce.suffix(8))
        let ietfNonce = try ChaChaPoly.Nonce(data: ietfNonceBytes)

        let sealed = try ChaChaPoly.seal(
            plaintext,
            using: SymmetricKey(data: subkey),
            nonce: ietfNonce,
            authenticating: aad
        )

        var combined = Data(capacity: 24 + sealed.ciphertext.count + 16)
        combined.append(nonce)
        combined.append(sealed.ciphertext)
        combined.append(sealed.tag)
        return Base64URL.encode(combined)
    }

    /// XChaCha20-Poly1305 open from Base64URL(nonce24 || ciphertext || tag16).
    public static func openXChaCha20Poly1305(
        envelope: String,
        key: Data,
        aad: Data
    ) throws -> Data {
        guard key.count == 32 else { throw NexusCryptoError.invalidKeyLength }
        let combined: Data
        do {
            combined = try Base64URL.decode(envelope)
        } catch {
            throw NexusCryptoError.invalidEnvelope
        }
        guard combined.count >= 40 else {
            throw NexusCryptoError.invalidEnvelope
        }
        let nonce = Data(combined.prefix(24))
        let tag = Data(combined.suffix(16))
        let ciphertext = Data(combined.dropFirst(24).dropLast(16))

        let subkey = try hChaCha20(key: key, nonce16: Data(nonce.prefix(16)))
        var ietfNonceBytes = Data([0, 0, 0, 0])
        ietfNonceBytes.append(nonce.suffix(8))
        let ietfNonce = try ChaChaPoly.Nonce(data: ietfNonceBytes)

        do {
            let box = try ChaChaPoly.SealedBox(nonce: ietfNonce, ciphertext: ciphertext, tag: tag)
            return try ChaChaPoly.open(box, using: SymmetricKey(data: subkey), authenticating: aad)
        } catch {
            throw NexusCryptoError.decryptionFailed
        }
    }
}
