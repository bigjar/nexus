import SwiftUI

struct LoginView: View {
    @EnvironmentObject private var model: AppViewModel
    @Environment(\.colorScheme) private var scheme

    private enum Field: Hashable {
        case origin
        case username
        case password
    }

    @State private var isRegister = false
    @State private var origin = ""
    @State private var username = ""
    @State private var password = ""
    @State private var showPassword = false
    @FocusState private var focusedField: Field?

    private var canSubmit: Bool {
        !model.authBusy
            && !origin.trimmingCharacters(in: .whitespaces).isEmpty
            && !username.trimmingCharacters(in: .whitespaces).isEmpty
            && password.count >= 12
    }

    var body: some View {
        NavigationStack {
            ZStack {
                NexusTheme.background(scheme, skin: model.skin).ignoresSafeArea()

                ScrollView {
                    VStack(spacing: 24) {
                        VStack(spacing: 12) {
                            BrandMarkView(size: 68)
                                .shadow(color: .black.opacity(0.25), radius: 12, y: 6)

                            Text("NEXUS Mobile")
                                .font(.title2.weight(.bold))
                                .foregroundStyle(NexusTheme.textPrimary(scheme))

                            Text("登录与电脑端相同的自建中转账号，通过端到端加密远程派发任务、审批操作并查看结果。")
                                .font(.subheadline)
                                .foregroundStyle(NexusTheme.textMuted(scheme))
                                .multilineTextAlignment(.center)
                                .padding(.horizontal, 12)
                        }
                        .padding(.top, 24)

                        Picker("账号操作", selection: $isRegister) {
                            Text("已有账号").tag(false)
                            Text("注册新账号").tag(true)
                        }
                        .pickerStyle(.segmented)
                        .onChange(of: isRegister) { _, _ in
                            password = ""
                            model.authError = nil
                        }

                        VStack(spacing: 14) {
                            fieldBlock(title: "中转地址") {
                                TextField("https://relay.example.com", text: $origin)
                                    .focused($focusedField, equals: .origin)
                                    .textInputAutocapitalization(.never)
                                    .autocorrectionDisabled()
                                    .keyboardType(.URL)
                                    .textContentType(.URL)
                                    .submitLabel(.next)
                                    .onSubmit { focusedField = .username }
                            }

                            fieldBlock(title: "账号") {
                                TextField("3–48 位字母、数字、下划线或短横线", text: $username)
                                    .focused($focusedField, equals: .username)
                                    .textInputAutocapitalization(.never)
                                    .autocorrectionDisabled()
                                    .textContentType(.username)
                                    .submitLabel(.next)
                                    .onSubmit { focusedField = .password }
                            }

                            VStack(alignment: .leading, spacing: 6) {
                                fieldBlock(title: "密码") {
                                    HStack(spacing: 4) {
                                        Group {
                                            if showPassword {
                                                TextField("至少 12 个字符", text: $password)
                                            } else {
                                                SecureField("至少 12 个字符", text: $password)
                                            }
                                        }
                                        .focused($focusedField, equals: .password)
                                        .textInputAutocapitalization(.never)
                                        .autocorrectionDisabled()
                                        .textContentType(isRegister ? .newPassword : .password)
                                        .submitLabel(.go)
                                        .onSubmit {
                                            if canSubmit {
                                                submitAuth()
                                            }
                                        }

                                        Button {
                                            showPassword.toggle()
                                        } label: {
                                            Image(systemName: showPassword ? "eye.slash" : "eye")
                                                .foregroundStyle(NexusTheme.textMuted(scheme))
                                                .frame(minWidth: 44, minHeight: 44)
                                                .contentShape(Rectangle())
                                        }
                                        .buttonStyle(.plain)
                                        .padding(.vertical, -10)
                                        .padding(.trailing, -8)
                                        .accessibilityLabel(showPassword ? "隐藏密码" : "显示密码")
                                    }
                                }

                                HStack(spacing: 5) {
                                    if password.isEmpty {
                                        Text("密码需至少 12 位（用于本地派生端到端密钥）")
                                            .foregroundStyle(NexusTheme.textMuted(scheme))
                                    } else if password.count < 12 {
                                        Image(systemName: "info.circle")
                                            .foregroundStyle(NexusTheme.amber(scheme))
                                        Text("还需输入 \(12 - password.count) 位字符（当前 \(password.count)/12）")
                                            .foregroundStyle(NexusTheme.amber(scheme))
                                    } else {
                                        Image(systemName: "checkmark.circle.fill")
                                            .foregroundStyle(NexusTheme.green(scheme))
                                        Text("密码长度符合要求（\(password.count) 位）")
                                            .foregroundStyle(NexusTheme.green(scheme))
                                    }
                                }
                                .font(.caption2.monospacedDigit())
                                .padding(.horizontal, 2)
                            }
                        }
                        .padding(16)
                        .background(NexusTheme.panel(scheme, skin: model.skin), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 16, style: .continuous)
                                .strokeBorder(NexusTheme.border(scheme, skin: model.skin), lineWidth: 1)
                        )

                        if let error = model.authError {
                            HStack(alignment: .top, spacing: 8) {
                                Image(systemName: "exclamationmark.triangle.fill")
                                    .foregroundStyle(NexusTheme.danger(scheme))
                                Text(error)
                                    .font(.footnote)
                                    .foregroundStyle(NexusTheme.danger(scheme))
                                Spacer(minLength: 0)
                            }
                            .padding(12)
                            .background(NexusTheme.danger(scheme).opacity(0.12), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                        }

                        Button {
                            submitAuth()
                        } label: {
                            HStack(spacing: 10) {
                                if model.authBusy {
                                    ProgressView()
                                        .tint(.white)
                                }
                                Text(model.authBusy ? "正在派生密钥并连接…" : (isRegister ? "注册并登录" : "登录"))
                                    .font(.headline)
                            }
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 14)
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(NexusTheme.accent)
                        .disabled(!canSubmit)

                        VStack(alignment: .leading, spacing: 6) {
                            Label("端到端加密：密码仅在本地通过 PBKDF2 派生密钥，对话与审批全程 XChaCha20-Poly1305 加密。", systemImage: "lock.shield")
                            Label("请确保电脑端 NEXUS 已在「设置 → 远程主机」登录同账号并点击「一键开启手机远控」。", systemImage: "desktopcomputer")
                        }
                        .font(.caption)
                        .foregroundStyle(NexusTheme.textMuted(scheme))
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 4)
                    }
                    .padding(20)
                }
                .scrollDismissesKeyboard(.interactively)
            }
            .onAppear {
                if origin.isEmpty, !model.lastOrigin.isEmpty {
                    origin = model.lastOrigin
                }
                if username.isEmpty, !model.lastUsername.isEmpty {
                    username = model.lastUsername
                }
            }
        }
    }

    private func submitAuth() {
        focusedField = nil
        Task {
            await model.authenticate(
                register: isRegister,
                origin: origin,
                username: username,
                password: password
            )
            if model.session != nil {
                password = ""
            }
        }
    }

    @ViewBuilder
    private func fieldBlock<Content: View>(title: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(title)
                .font(.caption.weight(.medium))
                .foregroundStyle(NexusTheme.textMuted(scheme))
            content()
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
                .background(NexusTheme.raised(scheme, skin: model.skin), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        }
    }
}
