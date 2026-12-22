import NexusCore
import SwiftUI
import UserNotifications
#if canImport(UIKit)
import UIKit
#endif

struct SettingsView: View {
    var isSheet: Bool = false

    @EnvironmentObject private var model: AppViewModel
    @Environment(\.colorScheme) private var scheme
    @Environment(\.dismiss) private var dismiss
    @State private var confirmLogout = false

    var body: some View {
        NavigationStack {
            ZStack {
                NexusTheme.background(scheme, skin: model.skin).ignoresSafeArea()

                List {
                    Section("已连接的电脑") {
                        if model.authExpired {
                            VStack(alignment: .leading, spacing: 8) {
                                HStack(spacing: 8) {
                                    Image(systemName: "exclamationmark.triangle.fill")
                                        .foregroundStyle(NexusTheme.danger(scheme))
                                    Text("登录状态已过期")
                                        .font(.subheadline.weight(.semibold))
                                        .foregroundStyle(NexusTheme.danger(scheme))
                                }
                                Text(model.discoveryError ?? "中转账号令牌已失效，请重新登录以恢复同步。")
                                    .font(.caption)
                                    .foregroundStyle(NexusTheme.textMuted(scheme))
                            }
                            .padding(.vertical, 4)

                            Button {
                                if isSheet { dismiss() }
                                model.relogin()
                            } label: {
                                Label("重新登录", systemImage: "person.badge.key")
                            }
                            .tint(NexusTheme.accent(scheme))
                        } else if let device = model.discoveredDevice {
                            VStack(alignment: .leading, spacing: 8) {
                                HStack(spacing: 10) {
                                    Circle()
                                        .fill(NexusTheme.green(scheme))
                                        .frame(width: 9, height: 9)
                                    Text(device.target.device)
                                        .font(.headline)
                                    Spacer()
                                    Text(device.supports("remote_control") ? "完整远控" : "基础模式")
                                        .font(.caption.weight(.semibold))
                                        .padding(.horizontal, 8)
                                        .padding(.vertical, 3)
                                        .background(NexusTheme.green(scheme).opacity(0.18), in: Capsule())
                                        .foregroundStyle(NexusTheme.green(scheme))
                                }
                                LabeledContent("项目数", value: "\(model.remoteProjects.count)")
                                    .font(.subheadline)
                                LabeledContent("对话数", value: "\(model.desktopThreads.count)")
                                    .font(.subheadline)
                            }
                            .padding(.vertical, 4)

                            Button {
                                Task { await model.testConnection() }
                            } label: {
                                HStack {
                                    Label("测试连接并同步", systemImage: "antenna.radiowaves.left.and.right")
                                    Spacer()
                                    if model.pingBusy { ProgressView() }
                                }
                            }
                            .disabled(model.pingBusy)
                        } else {
                            VStack(alignment: .leading, spacing: 6) {
                                HStack(spacing: 8) {
                                    Circle().fill(NexusTheme.amber(scheme)).frame(width: 9, height: 9)
                                    Text("电脑端离线")
                                        .font(.subheadline.weight(.semibold))
                                }
                                Text(model.discoveryError ?? "请在电脑端 NEXUS「设置 → 远程主机」点击「一键开启手机远控」。")
                                    .font(.caption)
                                    .foregroundStyle(NexusTheme.textMuted(scheme))
                            }
                            .padding(.vertical, 4)

                            Button {
                                Task { await model.refreshAll(forcePing: true) }
                            } label: {
                                Label("重新连接", systemImage: "arrow.clockwise")
                            }
                        }

                        if let notice = model.pingNotice {
                            Text(notice)
                                .font(.caption)
                                .foregroundStyle(NexusTheme.textMuted(scheme))
                        }
                    }

                    if let session = model.session {
                        Section("中转账号") {
                            LabeledContent("账号", value: session.username)
                            LabeledContent("中转地址", value: session.origin)
                            LabeledContent("加密方式", value: "PBKDF2 + XChaCha20-Poly1305")
                        }
                    }

                    Section("外观与提醒") {
                        Picker("主题", selection: Binding(
                            get: { model.appearance },
                            set: { model.appearance = $0 }
                        )) {
                            ForEach(AppAppearance.allCases) { mode in
                                Text(mode.label).tag(mode)
                            }
                        }

                        Picker("动效皮肤", selection: Binding(
                            get: { model.skin },
                            set: { model.skin = $0 }
                        )) {
                            ForEach(AppSkin.allCases) { skin in
                                Text(skin.label).tag(skin)
                            }
                        }

                        NotificationPermissionRow(notifier: model.notifier)
                    }

                    Section {
                        Button(role: .destructive) {
                            confirmLogout = true
                        } label: {
                            HStack {
                                Spacer()
                                Text("退出登录").fontWeight(.semibold)
                                Spacer()
                            }
                        }
                    }
                }
                .scrollContentBackground(.hidden)
            }
            .navigationTitle("设置")
            .navigationBarTitleDisplayMode(isSheet ? .inline : .large)
            .toolbar {
                if isSheet {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("完成") { dismiss() }
                    }
                }
            }
            .confirmationDialog(
                "确认退出登录？",
                isPresented: $confirmLogout,
                titleVisibility: .visible
            ) {
                Button("确认退出", role: .destructive) {
                    Task { await model.logout() }
                }
                Button("取消", role: .cancel) {}
            }
        }
    }
}

private struct NotificationPermissionRow: View {
    @ObservedObject var notifier: LocalNotifier
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        HStack {
            Label("审批与回复提醒", systemImage: "bell.badge")
            Spacer()
            switch notifier.authorizationStatus {
            case .authorized, .provisional, .ephemeral:
                Text("已开启")
                    .font(.subheadline)
                    .foregroundStyle(NexusTheme.green(scheme))
            case .notDetermined:
                Button("开启") {
                    Task { await notifier.requestPermissionIfNeeded() }
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
            case .denied:
                Button("前往系统设置") {
                    #if canImport(UIKit)
                    if let url = URL(string: UIApplication.openSettingsURLString) {
                        UIApplication.shared.open(url)
                    }
                    #endif
                }
                .font(.caption.weight(.medium))
            @unknown default:
                Text("未知").foregroundStyle(NexusTheme.textMuted(scheme))
            }
        }
        .task {
            await notifier.refreshAuthorizationStatus()
        }
    }
}
