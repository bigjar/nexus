import NexusCore
import SwiftUI

struct ProjectPickerSheet: View {
    let selectedProjectId: String
    let onSelect: (RemoteProject) -> Void

    @EnvironmentObject private var model: AppViewModel
    @Environment(\.colorScheme) private var scheme
    @Environment(\.dismiss) private var dismiss

    @State private var showCreateSheet = false
    @State private var managingFoldersProject: RemoteProject?

    private var canManageFolders: Bool {
        model.discoveredDevice?.supports("project_folders") == true
    }

    var body: some View {
        NavigationStack {
            ZStack {
                NexusTheme.background(scheme, skin: model.skin).ignoresSafeArea()

                List {
                    if model.discoveredDevice?.supports("create_project") == true {
                        Section {
                            Button {
                                showCreateSheet = true
                            } label: {
                                HStack(spacing: 10) {
                                    Image(systemName: "folder.badge.plus")
                                        .font(.title3)
                                        .foregroundStyle(NexusTheme.accent(scheme))
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text("在电脑端新建项目")
                                            .font(.subheadline.weight(.semibold))
                                            .foregroundStyle(NexusTheme.textPrimary(scheme))
                                        Text("自动新建目录或导入电脑已有目录")
                                            .font(.caption)
                                            .foregroundStyle(NexusTheme.textMuted(scheme))
                                    }
                                    Spacer()
                                    Image(systemName: "chevron.right")
                                        .font(.caption.weight(.semibold))
                                        .foregroundStyle(NexusTheme.textMuted(scheme))
                                }
                            }
                            .listRowBackground(NexusTheme.panel(scheme, skin: model.skin))
                        }
                    }

                    Section("选择项目") {
                        ForEach(model.remoteProjects) { project in
                            HStack(alignment: .center, spacing: 8) {
                                Button {
                                    onSelect(project)
                                    dismiss()
                                } label: {
                                    HStack(alignment: .top, spacing: 10) {
                                        Image(systemName: selectedProjectId == project.id ? "checkmark.circle.fill" : "folder")
                                            .foregroundStyle(selectedProjectId == project.id ? NexusTheme.accent(scheme) : NexusTheme.textMuted(scheme))
                                            .padding(.top, 2)
                                        VStack(alignment: .leading, spacing: 2) {
                                            Text(project.name)
                                                .font(.body.weight(.semibold))
                                                .foregroundStyle(NexusTheme.textPrimary(scheme))
                                            if !project.primaryPath.isEmpty {
                                                Text(project.primaryPath)
                                                    .font(.caption2.monospaced())
                                                    .foregroundStyle(NexusTheme.textMuted(scheme))
                                                    .lineLimit(2)
                                            }
                                        }
                                        Spacer(minLength: 0)
                                    }
                                    .frame(minHeight: 44, alignment: .leading)
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)

                                if canManageFolders || project.additionalFolderCount > 0 {
                                    Button {
                                        managingFoldersProject = project
                                    } label: {
                                        Image(systemName: "folder.badge.gearshape")
                                            .font(.subheadline)
                                            .foregroundStyle(NexusTheme.textMuted(scheme))
                                            .frame(minWidth: 44, minHeight: 44)
                                            .contentShape(Rectangle())
                                    }
                                    .buttonStyle(.plain)
                                    .accessibilityLabel("管理「\(project.name)」的项目目录")
                                }
                            }
                            .listRowBackground(NexusTheme.panel(scheme, skin: model.skin))
                        }
                    }
                }
                .scrollContentBackground(.hidden)
                .refreshable {
                    await model.refreshProjects()
                }
            }
            .navigationTitle("选择项目")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("关闭") { dismiss() }
                }
            }
            .sheet(isPresented: $showCreateSheet) {
                CreateProjectSheet { created in
                    onSelect(created)
                    dismiss()
                }
            }
            .sheet(item: $managingFoldersProject) { project in
                ProjectFoldersSheet(project: project)
            }
        }
    }
}

private struct ProjectSourceFolder: Equatable, Identifiable {
    var id: String { path }
    let path: String
    let isNew: Bool
}

private func validateRemoteFolderPath(_ raw: String) -> String? {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }
    let validPrefix = trimmed.hasPrefix("/")
        || trimmed == "~"
        || trimmed.hasPrefix("~/")
        || (trimmed.count >= 3
            && trimmed.dropFirst().first == ":"
            && (trimmed.dropFirst(2).first == "\\" || trimmed.dropFirst(2).first == "/"))
    if !validPrefix {
        return "请输入以 / 或 ~/ 开头的电脑目录路径"
    }
    if trimmed.contains("..") {
        return "路径中不能包含 .."
    }
    return nil
}

private func normalizeRemoteFolderInput(_ raw: String) -> String {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed == "/" || trimmed == "~" { return trimmed }
    var normalized = trimmed
    while normalized.count > 1 && normalized.hasSuffix("/") {
        normalized.removeLast()
    }
    return normalized
}

private func folderBasename(_ raw: String) -> String {
    let trimmed = raw.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    if trimmed.isEmpty { return "/" }
    return trimmed.split(separator: "/").last.map(String.init) ?? raw
}

private func abbreviateHomePath(_ raw: String, home: String?) -> String {
    if let home, !home.isEmpty, raw.hasPrefix(home) {
        let suffix = raw.dropFirst(home.count)
        return suffix.isEmpty ? "~" : "~\(suffix)"
    }
    return raw
}

struct CreateProjectSheet: View {
    var onCreated: ((RemoteProject) -> Void)? = nil

    @EnvironmentObject private var model: AppViewModel
    @Environment(\.colorScheme) private var scheme
    @Environment(\.dismiss) private var dismiss

    @State private var name = ""
    @State private var nameEdited = false
    @State private var sources: [ProjectSourceFolder] = []
    @State private var showManualInput = false
    @State private var manualPath = ""
    @State private var showFolderBrowser = false
    @State private var showNewFolderSheet = false
    @State private var homePath: String?
    @State private var reviewed = false
    @State private var selectedPermission: PermissionMode = .workspaceWrite
    @State private var confirmFullAccess = false
    @State private var busy = false
    @State private var errorMessage: String?

