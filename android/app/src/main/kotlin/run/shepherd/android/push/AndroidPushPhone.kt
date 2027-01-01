package run.shepherd.android.push

import android.annotation.SuppressLint
import android.app.Application
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Bundle
import androidx.compose.ui.graphics.toArgb
import androidx.core.app.NotificationChannelCompat
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import java.util.UUID
import org.unifiedpush.android.connector.UnifiedPush
import run.shepherd.android.MainActivity
import run.shepherd.android.R
import run.shepherd.android.ui.Palette

/** Push over the phone's Google services, which take a server's own key. That is why no Firebase account is needed. */
class AndroidPushPhone(private val app: Application) : PushPhone {
    private val notifications = NotificationManagerCompat.from(app)
    private val shown = app.getSystemService(NotificationManager::class.java)

    override val hasGoogleServices: Boolean
        get() =
            try {
                app.packageManager.getApplicationInfo(GOOGLE_SERVICES, 0).enabled
            } catch (_: PackageManager.NameNotFoundException) {
                false
            }

    override val canNotify: Boolean
        get() =
            notifications.areNotificationsEnabled() &&
                notifications.getNotificationChannelCompat(CHANNEL)?.importance != NotificationManagerCompat.IMPORTANCE_NONE

    override val language: String
        get() = if (app.resources.configuration.locales[0].language == "de") "de" else "en"

    override fun register(server: UUID, key: String): Boolean {
        // Always the built-in way, whatever other push services the phone has.
        UnifiedPush.saveDistributor(app, app.packageName)
        return try {
            UnifiedPush.register(app, server.toString(), vapid = key)
            true
        } catch (_: UnifiedPush.VapidNotValidException) {
            false
        }
    }

    override fun unregister(server: UUID) = UnifiedPush.unregister(app, server.toString())

    @SuppressLint("MissingPermission") // canNotify covers it.
    override fun show(server: UUID, note: PushNote) {
        if (!canNotify) return
        notifications.createNotificationChannel(
            NotificationChannelCompat.Builder(CHANNEL, NotificationManagerCompat.IMPORTANCE_HIGH)
                .setName(app.getString(R.string.android_push_channel))
                .build()
        )
        val session = note.session
        val group = session?.let { NoteTags.group(note.owner(server), it) }
        notifications.notify(
            NoteTags.note(server, note),
            NOTE,
            builder(server, note, group)
                .setContentText(note.body)
                .setStyle(NotificationCompat.BigTextStyle().bigText(note.body))
                .build(),
        )
        // Android bundles a session's notifications only under one of these. It makes no sound.
        if (group != null) notifications.notify(group, SUMMARY, builder(server, note, group).setGroupSummary(true).build())
    }

    private fun builder(server: UUID, note: PushNote, group: String?) =
        NotificationCompat.Builder(app, CHANNEL)
            .setSmallIcon(R.drawable.ic_notification)
            .setColor(Palette.Amber.toArgb())
            .setContentTitle(note.title)
            .setContentIntent(open(NoteTarget(server, note.session, note.instance)))
            .addExtras(Bundle().apply { putString(SENDER, server.toString()) })
            .setAutoCancel(true)
            .setGroup(group)
            .setGroupAlertBehavior(NotificationCompat.GROUP_ALERT_CHILDREN)

    private fun open(target: NoteTarget): PendingIntent {
        val intent = target.intent(Intent(app, MainActivity::class.java))
        return PendingIntent.getActivity(app, 0, intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    }

    override fun clear(owner: String, session: String) {
        val group = NoteTags.group(owner, session)
        clear { it.notification.group == group }
    }

    override fun clear(server: UUID) = clear { it.notification.extras.getString(SENDER) == server.toString() }

    private fun clear(matches: (android.service.notification.StatusBarNotification) -> Boolean) {
        for (note in shown.activeNotifications) if (matches(note)) shown.cancel(note.tag, note.id)
    }

    private companion object {
        const val GOOGLE_SERVICES = "com.google.android.gms"
        const val CHANNEL = "sessions"
        const val SENDER = "run.shepherd.android.server"
        const val NOTE = 1
        const val SUMMARY = 2
    }
}
