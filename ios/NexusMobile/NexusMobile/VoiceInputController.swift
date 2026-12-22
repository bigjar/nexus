import AVFoundation
import Foundation
import Speech
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

/// Native iOS Speech-to-Text controller (`Speech` + `AVAudioEngine`, zero third-party deps).
/// Supports two modes:
/// 1. Hold-to-Talk (Doubao style): hold to record with live transcript + multi-bar audio levels,
///    release to flush the final words and auto-send, or slide up to cancel cleanly.
/// 2. Tap-to-Dictate: tap mic to stream live transcription into the draft without auto-sending.
@MainActor
final class VoiceInputController: ObservableObject {
    enum Mode: Equatable {
        case idle
        case dictation
        case holdToTalk
    }

    enum HoldToTalkResult: Equatable {
        case recognized(String)
        case empty
        case cancelled
    }

    static let waveformBarCount = 40

    @Published private(set) var mode: Mode = .idle
    @Published private(set) var isRecording = false
    @Published private(set) var isStarting = false
    @Published private(set) var isFinalizing = false
    @Published private(set) var audioLevel: Double = 0
    @Published private(set) var levelHistory: [Double] = Array(repeating: 0, count: waveformBarCount)
    @Published private(set) var liveTranscript: String = ""
    @Published var errorMessage: String?
    @Published private(set) var permissionDenied = false

    var isHoldToTalkActive: Bool {
        mode == .holdToTalk && (isStarting || isRecording || isFinalizing)
    }

    var isDictating: Bool {
        mode == .dictation && (isStarting || isRecording)
    }

    private let audioEngine = AVAudioEngine()
    private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
    private var recognitionTask: SFSpeechRecognitionTask?
    private var recognizer: SFSpeechRecognizer?
    private var sessionToken: UInt64 = 0
    private var baseDraft: String = ""
    private var onDraftUpdate: ((String) -> Void)?
    private var interruptionObserver: NSObjectProtocol?
    private var lastLevelUpdate: TimeInterval = 0
    private var finalizeContinuation: CheckedContinuation<Void, Never>?

    deinit {
        if let observer = interruptionObserver {
            NotificationCenter.default.removeObserver(observer)
        }
    }

    // MARK: - Tap-to-Dictate

    func toggle(existingDraft: String, onUpdate: @escaping (String) -> Void) {
        if isRecording || isStarting || isFinalizing {
            stop()
        } else {
            Task {
                await startDictation(existingDraft: existingDraft, onUpdate: onUpdate)
            }
        }
    }

    func clearError() {
        errorMessage = nil
        permissionDenied = false
    }

    func startDictation(existingDraft: String, onUpdate: @escaping (String) -> Void) async {
        guard !isRecording && !isStarting && !isFinalizing else { return }
        clearError()
        mode = .dictation
        isStarting = true
        liveTranscript = ""

        sessionToken &+= 1
        let token = sessionToken
        await startRecognition(token: token, targetMode: .dictation, existingDraft: existingDraft, onUpdate: onUpdate)
    }

    // MARK: - Hold-to-Talk (Doubao Style)

    func beginHoldToTalk(existingDraft: String) {
        if isRecording || isStarting || isFinalizing {
            stop(triggerHaptic: false)
        }
        clearError()
        mode = .holdToTalk
        isStarting = true
        isFinalizing = false
        liveTranscript = ""
        baseDraft = existingDraft
        audioLevel = 0.08
        levelHistory = Array(repeating: 0.05, count: Self.waveformBarCount)

        sessionToken &+= 1
        let token = sessionToken

        Task { [weak self] in
            guard let self else { return }
            await self.startRecognition(
                token: token,
                targetMode: .holdToTalk,
                existingDraft: existingDraft,
                onUpdate: nil
            )
        }
    }

    /// Cancels an active hold-to-talk session, discarding spoken text and preserving the prior draft.
    func cancelHoldToTalk(triggerHaptic: Bool = true) {
        let wasActive = isRecording || isStarting || isFinalizing || mode != .idle
        sessionToken &+= 1
        resumeFinalizeIfNeeded()
        teardownAudio(deactivateSession: wasActive)
        mode = .idle
        isStarting = false
        isRecording = false
        isFinalizing = false
        liveTranscript = ""
        audioLevel = 0
        levelHistory = Array(repeating: 0, count: Self.waveformBarCount)
        onDraftUpdate = nil
        if wasActive && triggerHaptic {
            haptic(.light)
        }
    }

