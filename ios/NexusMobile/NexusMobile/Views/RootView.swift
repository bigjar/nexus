import SwiftUI

struct RootView: View {
    @EnvironmentObject private var model: AppViewModel

    var body: some View {
        Group {
            if model.session == nil {
                LoginView()
            } else {
                MainWorkspaceView()
            }
        }
        .alert(
            "提示",
            isPresented: Binding(
                get: { model.statusBanner != nil },
                set: { if !$0 { model.statusBanner = nil } }
            )
        ) {
            Button("知道了", role: .cancel) { model.statusBanner = nil }
        } message: {
            Text(model.statusBanner ?? "")
        }
    }
}
