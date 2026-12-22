import Foundation
import XCTest
@testable import NexusCore

final class NexusCoreTests: XCTestCase {
    private func hexToData(_ hex: String) -> Data {
        let cleaned = hex.replacingOccurrences(of: " ", with: "")
        var data = Data(capacity: cleaned.count / 2)
        var index = cleaned.startIndex
        while index < cleaned.endIndex {
            let next = cleaned.index(index, offsetBy: 2)
            let byte = UInt8(cleaned[index..<next], radix: 16)!
            data.append(byte)
            index = next
        }
        return data
    }

    private func dataToHex(_ data: Data) -> String {
        data.map { String(format: "%02x", $0) }.joined()
    }

    /// Official test vector from draft-irtf-cfrg-xchacha-03 Section 2.2.1.
    func testHChaCha20OfficialVector() throws {
        let key = hexToData("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f")
        let nonce16 = hexToData("000000090000004a0000000031415927")
        let expected = "82413b4227b27bfed30e42508a877d73a0f9e4d58a74a853c12ec41326d3ecdc"
        let subkey = try NexusCrypto.hChaCha20(key: key, nonce16: nonce16)
        XCTAssertEqual(dataToHex(subkey), expected)
    }

    /// Official test vector from draft-irtf-cfrg-xchacha-03 Section A.3.1.
    func testXChaCha20Poly1305OfficialVector() throws {
        let key = hexToData("808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f")
        let nonce24 = hexToData("404142434445464748494a4b4c4d4e4f5051525354555657")
        let aad = hexToData("50515253c0c1c2c3c4c5c6c7")
        let plaintext = Data("Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it.".utf8)
        let expectedCipherAndTag =
            "bd6d179d3e83d43b9576579493c0e939572a1700252bfaccbed2902c21396cbb" +
            "731c7f1b0b4aa6440bf3a82f4eda7e39ae64c6708c54c216cb96b72e1213b452" +
            "2f8c9ba40db5d945b11b69b982c1bb9e3f3fac2bc369488f76b2383565d3fff9" +
            "21f9664c97637da9768812f615c68b13b52e" +
            "c0875924c1c7987947deafd8780acf49"

        let envelope = try NexusCrypto.sealXChaCha20Poly1305(
            plaintext: plaintext,
            key: key,
            aad: aad,
            nonce24: nonce24
        )
        let decoded = try Base64URL.decode(envelope)
        XCTAssertEqual(dataToHex(Data(decoded.prefix(24))), dataToHex(nonce24))
        XCTAssertEqual(dataToHex(Data(decoded.dropFirst(24))), expectedCipherAndTag)

        let opened = try NexusCrypto.openXChaCha20Poly1305(envelope: envelope, key: key, aad: aad)
        XCTAssertEqual(opened, plaintext)

        // Wrong AAD must fail authentication.
        XCTAssertThrowsError(try NexusCrypto.openXChaCha20Poly1305(envelope: envelope, key: key, aad: Data("wrong".utf8)))
    }

    func testOriginAndAccountValidation() throws {
        XCTAssertEqual(try RelayWire.normalizeOrigin("https://Relay.Example.com/"), "https://relay.example.com")
        XCTAssertEqual(try RelayWire.normalizeOrigin("http://127.0.0.1:8787/"), "http://127.0.0.1:8787")
        XCTAssertEqual(try RelayWire.normalizeOrigin("https://relay.example.com:443"), "https://relay.example.com")

        for bad in [
            "http://relay.example.com",
            "https://user@relay.example.com",
            "https://relay.example.com/path",
            "https://relay.example.com/?q=1",
            "ftp://relay.example.com"
        ] {
            XCTAssertThrowsError(try RelayWire.normalizeOrigin(bad), "Expected failure for \(bad)")
        }

        XCTAssertEqual(try RelayWire.validateUsername("  Alice_01-dev "), "alice_01-dev")
        XCTAssertThrowsError(try RelayWire.validateUsername("ab"))
        XCTAssertThrowsError(try RelayWire.validateUsername("bad user"))
        XCTAssertThrowsError(try RelayWire.validatePassword("short12345"))
        XCTAssertNoThrow(try RelayWire.validatePassword("long-enough-secret-pass"))
    }