    private var supportsBrowse: Bool {
        model.discoveredDevice?.supports("browse_dirs") == true
    }

    private var supportsMultiFolder: Bool {
        model.discoveredDevice?.supports("project_folders") == true
    }

    private var maxFolders: Int {
        supportsMultiFolder ? 12 : 1
    }

    private var remainingSlots: Int {
        max(0, maxFolders - sources.count)
    }

    private var hasNewFolder: Bool {
        sources.contains(where: { $0.isNew })
    }

    private var trimmedName: String {
        name.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var nameValidationHint: String? {
        if trimmedName.isEmpty { return nil }
        if trimmedName.count > 80 {
            return "项目名称不能超过 80 个字符"
        }
        return nil
    }

    private var trimmedManualPath: String {
        normalizeRemoteFolderInput(manualPath)
    }

    private var manualPathValidationHint: String? {
        validateRemoteFolderPath(trimmedManualPath)
    }

    private var canAddManualPath: Bool {
        !trimmedManualPath.isEmpty
            && manualPathValidationHint == nil
            && !sources.contains(where: { $0.path == trimmedManualPath })
            && remainingSlots > 0
            && !busy
    }

    private var canSubmit: Bool {
        !trimmedName.isEmpty
            && nameValidationHint == nil
            && !sources.isEmpty
            && !busy
            && (sources.count == 1 || reviewed)
    }

    var body: some View {
        NavigationStack {
            ZStack {
                NexusTheme.background(scheme, skin: model.skin).ignoresSafeArea()

                Form {
                    // Section 1: Project Name
                    Section {
                        HStack(spacing: 10) {
                            Image(systemName: "folder.fill")
                                .foregroundStyle(NexusTheme.accent(scheme))
                            TextField("项目名称", text: Binding(
                                get: { name },
                                set: { next in
                                    name = next
                                    nameEdited = !next.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                                }
                            ))
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .submitLabel(.done)
                        }
                        .listRowBackground(NexusTheme.panel(scheme, skin: model.skin))
                    } header: {
                        Text("项目名称")
                    } footer: {
                        if let hint = nameValidationHint {
                            Text(hint).foregroundStyle(NexusTheme.danger(scheme))
                        }
                    }

                    // Section 2: Unified Source Folders
                    Section {
                        if sources.isEmpty {
                            HStack(spacing: 10) {
                                Image(systemName: "folder.badge.questionmark")
                                    .foregroundStyle(NexusTheme.textMuted(scheme))
                                Text("尚未添加文件夹，可从电脑选择或新建文件夹")
                                    .font(.footnote)
                                    .foregroundStyle(NexusTheme.textMuted(scheme))
                            }
                            .listRowBackground(NexusTheme.panel(scheme, skin: model.skin))
                        } else {
                            ForEach(Array(sources.enumerated()), id: \.element.id) { index, item in
                                HStack(spacing: 10) {
                                    Image(systemName: index == 0 ? "folder.fill" : "folder")
                                        .foregroundStyle(index == 0 ? NexusTheme.accent(scheme) : NexusTheme.amber(scheme))
                                    VStack(alignment: .leading, spacing: 2) {
                                        HStack(spacing: 6) {
                                            Text(folderBasename(item.path))
                                                .font(.subheadline.weight(.semibold))
                                                .foregroundStyle(NexusTheme.textPrimary(scheme))
                                                .lineLimit(1)
                                            if item.isNew {
                                                Text("新建")
                                                    .font(.caption2.weight(.semibold))
                                                    .padding(.horizontal, 5)
                                                    .padding(.vertical, 1)
                                                    .background(NexusTheme.green(scheme).opacity(0.16), in: Capsule())
                                                    .foregroundStyle(NexusTheme.green(scheme))
                                            }
                                            if sources.count > 1 && index == 0 {
                                                Text("主目录")
                                                    .font(.caption2.weight(.semibold))
                                                    .padding(.horizontal, 6)
                                                    .padding(.vertical, 1)
                                                    .background(NexusTheme.accent(scheme).opacity(0.16), in: Capsule())
                                                    .foregroundStyle(NexusTheme.accent(scheme))
                                            }
                                        }
                                        Text(abbreviateHomePath(item.path, home: homePath))
                                            .font(.caption2.monospaced())
                                            .foregroundStyle(NexusTheme.textMuted(scheme))
                                            .lineLimit(1)
                                            .truncationMode(.head)
                                    }
                                    Spacer(minLength: 4)
                                    if sources.count > 1 && index > 0 {
                                        Button("设为主") {
                                            setPrimarySource(item.path)
                                        }
                                        .font(.caption2.weight(.medium))
                                        .buttonStyle(.bordered)
                                        .controlSize(.mini)
                                        .disabled(busy)
                                    }
                                    Button {
                                        removeSource(item.path)
                                    } label: {
                                        Image(systemName: "xmark.circle.fill")
                                            .foregroundStyle(NexusTheme.textMuted(scheme))
                                            .frame(minWidth: 44, minHeight: 44)
                                            .contentShape(Rectangle())
                                    }
                                    .buttonStyle(.plain)
                                    .padding(.vertical, -8)
                                    .padding(.trailing, -8)
                                    .disabled(busy)
                                    .accessibilityLabel("移除文件夹 \(folderBasename(item.path))")
                                }
                                .listRowBackground(NexusTheme.panel(scheme, skin: model.skin))
                            }
                        }

                        if remainingSlots > 0 {
                            if supportsBrowse {
                                Button {
                                    showFolderBrowser = true
                                } label: {
                                    HStack(spacing: 8) {
                                        Image(systemName: "folder.badge.plus")
                                            .foregroundStyle(NexusTheme.accent)
                                        Text(sources.isEmpty ? "添加电脑文件夹" : "继续添加电脑文件夹")
                                            .font(.subheadline.weight(.medium))
                                            .foregroundStyle(NexusTheme.accent)
                                        Spacer()
                                        Image(systemName: "chevron.right")
                                            .font(.caption2.weight(.semibold))
                                            .foregroundStyle(NexusTheme.textMuted(scheme))
                                    }
                                }
                                .disabled(busy)
                                .listRowBackground(NexusTheme.panel(scheme))
                            }

                            if !hasNewFolder {
                                Button {
                                    showNewFolderSheet = true
                                } label: {
                                    HStack(spacing: 8) {
                                        Image(systemName: "plus.rectangle.on.folder")
                                            .foregroundStyle(NexusTheme.textPrimary(scheme))
                                        Text("新建文件夹并加入")
                                            .font(.subheadline)
                                            .foregroundStyle(NexusTheme.textPrimary(scheme))
                                        Spacer()
                                        Image(systemName: "chevron.right")
                                            .font(.caption2.weight(.semibold))
                                            .foregroundStyle(NexusTheme.textMuted(scheme))
                                    }
                                }
                                .disabled(busy)
                                .listRowBackground(NexusTheme.panel(scheme))
                            }

                            Button {
                                withAnimation(.easeInOut(duration: 0.16)) {
                                    showManualInput.toggle()
                                }
                            } label: {
                                HStack(spacing: 8) {
                                    Image(systemName: "keyboard")
                                        .foregroundStyle(NexusTheme.textMuted(scheme))
                                    Text("手动输入路径")
                                        .font(.subheadline)
                                        .foregroundStyle(NexusTheme.textMuted(scheme))
                                    Spacer()
                                    Image(systemName: showManualInput ? "chevron.up" : "chevron.down")
                                        .font(.caption2.weight(.semibold))
                                        .foregroundStyle(NexusTheme.textMuted(scheme))
                                }
                            }
                            .disabled(busy)
                            .listRowBackground(NexusTheme.panel(scheme))

                            if showManualInput || !supportsBrowse {
                                HStack(spacing: 8) {
                                    TextField("~/Documents/code/my-app", text: $manualPath)
                                        .font(.footnote.monospaced())
                                        .textInputAutocapitalization(.never)
                                        .autocorrectionDisabled()
                                    Button("添加") {
                                        addSource(path: trimmedManualPath, isNew: false)
                                        manualPath = ""
                                    }
                                    .font(.caption.weight(.semibold))
                                    .buttonStyle(.bordered)
                                    .controlSize(.small)
                                    .disabled(!canAddManualPath)
                                }
                                .listRowBackground(NexusTheme.panel(scheme))
                            }
                        }
                    } header: {
                        Text(sources.isEmpty ? "源文件夹" : "源文件夹（\(sources.count)/\(maxFolders)）")
                    } footer: {
                        if let hint = manualPathValidationHint {
                            Text(hint).foregroundStyle(NexusTheme.danger)
                        } else if sources.count > 1 {
                            Text("主目录（第 1 个）提供 AGENTS、技能、环境和 Git；其余目录提供文件读写与检索。")
                        } else {
                            Text(supportsMultiFolder
                                ? "支持添加多个电脑文件夹（最多 12 个），也可直接新建一个文件夹。"
                                : "选择一个电脑文件夹或新建文件夹作为项目目录。")
                        }
                    }

                    // Section 3: Multi-folder review confirmation
                    if sources.count > 1 {
                        Section {
                            Toggle(isOn: $reviewed) {
                                Text("已核对以上 \(sources.count) 个目录并允许项目读取和修改")
                                    .font(.footnote)
                            }
                            .tint(NexusTheme.accent)
                            .disabled(busy)
                            .listRowBackground(NexusTheme.panel(scheme))
                        }
                    }

                    // Section 4: Default Permission
                    Section("默认权限") {
                        permissionPickerRow
                            .listRowBackground(NexusTheme.panel(scheme))
                    }

                    if let errorMessage {
                        Section {
                            Label(errorMessage, systemImage: "exclamationmark.triangle.fill")
                                .font(.footnote)
                                .foregroundStyle(NexusTheme.danger)
                                .listRowBackground(NexusTheme.panel(scheme))
                        }
                    }

                    // Section 5: Submit
                    Section {
                        Button {
                            Task { await submit() }
                        } label: {
                            HStack(spacing: 8) {
                                Spacer()
                                if busy { ProgressView() }
                                Text(busy
                                    ? "正在创建…"
                                    : (sources.count > 1
                                        ? "创建项目（\(sources.count) 个目录）"
                                        : "创建项目"))
                                    .font(.headline)
                                Spacer()
                            }
                        }
                        .disabled(!canSubmit)
                        .listRowBackground(NexusTheme.panel(scheme))
                    }
                }
                .scrollContentBackground(.hidden)
            }
            .navigationTitle("创建项目")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("取消") { dismiss() }.disabled(busy)
                }
            }
            .sheet(isPresented: $showFolderBrowser) {
                RemoteDirectoryPickerSheet(
                    initialPath: sources.last?.path ?? model.discoveredDevice?.defaultRoot,
                    title: "选择电脑文件夹",
                    confirmPrefix: "添加",
                    excludedPaths: Set(sources.map(\.path)),
                    maxSelect: remainingSlots
                ) { chosenPaths, chosenHome in
                    if let chosenHome { homePath = chosenHome }
                    for chosen in chosenPaths {
                        addSource(path: chosen, isNew: false)
                    }
                }
            }
            .sheet(isPresented: $showNewFolderSheet) {
                NewRemoteFolderSheet(
                    defaultName: trimmedName,
                    defaultParent: model.discoveredDevice?.defaultRoot ?? "",
                    homePath: homePath
                ) { newFolderPath, chosenHome in
                    if let chosenHome { homePath = chosenHome }
                    addSource(path: newFolderPath, isNew: true)
                }
            }
            .alert("开启完全访问？", isPresented: $confirmFullAccess) {
                Button("取消", role: .cancel) {}
                Button("确认开启", role: .destructive) {
                    selectedPermission = .fullAccess
                }
            } message: {
                Text("完全访问允许 AI 读写本机文件并运行任意命令，批准后将保存为该项目的默认权限。")
            }
        }
    }

    // MARK: - Shared Permission Selector

    private var permissionPickerRow: some View {
        HStack(spacing: 6) {
            ForEach(PermissionMode.allCases, id: \.rawValue) { perm in
                let selected = selectedPermission == perm
                let tint: Color = perm == .fullAccess ? NexusTheme.danger(scheme) : (perm == .workspaceWrite ? NexusTheme.accent(scheme) : NexusTheme.textPrimary(scheme))
                Button {
                    if perm == .fullAccess && selectedPermission != .fullAccess {
                        confirmFullAccess = true
                    } else {
                        selectedPermission = perm
                    }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: perm.systemImage)
                            .font(.caption2)
                        Text(perm.displayName)
                            .font(.caption.weight(selected ? .semibold : .medium))
                            .lineLimit(1)
                            .minimumScaleFactor(0.85)
                    }
                    .frame(maxWidth: .infinity, minHeight: 36)
                    .padding(.vertical, 4)
                    .background(
                        selected ? tint.opacity(0.16) : NexusTheme.raised(scheme, skin: model.skin).opacity(0.7),
                        in: RoundedRectangle(cornerRadius: 9, style: .continuous)
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 9, style: .continuous)
                            .strokeBorder(selected ? tint : Color.clear, lineWidth: 1)
                    )
                    .foregroundStyle(selected ? tint : NexusTheme.textMuted(scheme))
                }
                .buttonStyle(.plain)
            }
        }
    }

    // MARK: - Folder List Mutations

    private func addSource(path raw: String, isNew: Bool) {
        let normalized = normalizeRemoteFolderInput(raw)
        guard !normalized.isEmpty,
              validateRemoteFolderPath(normalized) == nil,
              !sources.contains(where: { $0.path == normalized }),
              sources.count < maxFolders else { return }
        sources.append(ProjectSourceFolder(path: normalized, isNew: isNew))
        if !nameEdited && sources.count == 1 {
            name = folderBasename(normalized)
        }
        reviewed = false
        errorMessage = nil
    }

    private func removeSource(_ path: String) {
        sources.removeAll { $0.path == path }
        if !nameEdited {
            name = sources.first.map { folderBasename($0.path) } ?? ""
        }
        reviewed = false
        errorMessage = nil
    }

    private func setPrimarySource(_ path: String) {
        guard let idx = sources.firstIndex(where: { $0.path == path }), idx > 0 else { return }
        let moved = sources.remove(at: idx)
        sources.insert(moved, at: 0)
        if !nameEdited {
            name = folderBasename(moved.path)
        }
        reviewed = false
    }

    // MARK: - Submit

    private func submit() async {
        guard canSubmit, let primary = sources.first else { return }
        busy = true
        errorMessage = nil
        defer { busy = false }
        do {
            let newFolder = sources.first(where: { $0.isNew })
            let allPaths = sources.map(\.path)
            let project = try await model.createRemoteProject(
                name: trimmedName,
                path: newFolder?.path ?? primary.path,
                createDir: newFolder != nil,
                folders: allPaths.count > 1 ? allPaths : nil,
                primaryPath: primary.path,
                reviewed: allPaths.count > 1 ? reviewed : false,
                permissionMode: selectedPermission,
                fullAccessApproved: selectedPermission == .fullAccess
            )
            dismiss()
            onCreated?(project)
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}

private struct NewRemoteFolderSheet: View {
    let defaultName: String
    let defaultParent: String
    let homePath: String?
    let onConfirmed: (String, String?) -> Void

    @EnvironmentObject private var model: AppViewModel
    @Environment(\.colorScheme) private var scheme
    @Environment(\.dismiss) private var dismiss

    @State private var folderName = ""
    @State private var parentPath = ""
    @State private var resolvedHome: String?
    @State private var showParentPicker = false
    @State private var showManualParentInput = false
    @State private var initialized = false
    @FocusState private var focused: Bool

    private var supportsBrowse: Bool {
        model.discoveredDevice?.supports("browse_dirs") == true
    }

    private var trimmedFolderName: String {
        folderName.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var validationHint: String? {
        if trimmedFolderName.isEmpty { return nil }
        if trimmedFolderName.contains("/") || trimmedFolderName.contains("\\") || trimmedFolderName == "." || trimmedFolderName == ".." {
            return "文件夹名不能包含 / 或 \\"
        }
        if trimmedFolderName.count > 80 {
            return "文件夹名不能超过 80 个字符"
        }
        return nil
    }

    private var effectiveParent: String {
        let candidate = !parentPath.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? parentPath
            : defaultParent
        return normalizeRemoteFolderInput(candidate)
    }

    private var parentValidationHint: String? {
        validateRemoteFolderPath(effectiveParent)
    }

    private var previewPath: String {
        let p = effectiveParent
        guard !p.isEmpty else { return trimmedFolderName }
        guard !trimmedFolderName.isEmpty else { return p }
        return p == "/" ? "/\(trimmedFolderName)" : "\(p)/\(trimmedFolderName)"
    }

    private var canConfirm: Bool {
        !trimmedFolderName.isEmpty
            && validationHint == nil
            && !effectiveParent.isEmpty
            && parentValidationHint == nil
    }

    var body: some View {
        NavigationStack {
            ZStack {
                NexusTheme.background(scheme, skin: model.skin).ignoresSafeArea()

                Form {
                    Section {
                        TextField("例如 my-app", text: $folderName)
                            .focused($focused)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .submitLabel(.done)
                            .listRowBackground(NexusTheme.panel(scheme, skin: model.skin))
                    } header: {
                        Text("新文件夹名称")
                    } footer: {
                        if let hint = validationHint {
                            Text(hint).foregroundStyle(NexusTheme.danger(scheme))
                        } else {
                            Text("创建项目时将在电脑上自动创建此空文件夹。")
                        }
                    }

                    Section {
                        HStack(spacing: 10) {
                            Image(systemName: "folder.fill")
                                .foregroundStyle(NexusTheme.accent(scheme))
                            VStack(alignment: .leading, spacing: 2) {
                                Text(abbreviateHomePath(effectiveParent.isEmpty ? "请指定上级目录路径" : effectiveParent, home: resolvedHome ?? homePath))
                                    .font(.footnote.monospaced())
                                    .foregroundStyle(effectiveParent.isEmpty ? NexusTheme.amber(scheme) : NexusTheme.textPrimary(scheme))
                                    .lineLimit(2)
                                if !trimmedFolderName.isEmpty && validationHint == nil && !effectiveParent.isEmpty && parentValidationHint == nil {
                                    Text("将创建：\(abbreviateHomePath(previewPath, home: resolvedHome ?? homePath))")
                                        .font(.caption2.monospaced())
                                        .foregroundStyle(NexusTheme.textMuted(scheme))
                                        .lineLimit(2)
                                }
                            }
                            Spacer(minLength: 4)
                            if supportsBrowse {
                                Button("更换") {
                                    focused = false
                                    showParentPicker = true
                                }
                                .font(.caption.weight(.semibold))
                                .buttonStyle(.bordered)
                                .controlSize(.small)
                            }
                        }
                        .listRowBackground(NexusTheme.panel(scheme, skin: model.skin))

                        if !supportsBrowse || effectiveParent.isEmpty || showManualParentInput {
                            TextField("输入上级目录，例如 ~/Documents/code", text: $parentPath)
                                .font(.footnote.monospaced())
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                                .submitLabel(.done)
                                .listRowBackground(NexusTheme.panel(scheme, skin: model.skin))
                        } else {
                            Button {
                                withAnimation(.easeInOut(duration: 0.16)) {
                                    showManualParentInput = true
                                }
                            } label: {
                                Label("手动输入上级目录", systemImage: "keyboard")
                                    .font(.caption)
                                    .foregroundStyle(NexusTheme.textMuted(scheme))
                            }
                            .listRowBackground(NexusTheme.panel(scheme, skin: model.skin))
                        }
                    } header: {
                        Text("建在哪个目录下")
                    } footer: {
                        if let hint = parentValidationHint {
                            Text(hint).foregroundStyle(NexusTheme.danger(scheme))
                        } else if effectiveParent.isEmpty {
                            Text("未检测到默认目录，请浏览选择或手动输入以 / 或 ~/ 开头的电脑路径。")
                        }
                    }

                    Section {
                        Button {
                            onConfirmed(previewPath, resolvedHome ?? homePath)
                            dismiss()
                        } label: {
                            HStack {
                                Spacer()
                                Text("加入源文件夹")
                                    .font(.headline)
                                Spacer()
                            }
                        }
                        .disabled(!canConfirm)
                        .listRowBackground(NexusTheme.panel(scheme, skin: model.skin))
                    }
                }
                .scrollContentBackground(.hidden)
            }
            .navigationTitle("新建文件夹")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("取消") { dismiss() }
                }
            }
            .onAppear {
                guard !initialized else { return }
                initialized = true
                if folderName.isEmpty && !defaultName.isEmpty {
                    folderName = defaultName
                }
                parentPath = defaultParent
                resolvedHome = homePath
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) {
                    focused = true
                }
            }
            .sheet(isPresented: $showParentPicker) {
                RemoteDirectoryPickerSheet(
                    initialPath: effectiveParent.isEmpty ? nil : effectiveParent,
                    title: "选择上级目录",
                    confirmPrefix: "建在",
                    excludedPaths: [],
                    maxSelect: 1
                ) { chosen, chosenHome in
                    if let first = chosen.first { parentPath = first }
                    if let chosenHome { resolvedHome = chosenHome }
                }
            }
        }
    }
}

