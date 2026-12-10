import ShepherdAppCore
import SwiftUI

/// A child whose session ended while its PR is still open (#4254, the web's `archived-review`
/// row): the issue, then the PR link and "Session ended · PR open". The whole row opens the PR;
/// a URL that is not http(s) leaves it as plain text.
struct IOSEpicArchivedReviewRow: View {
    let review: IOSEpicPolicy.ArchivedReview

    var body: some View {
        if let url = review.url {
            Link(destination: url) { content(linked: true) }
        } else {
            content(linked: false)
        }
    }

    private func content(linked: Bool) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(verbatim: "#\(review.issue) \(review.title)").foregroundStyle(SessionListStyle.ink)
                .sessionFont().fixedSize(horizontal: false, vertical: true)
            // Side by side while it fits; stacked at large text sizes.
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 8) { meta(linked: linked) }
                VStack(alignment: .leading, spacing: 2) { meta(linked: linked) }
            }
            .sessionFont(label: true)
        }
        .padding(.horizontal, 12).padding(.vertical, 6)
        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
        .contentShape(Rectangle())
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: "#\(review.issue) \(review.title), "
            + L.t("epic_archived_review_status")))
        .accessibilityHint(linked ? Text(verbatim: L.t("native_ios_epic_open_pr", String(review.number))) : Text(verbatim: ""))
        .accessibilityIdentifier("epic-archived-review-\(review.issue)")
    }

    @ViewBuilder private func meta(linked: Bool) -> some View {
        Label(L.t("native_ios_epic_open_pr", String(review.number)),
              systemImage: linked ? "arrow.up.right.square" : "arrow.triangle.pull")
            .foregroundStyle(linked ? SessionListStyle.amber : SessionListStyle.muted)
        Text(verbatim: L.t("epic_archived_review_status")).foregroundStyle(SessionListStyle.muted)
    }
}