    func testAccountKeyDerivationMatchesExpectedFormat() throws {
        let keys = try NexusCrypto.deriveAccountKeys(
            origin: "https://relay.example.com",
            username: "testuser",
            password: "correct-horse-battery-staple",
            rounds: 1000
        )
        XCTAssertEqual(keys.proof.count, 43)
        XCTAssertEqual(keys.deviceKey.count, 43)
        XCTAssertNotEqual(keys.proof, keys.deviceKey)

        // Deterministic for identical inputs.
        let again = try NexusCrypto.deriveAccountKeys(
            origin: "https://relay.example.com",
            username: "testuser",
            password: "correct-horse-battery-staple",
            rounds: 1000
        )
        XCTAssertEqual(keys.proof, again.proof)
        XCTAssertEqual(keys.deviceKey, again.deviceKey)

        // Exact 600,000-round cross-language vector matching Rust `ring::pbkdf2` & Node `crypto.pbkdf2Sync`.
        let full = try NexusCrypto.deriveAccountKeys(
            origin: "https://relay.example.com",
            username: "alice",
            password: "correct-horse-battery-staple"
        )
        XCTAssertEqual(full.proof, "YPG5T28wTMZTddFBhsjPf4Z-6Mpwya0NWPnYzcStook")
        XCTAssertEqual(full.deviceKey, "OuOG8K4q4LpPv611AkgofSv66p3yK6iiyK5iXjIuN9c")
    }

