import SwiftUI
import ShepherdAppCore
import ShepherdKit

struct IOSGhPermissionStrip: View {
    let sessionID: String
    @Environment(AppModel.self) private var app
    var body: some View {
        if let model = app.extension(IOSGhGrants.self), let request = model.requests[sessionID] {
            IOSGhPermissionStripContent(sessionID: sessionID, request: request, model: model)
        }
    }
}

/// The production content also renders with injected state in ImageRenderer fixtures.
struct IOSGhPermissionStripContent: View {
    let sessionID: String
    let request: Components.Schemas.GhPermissionRequest
    @Bindable var model: IOSGhGrants
    @State private var confirming: Components.Schemas.GhPermissionRequest?
    private var title: String { L.t("gh_request_banner_title", request.permission.rawValue) }
    private var disabled: Bool { model.busy.contains(sessionID) || !model.allowsWrites(sessionID) }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(verbatim: title).fontWeight(.semibold).foregroundStyle(SessionListStyle.amber)
            Text(verbatim: request.reason).lineLimit(2)
            ForEach(Array(request.files.prefix(3).enumerated()), id: \.offset) { _, file in
                Text(verbatim: file).font(.system(.caption, design: .monospaced))
                    .foregroundStyle(SessionListStyle.muted)
            }
            if request.files.count > 3 {
                Text(verbatim: L.t("gh_request_banner_more", String(request.files.count - 3)))
                    .foregroundStyle(SessionListStyle.muted)
            }
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 12) { buttons }
                VStack(alignment: .leading, spacing: 4) { buttons }
            }.buttonStyle(.plain).foregroundStyle(SessionListStyle.amber)
            if !model.allowsWrites(sessionID) {
                Text(verbatim: L.t("native_ios_actions_read_only")).foregroundStyle(SessionListStyle.muted)
            }
            if let error = model.errors[sessionID] {
                Text(verbatim: error).foregroundStyle(SessionListStyle.red).accessibilityIdentifier("gh-answer-error")
            }
        }
        .font(.subheadline)
        .fixedSize(horizontal: false, vertical: true)
        .padding(12).frame(maxWidth: .infinity, alignment: .leading)
        .foregroundStyle(SessionListStyle.ink)
        .background(SessionListStyle.amber.opacity(0.08))
        .overlay(alignment: .leading) { Rectangle().fill(SessionListStyle.amber).frame(width: 2) }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(title)
        .accessibilityHint(L.t("gh_grant_tip_allows_body"))
        .accessibilityIdentifier("gh-permission-strip")
        .confirmationDialog(L.t("gh_request_banner_title", confirming?.permission.rawValue ?? request.permission.rawValue),
            isPresented: Binding(get: { confirming != nil }, set: { if !$0 { confirming = nil } }), titleVisibility: .visible) {
                if let confirmed = confirming {
                    Button(L.t("gh_request_grant")) {
                        Task { await model.answer(sessionID: sessionID, requestID: confirmed.id, outcome: .granted) }
                    }.disabled(disabled)
                }
                Button(L.t("common_cancel"), role: .cancel) { confirming = nil }
            } message: { Text(verbatim: L.t("gh_grant_tip_allows_body")) }
    }

    @ViewBuilder private var buttons: some View {
        Button { confirming = request } label: {
            Text(verbatim: L.t("gh_request_grant")).fontWeight(.semibold)
                .padding(.horizontal, 12).frame(minHeight: 44)
                .overlay(RoundedRectangle(cornerRadius: 3).stroke(SessionListStyle.amber))
        }
        .accessibilityLabel(L.t("gh_request_grant"))
        .accessibilityHint(L.t("gh_grant_tip_allows_body"))
        .accessibilityIdentifier("gh-permission-grant")
        .disabled(disabled)
        Button {
            Task { await model.answer(sessionID: sessionID, requestID: request.id, outcome: .denied) }
        } label: {
            Text(verbatim: L.t("gh_request_deny")).padding(.horizontal, 12).frame(minHeight: 44)
        }
        .accessibilityLabel(L.t("gh_request_deny"))
        .accessibilityHint(L.t("native_ios_gh_deny_hint"))
        .accessibilityIdentifier("gh-permission-deny")
        .disabled(disabled)
    }
}