struct ProjectFoldersSheet: View {
    let project: RemoteProject

    @EnvironmentObject private var model: AppViewModel
    @Environment(\.colorScheme) private var scheme
    @Environment(\.dismiss) private var dismiss

    @State private var paths: [String] = []
    @State private var primaryPath: String = ""
    @State private var manualPath = ""
    @State private var reviewed = false
    @State private var showBrowser = false
    @State private var homePath: String?
    @State private var busy = false
    @State private var errorMessage: String?
    @State private var initialized = false

    private var canEdit: Bool {
        model.discoveredDevice?.supports("project_folders") == true
    }

    private var supportsBrowse: Bool {
        model.discoveredDevice?.supports("browse_dirs") == true
    }

    private var trimmedManualPath: String {
        normalizeRemoteFolderInput(manualPath)
    }

    private var manualHint: String? {
        validateRemoteFolderPath(trimmedManualPath)
    }

    private var canAddManual: Bool {
        !trimmedManualPath.isEmpty
            && manualHint == nil
            && !paths.contains(trimmedManualPath)
            && paths.count < 12
            && !busy
    }

    private var hasChanges: Bool {
        paths != project.allFolderPaths || primaryPath != project.primaryPath
    }

    private var canSave: Bool {
        canEdit && hasChanges && reviewed && !paths.isEmpty && !busy
    }