    /// Ends audio capture on release, briefly flushes the final words from Apple Speech,
    /// and distinguishes recognized text, empty audio, and cancelled/interrupted sessions.
    func finishHoldToTalk() async -> HoldToTalkResult {
        guard mode == .holdToTalk else { return .cancelled }

        // Released before audio engine even started (e.g. accidental brief press or permission prompt).
        if isStarting && !isRecording {
            cancelHoldToTalk(triggerHaptic: false)
            return .cancelled
        }

        let token = sessionToken
        let base = baseDraft

        // Stop microphone capture immediately so the orange mic indicator turns off right away.
        if audioEngine.isRunning {
            audioEngine.stop()
        }
        audioEngine.inputNode.removeTap(onBus: 0)
        isRecording = false
        isFinalizing = true
        recognitionRequest?.endAudio()

        // Allow Apple Speech a brief window to deliver the final syllable(s).
        if recognitionTask != nil {
            let waitNs: UInt64 = liveTranscript.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                ? 720_000_000
                : 360_000_000

            await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
                self.finalizeContinuation = continuation
                Task { @MainActor [weak self] in
                    try? await Task.sleep(nanoseconds: waitNs)
                    guard let self, self.sessionToken == token else { return }
                    self.resumeFinalizeIfNeeded()
                }
            }
        }

        // If cancelled, interrupted, or superseded while finalizing, bail without false empty toast.
        guard token == sessionToken else { return .cancelled }

        let spoken = liveTranscript.trimmingCharacters(in: .whitespacesAndNewlines)

        sessionToken &+= 1
        teardownAudio(deactivateSession: true)
        mode = .idle
        isStarting = false
        isRecording = false
        isFinalizing = false
        liveTranscript = ""
        audioLevel = 0
        levelHistory = Array(repeating: 0, count: Self.waveformBarCount)
        onDraftUpdate = nil

