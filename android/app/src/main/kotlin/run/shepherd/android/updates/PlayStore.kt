package run.shepherd.android.updates

import android.content.Context
import android.os.Build
import com.google.android.play.core.appupdate.AppUpdateManagerFactory
import com.google.android.play.core.install.model.UpdateAvailability
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.suspendCancellableCoroutine

/** Google Play. Only asks; nothing is downloaded from here. */
class PlayStore(private val context: Context) : AppStore {
    override val installedFromIt: Boolean by lazy {
        val packages = context.packageManager
        val installer =
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) packages.getInstallSourceInfo(context.packageName).installingPackageName
            else @Suppress("DEPRECATION") packages.getInstallerPackageName(context.packageName)
        installer == "com.android.vending"
    }

    override suspend fun newer(): Int? = suspendCancellableCoroutine { waiting ->
        AppUpdateManagerFactory.create(context).appUpdateInfo.addOnCompleteListener { asked ->
            if (!asked.isSuccessful) return@addOnCompleteListener waiting.resumeWithException(AppStoreException("Google Play did not answer", asked.exception))
            when (val availability = asked.result.updateAvailability()) {
                UpdateAvailability.UPDATE_NOT_AVAILABLE -> waiting.resume(null)
                UpdateAvailability.UPDATE_AVAILABLE,
                UpdateAvailability.DEVELOPER_TRIGGERED_UPDATE_IN_PROGRESS -> waiting.resume(asked.result.availableVersionCode())
                else -> waiting.resumeWithException(AppStoreException("Google Play answered $availability"))
            }
        }
    }

    companion object {
        /** Opens in the Play app where there is one. */
        fun page(packageName: String) = "https://play.google.com/store/apps/details?id=$packageName"
    }
}
