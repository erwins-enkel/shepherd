package run.shepherd.android.server

import java.io.IOException
import kotlin.time.Duration.Companion.seconds
import kotlinx.serialization.SerializationException
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.MultipartBody
import okhttp3.RequestBody.Companion.toRequestBody
import retrofit2.Response
import run.shepherd.android.api.apis.DefaultApi

/** The optional plugin that turns recordings into text on the server. */
class VoiceApi
internal constructor(
    private val api: DefaultApi,
    /** Built on [sendingOnce]. */
    private val uploads: DefaultApi,
    private val onSignInExpired: () -> Unit,
) {
    /** Whether the server can transcribe. Servers without the plugin aren't asked for its status. @throws ServerProblemException */
    suspend fun available(): Boolean {
        val plugins = body { api.listPlugins() }?.plugins ?: throw ServerProblemException(ServerProblem.NotShepherd)
        return plugins.any { it.id == "voice-whisper" } && body { api.getVoiceStatus() }?.available == true
    }

    /** Null for a 404. */
    private suspend fun <T> body(request: suspend () -> Response<T>): T? {
        val response = answer(request)
        if (response.code() == 404) return null
        if (response.code() == 401 && response.shepherdError() != null) onSignInExpired()
        return response.body()?.takeIf { response.isSuccessful } ?: throw ServerProblemException(ServerProblem.NotShepherd)
    }

    /** The text of a WAV of at most 60 seconds, or null when there is none for whatever reason. */
    suspend fun transcribe(wav: ByteArray, language: String): String? {
        val file = MultipartBody.Part.createFormData("file", "clip.wav", wav.toRequestBody("audio/wav".toMediaType()))
        val response =
            try {
                uploads.transcribeAudio(file, language)
            } catch (_: SerializationException) {
                return null
            } catch (_: IOException) {
                return null
            }
        if (response.code() == 401 && response.shepherdError() != null) onSignInExpired()
        return response.body()?.text?.trim()?.ifEmpty { null }
    }
}

/** For one recording of up to a minute. */
internal val TRANSCRIBE_LIMIT = 25.seconds