        guard !spoken.isEmpty else { return .empty }
        return .recognized(Self.merge(base: base, spoken: spoken))
    }

    func stop(triggerHaptic: Bool = true) {
        let wasActive = isRecording || isStarting || isFinalizing || mode != .idle
        sessionToken &+= 1
        resumeFinalizeIfNeeded()
        teardownAudio(deactivateSession: wasActive)
        mode = .idle
        isStarting = false
        isRecording = false
        isFinalizing = false
        liveTranscript = ""
        audioLevel = 0
        levelHistory = Array(repeating: 0, count: Self.waveformBarCount)
        onDraftUpdate = nil
        if wasActive && triggerHaptic {
            haptic(.light)
        }
    }

    // MARK: - Core Speech Pipeline

    private func startRecognition(
        token: UInt64,
        targetMode: Mode,
        existingDraft: String,
        onUpdate: ((String) -> Void)?
    ) async {
        let authorized = await requestPermissions()
        guard token == sessionToken else {
            return
        }
        guard authorized else {
            mode = .idle
            isStarting = false
            return
        }

        guard let speechRecognizer = resolveRecognizer(), speechRecognizer.isAvailable else {
            mode = .idle
            isStarting = false
            errorMessage = "当前语音识别暂不可用，请检查网络或系统听写设置"
            return
        }

        // Clean up any leftover engine/task state before starting a fresh session.
        teardownAudio(deactivateSession: false)

        do {
            let audioSession = AVAudioSession.sharedInstance()
            try audioSession.setCategory(
                .record,
                mode: .measurement,
                options: [.duckOthers]
            )
            try audioSession.setActive(true, options: .notifyOthersOnDeactivation)

            guard token == sessionToken else {
                try? audioSession.setActive(false, options: .notifyOthersOnDeactivation)
                return
            }

            let request = SFSpeechAudioBufferRecognitionRequest()
            request.shouldReportPartialResults = true
            request.addsPunctuation = true
            request.taskHint = .dictation

            // Reset engine before re-reading hardware format to prevent AVAudioEngine format mismatch crashes
            // across Bluetooth/headphone route changes.
            audioEngine.reset()
            let inputNode = audioEngine.inputNode
            inputNode.removeTap(onBus: 0)
            let recordingFormat = inputNode.outputFormat(forBus: 0)
            guard recordingFormat.sampleRate > 0, recordingFormat.channelCount > 0 else {
                throw VoiceInputError.invalidAudioFormat
            }

            self.recognizer = speechRecognizer
            self.recognitionRequest = request
            self.baseDraft = existingDraft
            self.onDraftUpdate = onUpdate

            installInterruptionObserver()

            inputNode.installTap(onBus: 0, bufferSize: 1024, format: recordingFormat) { [weak self, weak request] buffer, _ in
                request?.append(buffer)
                let level = Self.normalizedLevel(from: buffer)
                Task { @MainActor [weak self] in
                    guard let self, self.sessionToken == token, self.isRecording else { return }
                    let now = ProcessInfo.processInfo.systemUptime
                    guard now - self.lastLevelUpdate >= 0.04 else { return }
                    self.lastLevelUpdate = now
                    // Responsive attack, smooth release for organic waveform motion.
                    let smoothed = level > self.audioLevel
                        ? (self.audioLevel * 0.28 + level * 0.72)
                        : (self.audioLevel * 0.52 + level * 0.48)
                    self.audioLevel = smoothed
                    var next = self.levelHistory
                    if next.count >= Self.waveformBarCount {
                        next.removeFirst()
                    }
                    next.append(smoothed)
                    self.levelHistory = next
                }
            }

            audioEngine.prepare()
            try audioEngine.start()

            guard token == sessionToken else {
                teardownAudio(deactivateSession: true)
                return
            }

            mode = targetMode
            isStarting = false
            isRecording = true
            audioLevel = 0.08
            if targetMode == .dictation {
                haptic(.medium)
            }

            recognitionTask = speechRecognizer.recognitionTask(with: request) { [weak self] result, error in
                Task { @MainActor [weak self] in
                    guard let self, self.sessionToken == token else { return }
                    if let result {
                        let spoken = result.bestTranscription.formattedString
                            .trimmingCharacters(in: .whitespacesAndNewlines)
                        if !spoken.isEmpty {
                            self.liveTranscript = spoken
                            if self.mode == .dictation {
                                let merged = Self.merge(base: self.baseDraft, spoken: spoken)
                                self.onDraftUpdate?(merged)
                            }
                        }
                        if result.isFinal {
                            if self.mode == .holdToTalk {
                                self.resumeFinalizeIfNeeded()
                            } else {
                                self.stop(triggerHaptic: false)
                            }
                            return
                        }
                    }
                    if let error {
                        let nsError = error as NSError
                        let isBenign = nsError.domain == "kAFAssistantErrorDomain"
                            && (nsError.code == 1110 || nsError.code == 203 || nsError.code == 216 || nsError.code == 1101)
                        if self.isFinalizing {
                            self.resumeFinalizeIfNeeded()
                            return
                        }
                        let wasRecording = self.isRecording
                        self.stop(triggerHaptic: false)
                        if wasRecording && !isBenign {
                            self.errorMessage = "语音识别已中断：\(error.localizedDescription)"
                        }
                    }
                }
            }
        } catch {
            teardownAudio(deactivateSession: true)
            mode = .idle
            isStarting = false
            isRecording = false
            isFinalizing = false
            errorMessage = "无法启动语音输入：\(error.localizedDescription)"
        }
    }

    // MARK: - Helpers

    private func resumeFinalizeIfNeeded() {
        guard let cont = finalizeContinuation else { return }
        finalizeContinuation = nil
        cont.resume()
    }

    private func teardownAudio(deactivateSession: Bool) {
        if audioEngine.isRunning {
            audioEngine.stop()
        }
        audioEngine.inputNode.removeTap(onBus: 0)
        recognitionRequest?.endAudio()
        recognitionRequest = nil
        recognitionTask?.cancel()
        recognitionTask = nil
        recognizer = nil
        if let observer = interruptionObserver {
            NotificationCenter.default.removeObserver(observer)
            interruptionObserver = nil
        }
        if deactivateSession {
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        }
    }

    private func installInterruptionObserver() {
        if let observer = interruptionObserver {
            NotificationCenter.default.removeObserver(observer)
        }
        interruptionObserver = NotificationCenter.default.addObserver(
            forName: AVAudioSession.interruptionNotification,
            object: AVAudioSession.sharedInstance(),
            queue: .main
        ) { [weak self] notification in
            guard let userInfo = notification.userInfo,
                  let rawType = userInfo[AVAudioSessionInterruptionTypeKey] as? UInt,
                  let type = AVAudioSession.InterruptionType(rawValue: rawType),
                  type == .began
            else { return }
            Task { @MainActor [weak self] in
                self?.stop(triggerHaptic: false)
            }
        }
    }

    private func requestPermissions() async -> Bool {
        let speechStatus: SFSpeechRecognizerAuthorizationStatus
        let currentSpeech = SFSpeechRecognizer.authorizationStatus()
        if currentSpeech == .notDetermined {
            speechStatus = await withCheckedContinuation { continuation in
                SFSpeechRecognizer.requestAuthorization { status in
                    continuation.resume(returning: status)
                }
            }
        } else {
            speechStatus = currentSpeech
        }

        guard speechStatus == .authorized else {
            permissionDenied = true
            errorMessage = "请在 iPhone「设置 → NEXUS」中开启「语音识别」权限"
            return false
        }

        let micGranted: Bool
        switch AVAudioApplication.shared.recordPermission {
        case .granted:
            micGranted = true
        case .undetermined:
            micGranted = await AVAudioApplication.requestRecordPermission()
        case .denied:
            micGranted = false
        @unknown default:
            micGranted = false
        }

        guard micGranted else {
            permissionDenied = true
            errorMessage = "请在 iPhone「设置 → NEXUS」中开启「麦克风」权限"
            return false
        }

        return true
    }

    private func resolveRecognizer() -> SFSpeechRecognizer? {
        if let current = SFSpeechRecognizer(locale: Locale.current), current.isAvailable {
            return current
        }
        if let zh = SFSpeechRecognizer(locale: Locale(identifier: "zh-CN")), zh.isAvailable {
            return zh
        }
        return SFSpeechRecognizer()
    }

    private static func merge(base: String, spoken: String) -> String {
        guard !base.isEmpty else { return spoken }
        guard !spoken.isEmpty else { return base }
        if let last = base.last, let first = spoken.first {
            if last.isWhitespace || last.isNewline {
                return base + spoken
            }
            if last.isASCII && (last.isLetter || last.isNumber)
                && first.isASCII && (first.isLetter || first.isNumber)
            {
                return base + " " + spoken
            }
        }
        return base + spoken
    }

    private nonisolated static func normalizedLevel(from buffer: AVAudioPCMBuffer) -> Double {
        guard let channelData = buffer.floatChannelData else { return 0 }
        let frameLength = Int(buffer.frameLength)
        guard frameLength > 0 else { return 0 }
        let samples = channelData[0]
        var sumSquares: Float = 0
        for i in 0..<frameLength {
            let sample = samples[i]
            sumSquares += sample * sample
        }
        let rms = sqrt(sumSquares / Float(frameLength))
        // Convert to decibels and map [-52 dB, -8 dB] -> [0, 1].
        let db = 20 * log10(max(rms, 0.00001))
        let clamped = max(-52.0, min(-8.0, Double(db)))
        return (clamped + 52.0) / 44.0
    }

    private func haptic(_ style: UIImpactFeedbackGenerator.FeedbackStyle) {
        #if canImport(UIKit)
        UIImpactFeedbackGenerator(style: style).impactOccurred()
        #endif
    }

    private enum VoiceInputError: LocalizedError {
        case invalidAudioFormat

        var errorDescription: String? {
            switch self {
            case .invalidAudioFormat:
                return "麦克风音频格式不可用"
            }
        }
    }
}