    func testFileThreadStorePersistence() throws {
        let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent("nexus-core-test-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let store = FileThreadStore(directory: tempDir)
        let target = TargetDevice(device: "MacBook Pro", name: "codex", permission: .workspaceWrite)
        let turn = RemoteTurn(
            taskId: try NexusCrypto.newTaskID(),
            prompt: "帮我检查构建状态",
            target: target,
            pairId: "abcdef0123456789abcdef01",
            state: .completed,
            round: 2,
            elapsedSeconds: 8,
            answer: "一切正常"
        )
        let thread = MobileThread(title: "帮我检查构建状态", turns: [turn])
        store.save([thread])

        let loaded = store.load()
        XCTAssertEqual(loaded.count, 1)
        XCTAssertEqual(loaded[0].title, "帮我检查构建状态")
        XCTAssertEqual(loaded[0].turns.first?.answer, "一切正常")
    }

    /// Live end-to-end test against the real Node.js `workbench/task-relay/server.cjs`.
    func testLiveRelayEndToEndEnhancedControl() async throws {
        let relayScript = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent() // NexusCoreTests
            .deletingLastPathComponent() // Tests
            .deletingLastPathComponent() // NexusCore
            .deletingLastPathComponent() // ios
            .deletingLastPathComponent() // workbench
            .appendingPathComponent("task-relay/server.cjs")
        guard FileManager.default.fileExists(atPath: relayScript.path) else {
            throw XCTSkip("task-relay/server.cjs not found at \(relayScript.path)")
        }

        let relayData = FileManager.default.temporaryDirectory.appendingPathComponent("nexus-relay-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: relayData, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: relayData) }

        let port = Int.random(in: 24000...39000)
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        proc.arguments = ["node", relayScript.path]
        var env = ProcessInfo.processInfo.environment
        env["PORT"] = "\(port)"
        env["NEXUS_RELAY_DATA"] = relayData.path
        env["NEXUS_REGISTRATION"] = "open"
        proc.environment = env
        let pipe = Pipe()
        proc.standardOutput = pipe
        proc.standardError = pipe
        try proc.run()
        defer {
            if proc.isRunning { proc.terminate() }
            proc.waitUntilExit()
        }

        try await Task.sleep(nanoseconds: 500_000_000)
        let origin = "http://127.0.0.1:\(port)"
        let client = NexusRemoteClient()
        let password = "super-secure-nexus-password-2026"

        // 1. Desktop B registers & claims device.
        let receiverSession = try await client.register(origin: origin, username: "iphone_e2e", password: password)
        let deviceSecret = Base64URL.encode(try NexusCrypto.randomBytes(count: 32))
        let target = TargetDevice(device: "Studio Mac", name: "codex", permission: .workspaceWrite)
        let accountWire = try RelayWire(origin: origin, token: receiverSession.token, secret: receiverSession.deviceKey)
        let announcement = try accountWire.seal([
            "secret": deviceSecret,
            "target": [
                "device": target.device,
                "name": target.name,
                "permission": target.permission.rawValue
            ]
        ], purpose: "nexus-device-v1")
        _ = try await accountWire.post(path: "claim", body: ["announcement": announcement])

        // 2. iPhone logs in with the same account and discovers Studio Mac.
        let phoneSession = try await client.login(origin: origin, username: "iphone_e2e", password: password)
        let discovered = try await client.discoverDevice(session: phoneSession)
        let device = try XCTUnwrap(discovered)
        XCTAssertEqual(device.target, target)

        // 3. Spin up a simulated receiver loop handling ping, submit, status, resolve_approval, pagination, cancel.
        let receiverWire = try RelayWire(origin: origin, token: receiverSession.token, secret: deviceSecret)
        let longAnswer = "完成！" + String(repeating: "测", count: 1020) + "-END"

        let receiverTask = Task {
            var approved = false
            var cancelled = false
            for _ in 0..<25 {
                if Task.isCancelled { break }
                guard let polled = try? await receiverWire.post(path: "poll", body: ["announcement": announcement]) as? [String: Any],
                      let reqId = polled["id"] as? String,
                      let encData = polled["data"] as? String
                else {
                    continue
                }
                let envelope = try receiverWire.openJSON(encData, purpose: "nexus-task-v1")
                let nonce = envelope["nonce"] as! String
                let action = envelope["action"] as! [String: Any]
                let op = action["action"] as! String
                let replyPurpose = "nexus-reply-v1:\(nonce)"

                let replyBody: [String: Any]
                switch op {
                case "ping":
                    replyBody = [
                        "target": [
                            "device": target.device,
                            "name": target.name,
                            "permission": target.permission.rawValue
                        ],
                        "capabilities": ["cancel", "approve", "question", "steps", "active"]
                    ]
                case "submit":
                    replyBody = [
                        "status": "waiting",
                        "round": 1,
                        "steps": [
                            ["seq": 1, "kind": "tool_call", "title": "apply_patch", "detail": "apply_patch README.md"]
                        ],
                        "pending_interaction": [
                            "id": "appr-42",
                            "kind": "approval_request",
                            "tool": "apply_patch",
                            "risk": "write",
                            "summary": "apply_patch README.md",
                            "diff": "+Added iOS app",
                            "permission_request": false
                        ]
                    ]
                case "resolve_approval":
                    approved = (action["approved"] as? Bool) == true
                    replyBody = ["resolved": true, "interaction_id": "appr-42"]
                case "status":
                    if cancelled {
                        replyBody = ["status": "cancelled", "detail": "已停止任务"]
                    } else if approved {
                        let offset = action["offset"] as? Int ?? 0
                        let chars = Array(longAnswer)
                        let end = min(offset + 1000, chars.count)
                        let page = String(chars[offset..<end])
                        var resp: [String: Any] = [
                            "status": "completed",
                            "round": 2,
                            "answer": page,
                            "untrusted": true
                        ]
                        if end < chars.count {
                            resp["next_offset"] = offset + 1000
                        }
                        replyBody = resp
                    } else {
                        replyBody = ["status": "waiting"]
                    }
                case "cancel":
                    cancelled = true
                    replyBody = ["cancelled": true, "status": "cancelled"]
                case "set_project_permission":
                    replyBody = ["status": "unavailable", "detail": "完全访问需要明确确认"]
                default:
                    replyBody = ["status": "unavailable"]
                }

                let sealedReply = try receiverWire.seal(replyBody, purpose: replyPurpose)
                _ = try await receiverWire.post(path: "reply", body: ["id": reqId, "data": sealedReply])
            }
        }
        defer { receiverTask.cancel() }

        // 4. Phone pings and checks capabilities.
        let pinged = try await client.ping(session: phoneSession, device: device)
        XCTAssertTrue(pinged.supports("approve"))
        XCTAssertTrue(pinged.supports("cancel"))

        // 5. Phone submits task -> receives waiting approval & steps.
        let taskId = try NexusCrypto.newTaskID()
        let submitted = try await client.submitTask(session: phoneSession, device: pinged, taskId: taskId, prompt: "更新文档")
        XCTAssertEqual(submitted.status, "waiting")
        XCTAssertEqual(submitted.pendingInteraction?.id, "appr-42")
        XCTAssertEqual(submitted.pendingInteraction?.diff, "+Added iOS app")
        XCTAssertEqual(submitted.steps?.first?.title, "apply_patch")

        // 6. Phone approves remotely!
        let resolved = try await client.resolveApproval(
            session: phoneSession,
            device: pinged,
            taskId: taskId,
            interactionId: "appr-42",
            approved: true,
            scope: "once"
        )
        XCTAssertTrue(resolved.resolved)

        // 7. Phone polls completed status & collects full paginated answer (>1000 chars).
        let completedStatus = try await client.pollStatus(session: phoneSession, device: pinged, taskId: taskId)
        XCTAssertEqual(completedStatus.status, "completed")
        XCTAssertEqual(completedStatus.nextOffset, 1000)
        let fullAnswer = try await client.collectFullAnswer(
            session: phoneSession,
            device: pinged,
            taskId: taskId,
            initialStatus: completedStatus
        )
        XCTAssertEqual(fullAnswer, longAnswer)

        // 8. Phone tests unavailable-detail error surfacing, cancel & logout.
        do {
            _ = try await client.setProjectPermission(
                session: phoneSession,
                device: pinged,
                projectId: "default",
                permissionMode: .fullAccess,
                fullAccessApproved: false
            )
            XCTFail("Expected unsupportedAction error for unavailable reply")
        } catch let err as NexusRelayError {
            XCTAssertEqual(err, .unsupportedAction("完全访问需要明确确认"))
        }
        let cancelRes = try await client.cancelTask(session: phoneSession, device: pinged, taskId: taskId)
        XCTAssertTrue(cancelRes.cancelled)
        let loggedOut = await client.logout(session: phoneSession)
        XCTAssertTrue(loggedOut)
    }

    /// Real 3-way interop test: Swift NexusCore <-> Node task-relay <-> Rust codex-workbench binary.
    /// Driven by `workbench/ios/scripts/e2e-desktop-ios.cjs`.
    func testLiveDesktopRustInteropIfConfigured() async throws {
        let env = ProcessInfo.processInfo.environment
        guard let origin = env["NEXUS_LIVE_DESKTOP_ORIGIN"],
              let username = env["NEXUS_LIVE_DESKTOP_USER"],
              let password = env["NEXUS_LIVE_DESKTOP_PASS"],
              let expectedDevice = env["NEXUS_LIVE_DESKTOP_DEVICE"]
        else {
            throw XCTSkip("Set NEXUS_LIVE_DESKTOP_* env vars via workbench/ios/scripts/e2e-desktop-ios.cjs to run real desktop interop.")
        }

        let client = NexusRemoteClient()
        let session = try await client.login(origin: origin, username: username, password: password)

        // 1. Discover the real Rust desktop receiver and verify capabilities via ping.
        var discovered: DiscoveredDevice?
        for _ in 0..<20 {
            if let found = try await client.discoverDevice(session: session) {
                discovered = found
                break
            }
            try await Task.sleep(nanoseconds: 500_000_000)
        }
        let device = try XCTUnwrap(discovered, "Expected to discover real Rust desktop receiver")
        XCTAssertEqual(device.target.device, expectedDevice)
        XCTAssertEqual(device.target.permission, .workspaceWrite)

        let pinged = try await client.ping(session: session, device: device)
        XCTAssertTrue(pinged.supports("approve"))
        XCTAssertTrue(pinged.supports("question"))
        XCTAssertTrue(pinged.supports("cancel"))
        XCTAssertTrue(pinged.supports("steps"))
        XCTAssertTrue(pinged.supports("active"))
        XCTAssertTrue(pinged.supports("projects"))
        XCTAssertTrue(pinged.supports("create_project"))
        XCTAssertTrue(pinged.supports("remote_control"))
        XCTAssertTrue(pinged.supports("threads"))
        XCTAssertTrue(pinged.supports("models"))
        XCTAssertTrue(pinged.allProjects)

        // 1a. Fetch model catalog from real Rust desktop!
        let catalog = try await client.listModels(session: session, device: pinged)
        XCTAssertTrue(catalog.configured)
        XCTAssertFalse(catalog.models.isEmpty)
        XCTAssertTrue(catalog.models.contains(where: { $0.isDefault }))

        // 1b. List existing projects and remotely create a new project on Rust desktop!
        let initialProjects = try await client.listProjects(session: session, device: pinged)
        XCTAssertTrue(initialProjects.projects.contains(where: { $0.id == "default" }))
        let createdProject = try await client.createProject(
            session: session,
            device: pinged,
            name: "ios-created-proj",
            path: nil,
            createDir: true
        )
        XCTAssertEqual(createdProject.name, "ios-created-proj")
        XCTAssertFalse(createdProject.primaryPath.isEmpty)
        let afterCreate = try await client.listProjects(session: session, device: pinged)
        XCTAssertTrue(afterCreate.projects.contains(where: { $0.id == createdProject.id }))

        // 2. Direct mirror `send_message` into a real desktop thread in the newly created project!
        let sent1 = try await client.sendMessage(
            session: session,
            device: pinged,
            projectId: createdProject.id,
            threadId: nil,
            prompt: "IOS-E2E-TASK-1 请运行命令并确认环境",
            permissionMode: .workspaceWrite
        )
        let threadId = try XCTUnwrap(sent1.threadId)
        let run1Id = try XCTUnwrap(sent1.runId)

        var approvedCommand = false
        var answeredQuestion = false
        var sawSteps = false
        var finalAnswer: String?

        for _ in 0..<90 {
            let poll = try await client.pollRun(session: session, device: pinged, runId: run1Id)
            if let steps = poll.steps, !steps.isEmpty {
                sawSteps = true
            }
            if poll.status == "waiting", let interaction = poll.pendingInteraction {
                if interaction.kind == "approval_request", !approvedCommand {
                    let res = try await client.resolveApprovalByRun(
                        session: session,
                        device: pinged,
                        runId: run1Id,
                        interactionId: interaction.id,
                        approved: true,
                        scope: "once"
                    )
                    XCTAssertTrue(res.resolved)
                    approvedCommand = true
                } else if interaction.kind == "user_question", !answeredQuestion {
                    let qId = try XCTUnwrap(interaction.questions?.first?.id)
                    let res = try await client.resolveQuestionByRun(
                        session: session,
                        device: pinged,
                        runId: run1Id,
                        interactionId: interaction.id,
                        answers: [qId: "测试环境"]
                    )
                    XCTAssertTrue(res.resolved)
                    answeredQuestion = true
                }
            } else if poll.status == "completed" {
                finalAnswer = try await client.collectFullRunAnswer(
                    session: session,
                    device: pinged,
                    runId: run1Id,
                    initialText: poll.answer ?? "",
                    initialNextOffset: poll.nextOffset
                )
                break
            } else if poll.status == "failed" || poll.status == "cancelled" || poll.status == "interrupted" {
                XCTFail("Unexpected terminal status for Run 1: \(poll.status) detail=\(poll.detail ?? "")")
                break
            }
            try await Task.sleep(nanoseconds: 400_000_000)
        }

        XCTAssertTrue(approvedCommand, "Expected to remotely approve a real tool call on Rust desktop")
        XCTAssertTrue(answeredQuestion, "Expected to remotely answer a real user question on Rust desktop")
        XCTAssertTrue(sawSteps, "Expected real step events from Rust desktop")
        let answer = try XCTUnwrap(finalAnswer, "Expected completed paginated answer")
        XCTAssertTrue(answer.contains("NEXUS_IOS_E2E_OK"), "Answer missing command output: \(answer.prefix(200))")
        XCTAssertTrue(answer.contains("测试环境"), "Answer missing user question answer")
        XCTAssertTrue(answer.contains("-IOS-END"), "Answer missing tail after pagination")
        XCTAssertGreaterThan(answer.count, 1020)

        // 2b. Verify `list_threads` and `get_thread` mirror the real desktop thread!
        let threads = try await client.listThreads(session: session, device: pinged, projectId: createdProject.id)
        XCTAssertTrue(threads.contains(where: { $0.id == threadId }))
        let detail = try await client.getThread(session: session, device: pinged, threadId: threadId)
        XCTAssertEqual(detail.thread.id, threadId)
        XCTAssertEqual(detail.runs.count, 1)

        // 3. Multi-turn follow-up in the SAME thread, then remotely cancel it!
        let sent2 = try await client.sendMessage(
            session: session,
            device: pinged,
            projectId: createdProject.id,
            threadId: threadId,
            prompt: "IOS-E2E-CANCEL-TASK 请等待取消",
            permissionMode: .workspaceWrite
        )
        XCTAssertEqual(sent2.threadId, threadId)
        let run2Id = try XCTUnwrap(sent2.runId)

        // Wait until run2 is waiting on approval, then cancel via `cancelRun`!
        for _ in 0..<30 {
            let p = try await client.pollRun(session: session, device: pinged, runId: run2Id)
            if p.status == "waiting" { break }
            try await Task.sleep(nanoseconds: 300_000_000)
        }
        let cancelRes = try await client.cancelRun(session: session, device: pinged, runId: run2Id)
        XCTAssertTrue(cancelRes.cancelled)

        var terminalStatus = cancelRes.status
        for _ in 0..<20 {
            if terminalStatus == "cancelled" || terminalStatus == "interrupted" { break }
            try await Task.sleep(nanoseconds: 300_000_000)
            terminalStatus = try await client.pollRun(session: session, device: pinged, runId: run2Id).status
        }
        XCTAssertEqual(terminalStatus, "cancelled")

        // 3b. Verify approved `full-access` send_message works end-to-end against real Rust desktop!
        let savedPerm = try await client.setProjectPermission(
            session: session,
            device: pinged,
            projectId: createdProject.id,
            permissionMode: .fullAccess,
            fullAccessApproved: true
        )
        XCTAssertEqual(savedPerm.permissionMode, .fullAccess)
        XCTAssertTrue(savedPerm.fullAccessApproved)

        let sentFull = try await client.sendMessage(
            session: session,
            device: pinged,
            projectId: createdProject.id,
            threadId: nil,
            prompt: "IOS-E2E-FULL-ACCESS 我电脑上下载目录有多少文件",
            permissionMode: .fullAccess,
            fullAccessApproved: true
        )
        let fullRunId = try XCTUnwrap(sentFull.runId)
        var fullAccessAnswer: String?
        for _ in 0..<40 {
            let p = try await client.pollRun(session: session, device: pinged, runId: fullRunId)
            if p.status == "completed" {
                fullAccessAnswer = p.answer
                break
            } else if p.status == "failed" || p.status == "cancelled" || p.status == "interrupted" {
                XCTFail("Unexpected terminal status for FullAccess run: \(p.status) detail=\(p.detail ?? "")")
                break
            }
            try await Task.sleep(nanoseconds: 300_000_000)
        }
        XCTAssertEqual(fullAccessAnswer, "FULL_ACCESS_OK")

        // 4. Rename & archive thread on desktop, then logout!
        try await client.renameThread(session: session, device: pinged, threadId: threadId, title: "已重命名的远控对话")
        let renamed = try await client.getThread(session: session, device: pinged, threadId: threadId)
        XCTAssertEqual(renamed.thread.title, "已重命名的远控对话")
        try await client.archiveThread(session: session, device: pinged, threadId: threadId)

        let loggedOut = await client.logout(session: session)
        XCTAssertTrue(loggedOut)
    }

    func testRemoteProjectMultiFolderDecodingAndHelpers() throws {
        let json = """
        {
          "id": "proj-multi",
          "name": "Fullstack",
          "path": "/Users/dev/app",
          "primary_folder_id": "primary",
          "folders": [
            {"id": "primary", "path": "/Users/dev/app"},
            {"id": "folder_2", "path": "/Users/dev/shared-kit"},
            {"id": "folder_3", "path": "/Users/dev/infra"}
          ],
          "thread_count": 4
        }
        """
        let decoded = try JSONDecoder().decode(RemoteProject.self, from: Data(json.utf8))
        XCTAssertEqual(decoded.primaryPath, "/Users/dev/app")
        XCTAssertEqual(decoded.primaryFolderId, "primary")
        XCTAssertEqual(decoded.allFolderPaths, ["/Users/dev/app", "/Users/dev/shared-kit", "/Users/dev/infra"])
        XCTAssertEqual(decoded.additionalFolderCount, 2)
        XCTAssertEqual(decoded.folders?.last?.displayName, "infra")

        let legacy = RemoteProject(id: "proj-1", name: "Solo", path: "/Users/dev/solo")
        XCTAssertEqual(legacy.allFolderPaths, ["/Users/dev/solo"])
        XCTAssertEqual(legacy.additionalFolderCount, 0)
    }

    func testRemoteAttachmentAndDesktopRunDecoding() throws {
        let json = """
        {
          "id": "run-123",
          "status": "completed",
          "prompt": "",
          "attachments": [
            {"id": "att-1", "name": "screenshot.jpg", "kind": "image", "mime_type": "image/jpeg", "size": 245760},
            {"id": "att-2", "name": "spec.pdf", "kind": "document", "mime_type": "application/pdf", "size": 2621440}
          ],
          "answer": "已分析截图和文档。"
        }
        """
        let run = try JSONDecoder().decode(DesktopRunItem.self, from: Data(json.utf8))
        XCTAssertEqual(run.attachments?.count, 2)
        XCTAssertEqual(run.attachments?[0].isImage, true)
        XCTAssertEqual(run.attachments?[0].formattedSize, "240 KB")
        XCTAssertEqual(run.attachments?[1].kind, "document")
        XCTAssertEqual(run.attachments?[1].formattedSize, "2.5 MB")
    }
}
