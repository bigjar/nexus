# NEXUS Mobile (iOS)

原生 SwiftUI iPhone 客户端，用于通过自建 `task-relay` 端到端加密通道远程控制电脑端 **NEXUS Workbench**。

## 核心能力

- **一键手机远控，去掉繁琐接单**：在电脑端「设置 → 远程主机」点击「一键开启手机远控」即可永久保持在线（默认自动识别电脑名、开放全部项目与工作区写入，重启自动恢复）。
- **完整电脑端镜像体验**（基于现有 `task-relay`，中转零改动，全程端到端加密）：
  - **同步真实项目与真实对话**：手机端直接显示电脑端全部项目及所有真实历史对话，电脑上聊到一半的对话在手机上点进去就能继续多轮聊；手机上聊的内容实时同步回电脑端窗口。
  - **即时发送 + 实时流式输出**：打字点发送立刻执行（无确认弹窗拦截），实时查看电脑端流式生成文本与工具执行步骤，运行中发送按钮切换为一键停止。
  - **全部项目自由切换与远程新建项目**：底部「项目」Tab 浏览电脑端全部项目与对话数，支持直接在电脑默认代码目录新建文件夹并注册项目（或导入电脑已有目录）。
  - **手机远程审批与回答提问**：内联查看文件 Diff / 路径审批卡或选择题/文本提问卡，一点即可恢复电脑端继续执行。
  - **本地通知与阅读体验**：切到后台后保留短暂轮询窗口，触发审批或回复完成时弹出系统本地通知并支持点击直达对话（无需付费开发者账号/APNs）；支持 Markdown 代码块横向滚动与一键复制、对话搜索、重命名与归档。
- **零第三方依赖 & 端到端加密**：
  - 密码仅在 iPhone 本地通过 `CommonCrypto` 的 PBKDF2-HMAC-SHA256（600,000 次迭代）派生认证值与设备密钥，不保存明文密码。
  - 登录令牌与派生密钥保存在 iOS Keychain（`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`）。
  - 所有设备宣告、任务指令、步骤、审批、问答与完整答复均使用标准 HChaCha20 + `CryptoKit.ChaChaPoly`（XChaCha20-Poly1305）端到端加密；中转服务器无须改动。

## 安装到你的 iPhone

> **不需要付费 Apple Developer 账号（\$99/年）**：使用普通免费 Apple ID（Personal Team）即可安装到真机，签名有效期 7 天，到期后在 Xcode 重新点一次运行即可续签（支持同 Wi-Fi 无线续签）。

1. **升级并启动电脑端 NEXUS**：
   - 重新编译桌面端二进制（使接单端支持远程审批、问答、步骤与停止），并在电脑端「设置 → 远程主机 → 跨电脑任务」登录账号、开启「在本机接单」。
2. **用 Xcode 打开工程**：
   ```sh
   open workbench/ios/NexusMobile/NexusMobile.xcodeproj
   ```
3. **配置签名**：
   - 在左侧选中 `NexusMobile` 工程 → `Signing & Capabilities`。
   - 勾选 `Automatically manage signing`，在 `Team` 选择你的 Apple ID（首次使用可在 Xcode → Settings → Accounts 中登录 Apple ID）。
   - 如果提示 Bundle Identifier 已被占用，将 `com.nexus.workbench.mobile` 改为你自己的唯一标识（例如 `com.yourname.nexus.mobile`）。
4. **连接 iPhone 并运行**：
   - 用数据线连接 iPhone，在 Xcode 顶部设备下拉菜单选中你的 iPhone，按 `Cmd + R` 编译安装。
   - 首次安装需在 iPhone 上信任开发者证书：**设置 → 通用 → VPN 与设备管理** → 信任你的 Apple ID；若未开启开发者模式，请在 **设置 → 隐私与安全性 → 开发者模式** 中开启。

## 命令行测试与构建

```sh
# 一键运行 Swift 单元测试、plist 校验与 iOS arm64 编译检查
workbench/ios/scripts/verify.sh

# 运行真实三端联调 E2E（Swift NexusCore <-> Node task-relay <-> Rust codex-workbench）
# 需先运行 workbench/scripts/build.sh 生成桌面内核
node workbench/ios/scripts/e2e-desktop-ios.cjs

# 验证 Xcode 工程 iOS arm64 编译（需 Xcode 已安装 iOS 平台组件）
cd workbench/ios/NexusMobile
xcodebuild -project NexusMobile.xcodeproj \
  -scheme NexusMobile \
  -sdk iphoneos \
  -destination 'generic/platform=iOS' \
  -configuration Debug \
  CODE_SIGNING_ALLOWED=NO build
```

## 目录结构

- `NexusCore/`：零依赖 Swift Package，实现 PBKDF2-HMAC-SHA256、HChaCha20 + XChaCha20-Poly1305、Relay 协议客户端、Keychain 会话存储和本地会话持久化。
- `NexusMobile/`：原生 SwiftUI iPhone App（iOS 17+），包含登录、设备发现、任务列表、对话、步骤时间线、审批/问答交互卡片、发送确认与设置界面。
