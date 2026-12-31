package run.shepherd.android.server

/** What the operator sees of the app. */
enum class AppPhase {
    Background,

    /** On the screen, but something else has the focus. */
    Visible,

    /** In use. */
    Active,
}