struct IOSGhGrantChips: View {
    let session: Session
    @Environment(AppModel.self) private var app
    var body: some View {
        if let model = app.extension(IOSGhGrants.self) {
            VStack(alignment: .leading, spacing: 4) {
                ForEach(session.ghGrants ?? [], id: \.permission) { grant in
                    IOSGhGrantChip(sessionID: session.id, grant: grant, model: model)
                }
                if model.requests[session.id] == nil, let error = model.errors[session.id] {
                    Text(verbatim: error).font(.caption).foregroundStyle(SessionListStyle.red)
                }
            }
        }
    }
}

struct IOSGhGrantChip: View {
    let sessionID: String
    let grant: Components.Schemas.GhGrant
    @Bindable var model: IOSGhGrants
    @State private var explaining = false
    private var permission: String { grant.permission.rawValue }
    private var title: String { L.t("gh_grant_tip_title", permission) }
    private var who: String {
        grant.grantedBy.hasPrefix("token:")
            ? L.t("gh_grant_by_token", String(grant.grantedBy.dropFirst(6))) : L.t("gh_grant_by_operator")
    }
    private var summary: String {
        let date = Date(timeIntervalSince1970: Double(grant.grantedAt) / 1000)
        return L.t("gh_grant_tip_summary", date.formatted(date: .abbreviated, time: .shortened), who)
    }

    var body: some View {
        Button { explaining = true } label: {
            Label(permission, systemImage: "key.horizontal")
                .font(.system(.caption, design: .monospaced)).padding(.horizontal, 8).padding(.vertical, 4)
                .background(SessionListStyle.amber.opacity(0.1), in: RoundedRectangle(cornerRadius: 4))
                .frame(minHeight: 44)
        }
        .buttonStyle(.plain).foregroundStyle(SessionListStyle.amber)
        .accessibilityLabel(L.t("gh_grant_badge_aria", permission))
        .accessibilityHint(L.t("gh_grant_revoke_action", permission))
        .accessibilityIdentifier("gh-grant-chip")
        .popover(isPresented: $explaining) {
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    Text(verbatim: title).font(.headline)
                    Text(verbatim: summary)
                    section("gh_grant_tip_allows", "gh_grant_tip_allows_body")
                    section("gh_grant_tip_revoke", "gh_grant_tip_revoke_body")
                    if !model.allowsWrites(sessionID) {
                        Text(verbatim: L.t("native_ios_actions_read_only")).foregroundStyle(SessionListStyle.muted)
                    }
                    if let error = model.errors[sessionID] {
                        Text(verbatim: error).foregroundStyle(SessionListStyle.red)
                    }
                    Button(L.t("gh_grant_revoke_action", permission), role: .destructive) {
                        Task { await model.revoke(sessionID: sessionID, permission: permission) }
                    }
                    .frame(minHeight: 44)
                    .disabled(!model.allowsWrites(sessionID) || model.busy.contains(sessionID))
                    .accessibilityHint(L.t("gh_grant_tip_revoke_body"))
                    .accessibilityIdentifier("gh-grant-revoke")
                    Button(L.t("common_close")) { explaining = false }.frame(minHeight: 44)
                }.padding().frame(maxWidth: 420, alignment: .leading)
            }
            .foregroundStyle(SessionListStyle.ink).background(SessionListStyle.background)
            .presentationCompactAdaptation(.sheet).presentationDetents([.medium, .large])
            .preferredColorScheme(.dark)
        }
    }

    private func section(_ heading: StaticString, _ body: StaticString) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(verbatim: L.t(heading)).fontWeight(.semibold)
            Text(verbatim: L.t(body))
        }
    }
}