    var body: some View {
        NavigationStack {
            ZStack {
                NexusTheme.background(scheme, skin: model.skin).ignoresSafeArea()

                Form {
                    Section {
                        Text("主目录提供 AGENTS、技能、环境和 Git；附加目录仅提供文件读写和检索，所有工作树共享附加目录。")
                            .font(.footnote)
                            .foregroundStyle(NexusTheme.textMuted(scheme))
                    }

                    Section("项目目录（\(paths.count)/12）") {
                        ForEach(paths, id: \.self) { folder in
                            let isPrimary = folder == primaryPath
                            HStack(spacing: 10) {
                                Image(systemName: isPrimary ? "folder.fill" : "folder")
                                    .foregroundStyle(isPrimary ? NexusTheme.accent(scheme) : NexusTheme.amber(scheme))
                                VStack(alignment: .leading, spacing: 2) {
                                    HStack(spacing: 6) {
                                        Text(folderBasename(folder))
                                            .font(.subheadline.weight(.semibold))
                                            .foregroundStyle(NexusTheme.textPrimary(scheme))
                                            .lineLimit(1)
                                        if isPrimary {
                                            Text("主目录")
                                                .font(.caption2.weight(.semibold))
                                                .padding(.horizontal, 6)
                                                .padding(.vertical, 2)
                                                .background(NexusTheme.accent(scheme).opacity(0.16), in: Capsule())
                                                .foregroundStyle(NexusTheme.accent(scheme))
                                        }
                                    }
                                    Text(abbreviateHomePath(folder, home: homePath))
                                        .font(.caption2.monospaced())
                                        .foregroundStyle(NexusTheme.textMuted(scheme))
                                        .lineLimit(2)
                                }
                                Spacer(minLength: 4)
                                if canEdit {
                                    if !isPrimary {
                                        Button("设为主") {
                                            primaryPath = folder
                                            reviewed = false
                                        }
                                        .font(.caption2.weight(.medium))
                                        .buttonStyle(.bordered)
                                        .controlSize(.mini)
                                        .disabled(busy)
                                    }
                                    if paths.count > 1 {
                                        Button {
                                            removeFolder(folder)
                                        } label: {
                                            Image(systemName: "xmark.circle.fill")
                                                .foregroundStyle(NexusTheme.textMuted(scheme))
                                                .frame(minWidth: 44, minHeight: 44)
                                                .contentShape(Rectangle())
                                        }
                                        .buttonStyle(.plain)
                                        .padding(.vertical, -8)
                                        .padding(.trailing, -8)
                                        .disabled(busy)
                                        .accessibilityLabel("移除目录 \(folderBasename(folder))")
                                    }
                                }
                            }
                            .listRowBackground(NexusTheme.panel(scheme, skin: model.skin))
                        }
                    }

                    if canEdit && paths.count < 12 {
                        Section {
                            if supportsBrowse {
                                Button {
                                    showBrowser = true
                                } label: {
                                    Label("从电脑浏览添加目录", systemImage: "folder.badge.plus")
                                        .font(.subheadline.weight(.medium))
                                }
                                .disabled(busy)
                                .listRowBackground(NexusTheme.panel(scheme, skin: model.skin))
                            }

                            HStack(spacing: 8) {
                                TextField("~/code/extra-dir", text: $manualPath)
                                    .font(.footnote.monospaced())
                                    .textInputAutocapitalization(.never)
                                    .autocorrectionDisabled()
                                Button("添加") {
                                    addFolder(trimmedManualPath)
                                    manualPath = ""
                                }
                                .font(.caption.weight(.semibold))
                                .buttonStyle(.bordered)
                                .controlSize(.small)
                                .disabled(!canAddManual)
                            }
                            .listRowBackground(NexusTheme.panel(scheme, skin: model.skin))
                        } header: {
                            Text("添加目录")
                        } footer: {
                            if let manualHint {
                                Text(manualHint).foregroundStyle(NexusTheme.danger(scheme))
                            }
                        }
                    } else if !canEdit {
                        Section {
                            Text("当前电脑端版本仅支持查看目录；升级电脑端后可在手机上直接增删目录或切换主目录。")
                                .font(.footnote)
                                .foregroundStyle(NexusTheme.textMuted(scheme))
                        }
                    }

                    if canEdit {
                        Section {
                            Toggle(isOn: $reviewed) {
                                Text("已核对目录和项目读写范围")
                                    .font(.footnote)
                            }
                            .tint(NexusTheme.accent)
                            .disabled(busy || !hasChanges)
                            .listRowBackground(NexusTheme.panel(scheme, skin: model.skin))
                        } footer: {
                            if primaryPath != project.primaryPath {
                                Text("更换主目录后，建议新建对话以加载新主目录的 AGENTS、技能与 Git 环境。")
                            }
                        }

                        if let errorMessage {
                            Section {
                                Label(errorMessage, systemImage: "exclamationmark.triangle.fill")
                                    .font(.footnote)
                                    .foregroundStyle(NexusTheme.danger(scheme))
                            }
                        }

                        Section {
                            Button {
                                Task { await save() }
                            } label: {
                                HStack(spacing: 8) {
                                    Spacer()
                                    if busy { ProgressView() }
                                    Text(busy ? "正在保存…" : "保存项目目录")
                                        .font(.headline)
                                    Spacer()
                                }
                            }
                            .disabled(!canSave)
                            .listRowBackground(NexusTheme.panel(scheme, skin: model.skin))
                        }
                    }
                }
                .scrollContentBackground(.hidden)
            }
            .navigationTitle("\(project.name) · 目录")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("关闭") { dismiss() }.disabled(busy)
                }
            }
            .onAppear {
                guard !initialized else { return }
                initialized = true
                paths = project.allFolderPaths
                primaryPath = project.primaryPath
                if primaryPath.isEmpty, let first = paths.first {
                    primaryPath = first
                }
            }
            .sheet(isPresented: $showBrowser) {
                RemoteDirectoryPickerSheet(
                    initialPath: primaryPath.isEmpty ? model.discoveredDevice?.defaultRoot : primaryPath,
                    title: "添加项目目录",
                    confirmPrefix: "添加",
                    excludedPaths: Set(paths),
                    maxSelect: max(1, 12 - paths.count)
                ) { chosenPaths, chosenHome in
                    if let chosenHome { homePath = chosenHome }
                    for chosen in chosenPaths {
                        addFolder(chosen)
                    }
                }
            }
        }
    }

    private func addFolder(_ raw: String) {
        let normalized = normalizeRemoteFolderInput(raw)
        guard !normalized.isEmpty,
              validateRemoteFolderPath(normalized) == nil,
              !paths.contains(normalized),
              paths.count < 12 else { return }
        paths.append(normalized)
        reviewed = false
        errorMessage = nil
    }

    private func removeFolder(_ folder: String) {
        guard paths.count > 1 else { return }
        paths.removeAll { $0 == folder }
        if primaryPath == folder {
            primaryPath = paths.first ?? ""
        }
        reviewed = false
        errorMessage = nil
    }

    private func save() async {
        guard canSave else { return }
        busy = true
        errorMessage = nil
        defer { busy = false }
        do {
            _ = try await model.updateRemoteProjectFolders(
                projectId: project.id,
                folders: paths,
                primaryPath: primaryPath,
                reviewed: reviewed
            )
            dismiss()
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}

private struct RemoteDirectoryPickerSheet: View {
    let initialPath: String?
    let title: String
    var confirmPrefix: String = "添加"
    var excludedPaths: Set<String> = []
    var maxSelect: Int = 12
    let onPicked: ([String], String?) -> Void

    @EnvironmentObject private var model: AppViewModel
    @Environment(\.colorScheme) private var scheme
    @Environment(\.dismiss) private var dismiss

    @State private var listing: RemoteDirListing?
    @State private var loading = false
    @State private var errorMessage: String?
    @State private var dirFilter = ""
    @State private var showHiddenDirs = false
    @State private var pickedPaths: [String] = []
    @State private var loadTask: Task<Void, Never>?
    @State private var loadGeneration: UInt64 = 0

    private var multiSelect: Bool { maxSelect > 1 }

    private var filteredEntries: [RemoteDirEntry] {
        guard let entries = listing?.entries else { return [] }
        let q = dirFilter.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !q.isEmpty else { return entries }
        return entries.filter { $0.name.lowercased().contains(q) }
    }

    var body: some View {
        NavigationStack {
            ZStack {
                NexusTheme.background(scheme, skin: model.skin).ignoresSafeArea()

                VStack(spacing: 0) {
                    if let shortcuts = listing?.shortcuts, !shortcuts.isEmpty {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 8) {
                                ForEach(shortcuts) { sc in
                                    let active = listing?.currentPath == sc.path
                                    Button {
                                        dirFilter = ""
                                        triggerLoad(path: sc.path)
                                    } label: {
                                        HStack(spacing: 5) {
                                            Image(systemName: sc.systemImage).font(.caption)
                                            Text(sc.label).font(.caption.weight(.medium))
                                        }
                                        .padding(.horizontal, 10)
                                        .padding(.vertical, 6)
                                        .background(active ? NexusTheme.accent(scheme).opacity(0.2) : NexusTheme.panel(scheme, skin: model.skin), in: Capsule())
                                        .overlay(Capsule().strokeBorder(active ? NexusTheme.accent(scheme) : NexusTheme.border(scheme, skin: model.skin), lineWidth: 0.8))
                                        .foregroundStyle(active ? NexusTheme.accent(scheme) : NexusTheme.textPrimary(scheme))
                                    }
                                    .buttonStyle(.plain)
                                }
                            }
                            .padding(.horizontal, 16)
                            .padding(.vertical, 8)
                        }
                    }

                    VStack(spacing: 6) {
                        HStack(spacing: 8) {
                            if let parent = listing?.parentPath {
                                Button {
                                    dirFilter = ""
                                    triggerLoad(path: parent)
                                } label: {
                                    Label("上一级", systemImage: "chevron.left")
                                        .font(.caption.weight(.semibold))
                                }
                                .buttonStyle(.bordered)
                                .controlSize(.small)
                                .disabled(loading)
                            }
                            Text(abbreviateHomePath(listing?.currentPath ?? "正在加载…", home: listing?.homePath))
                                .font(.caption.monospaced())
                                .foregroundStyle(NexusTheme.textMuted(scheme))
                                .lineLimit(1)
                                .truncationMode(.head)
                            Spacer(minLength: 4)
                            Button {
                                showHiddenDirs.toggle()
                                triggerLoad(path: listing?.currentPath)
                            } label: {
                                Image(systemName: showHiddenDirs ? "eye" : "eye.slash")
                                    .font(.caption)
                                    .foregroundStyle(showHiddenDirs ? NexusTheme.accent(scheme) : NexusTheme.textMuted(scheme))
                                    .frame(minWidth: 44, minHeight: 44)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .padding(.vertical, -8)
                            .padding(.trailing, -8)
                            .accessibilityLabel(showHiddenDirs ? "隐藏点目录" : "显示隐藏目录")
                        }

                        if (listing?.entries.count ?? 0) > 6 || !dirFilter.isEmpty {
                            HStack(spacing: 6) {
                                Image(systemName: "magnifyingglass")
                                    .font(.caption)
                                    .foregroundStyle(NexusTheme.textMuted(scheme))
                                TextField("筛选当前文件夹…", text: $dirFilter)
                                    .font(.footnote)
                                    .textInputAutocapitalization(.never)
                                    .autocorrectionDisabled()
                                if !dirFilter.isEmpty {
                                    Button {
                                        dirFilter = ""
                                    } label: {
                                        Image(systemName: "xmark.circle.fill")
                                            .font(.caption)
                                            .foregroundStyle(NexusTheme.textMuted(scheme))
                                            .frame(minWidth: 44, minHeight: 44)
                                            .contentShape(Rectangle())
                                    }
                                    .buttonStyle(.plain)
                                    .padding(.vertical, -10)
                                    .padding(.trailing, -10)
                                    .accessibilityLabel("清除筛选")
                                }
                            }
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .background(NexusTheme.panel(scheme, skin: model.skin), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.bottom, 6)

                    if loading && listing == nil {
                        ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
                    } else if let errorMessage {
                        VStack(spacing: 10) {
                            Text(errorMessage)
                                .font(.footnote)
                                .foregroundStyle(NexusTheme.danger(scheme))
                                .multilineTextAlignment(.center)
                                .padding(.horizontal, 24)
                            Button("重试") { triggerLoad(path: listing?.currentPath ?? initialPath) }
                                .buttonStyle(.bordered)
                        }
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                    } else if filteredEntries.isEmpty {
                        VStack(spacing: 8) {
                            Image(systemName: "folder")
                                .font(.title2)
                                .foregroundStyle(NexusTheme.textMuted(scheme))
                            Text(dirFilter.isEmpty ? "当前目录下没有子文件夹" : "没有匹配“\(dirFilter)”的文件夹")
                                .font(.footnote)
                                .foregroundStyle(NexusTheme.textMuted(scheme))
                        }
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                    } else {
                        List {
                            ForEach(filteredEntries) { entry in
                                let alreadyExcluded = excludedPaths.contains(entry.path)
                                let isPicked = pickedPaths.contains(entry.path)
                                HStack(spacing: 8) {
                                    Button {
                                        dirFilter = ""
                                        triggerLoad(path: entry.path)
                                    } label: {
                                        HStack(spacing: 10) {
                                            Image(systemName: entry.hasGit ? "chevron.left.forwardslash.chevron.right" : "folder.fill")
                                                .foregroundStyle(entry.hasGit ? NexusTheme.accent(scheme) : NexusTheme.amber(scheme))
                                                .frame(width: 20)
                                            VStack(alignment: .leading, spacing: 2) {
                                                Text(entry.name)
                                                    .foregroundStyle(NexusTheme.textPrimary(scheme))
                                                    .lineLimit(1)
                                                if entry.hasGit || entry.alreadyProject {
                                                    HStack(spacing: 6) {
                                                        if entry.hasGit {
                                                            Text("Git")
                                                                .font(.caption2.weight(.medium))
                                                                .padding(.horizontal, 5)
                                                                .padding(.vertical, 1)
                                                                .background(NexusTheme.accent(scheme).opacity(0.14), in: Capsule())
                                                                .foregroundStyle(NexusTheme.accent(scheme))
                                                        }
                                                        if entry.alreadyProject {
                                                            Text("已有项目")
                                                                .font(.caption2.weight(.medium))
                                                                .padding(.horizontal, 5)
                                                                .padding(.vertical, 1)
                                                                .background(NexusTheme.green(scheme).opacity(0.16), in: Capsule())
                                                                .foregroundStyle(NexusTheme.green(scheme))
                                                        }
                                                    }
                                                }
                                            }
                                            Spacer()
                                            Image(systemName: "chevron.right")
                                                .font(.caption2)
                                                .foregroundStyle(NexusTheme.textMuted(scheme))
                                        }
                                        .contentShape(Rectangle())
                                    }
                                    .buttonStyle(.plain)

                                    if multiSelect {
                                        Button {
                                            togglePick(entry.path)
                                        } label: {
                                            if alreadyExcluded {
                                                Text("已加")
                                                    .font(.caption.weight(.medium))
                                            } else {
                                                Label(isPicked ? "已选" : "选择", systemImage: isPicked ? "checkmark" : "plus")
                                                    .font(.caption.weight(.semibold))
                                            }
                                        }
                                        .buttonStyle(.bordered)
                                        .controlSize(.small)
                                        .tint(alreadyExcluded ? NexusTheme.textMuted(scheme) : (isPicked ? NexusTheme.green(scheme) : NexusTheme.accent(scheme)))
                                        .disabled(alreadyExcluded || (!isPicked && pickedPaths.count >= maxSelect))
                                    }
                                }
                                .listRowBackground(NexusTheme.panel(scheme, skin: model.skin))
                            }

                            if listing?.truncated == true {
                                Text("仅显示前 200 个文件夹，可使用筛选定位")
                                    .font(.caption)
                                    .foregroundStyle(NexusTheme.textMuted(scheme))
                                    .listRowBackground(Color.clear)
                            }
                        }
                        .listStyle(.insetGrouped)
                        .scrollContentBackground(.hidden)
                        .overlay(alignment: .topTrailing) {
                            if loading {
                                ProgressView().padding(10)
                            }
                        }
                    }

                    if let listing {
                        let currentExcluded = excludedPaths.contains(listing.currentPath)
                        let currentPicked = pickedPaths.contains(listing.currentPath)
                        HStack(spacing: 8) {
                            if multiSelect && !pickedPaths.isEmpty {
                                Button {
                                    togglePick(listing.currentPath)
                                } label: {
                                    Label(currentPicked ? "取消当前" : "加当前", systemImage: currentPicked ? "minus.circle" : "plus.circle")
                                        .font(.caption.weight(.semibold))
                                        .padding(.horizontal, 10)
                                        .padding(.vertical, 12)
                                        .background(NexusTheme.raised(scheme), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                                        .foregroundStyle(currentPicked ? NexusTheme.danger : NexusTheme.textPrimary(scheme))
                                }
                                .buttonStyle(.plain)
                                .disabled(currentExcluded || (!currentPicked && pickedPaths.count >= maxSelect))

                                Button {
                                    onPicked(pickedPaths, listing.homePath)
                                    dismiss()
                                } label: {
                                    HStack {
                                        Spacer()
                                        Text("完成添加（\(pickedPaths.count) 个文件夹）")
                                            .font(.subheadline.weight(.semibold))
                                            .lineLimit(1)
                                        Spacer()
                                    }
                                    .padding(.vertical, 12)
                                    .foregroundStyle(.white)
                                    .background(NexusTheme.accent, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                                }
                                .buttonStyle(.plain)
                            } else {
                                Button {
                                    onPicked([listing.currentPath], listing.homePath)
                                    dismiss()
                                } label: {
                                    HStack {
                                        Spacer()
                                        Text(currentExcluded
                                            ? "「\(listing.currentName)」已在列表中"
                                            : "\(confirmPrefix)「\(listing.currentName)」")
                                            .font(.subheadline.weight(.semibold))
                                            .lineLimit(1)
                                        Spacer()
                                    }
                                    .padding(.vertical, 12)
                                    .foregroundStyle(.white)
                                    .background(
                                        currentExcluded ? NexusTheme.accent.opacity(0.45) : NexusTheme.accent,
                                        in: RoundedRectangle(cornerRadius: 14, style: .continuous)
                                    )
                                }
                                .buttonStyle(.plain)
                                .disabled(currentExcluded)
                            }
                        }
                        .padding(.horizontal, 16)
                        .padding(.vertical, 10)
                        .background(NexusTheme.panel(scheme))
                        .overlay(alignment: .top) { Divider() }
                    }
                }
            }
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("取消") { dismiss() }
                }
            }
            .onAppear {
                if listing == nil && !loading {
                    triggerLoad(path: initialPath)
                }
            }
            .onDisappear {
                loadTask?.cancel()
                loadTask = nil
            }
        }
    }

    private func togglePick(_ path: String) {
        guard !excludedPaths.contains(path) else { return }
        if let idx = pickedPaths.firstIndex(of: path) {
            pickedPaths.remove(at: idx)
        } else if pickedPaths.count < maxSelect {
            pickedPaths.append(path)
        }
    }

    private func triggerLoad(path: String?) {
        loadTask?.cancel()
        loadGeneration &+= 1
        let gen = loadGeneration
        loadTask = Task {
            await load(path: path, generation: gen)
        }
    }

    private func load(path: String?, generation: UInt64) async {
        loading = true
        errorMessage = nil
        do {
            let result = try await model.listRemoteDirs(path: path, showHidden: showHiddenDirs)
            guard !Task.isCancelled, generation == loadGeneration else { return }
            listing = result
            loading = false
        } catch is CancellationError {
            // Ignore view/task cancellation when superseded or dismissing sheet.
        } catch {
            guard !Task.isCancelled, generation == loadGeneration else { return }
            errorMessage = error.localizedDescription
            loading = false
        }
    }
}
