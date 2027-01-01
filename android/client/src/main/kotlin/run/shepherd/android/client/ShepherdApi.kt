package run.shepherd.android.client

import java.lang.reflect.Type
import kotlinx.serialization.json.Json
import okhttp3.HttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.ResponseBody
import retrofit2.Converter
import retrofit2.Retrofit
import retrofit2.converter.kotlinx.serialization.asConverterFactory
import retrofit2.converter.scalars.ScalarsConverterFactory
import run.shepherd.android.api.apis.DefaultApi
import run.shepherd.android.api.models.UpNextCachedSnapshot

/**
 * How the app reads and writes the server's JSON. A newer server may send fields this app doesn't
 * know. Optional request fields left at their default are not sent, because the server treats an
 * explicit null as "clear this value".
 */
val ShepherdJson = Json {
    ignoreUnknownKeys = true
    encodeDefaults = false
}

/** The generated API for one server. */
fun shepherdApi(baseUrl: HttpUrl, http: OkHttpClient): DefaultApi =
    Retrofit.Builder()
        .baseUrl(baseUrl)
        .client(http)
        // Text parts of a form go out as they are; as JSON they would carry quotes.
        .addConverterFactory(ScalarsConverterFactory.create())
        .addConverterFactory(GeneratedClientFixes)
        .addConverterFactory(ShepherdJson.asConverterFactory("application/json".toMediaType()))
        .build()
        .create(DefaultApi::class.java)

/** What the generated client gets wrong. */
private object GeneratedClientFixes : Converter.Factory() {
    /** The server answers a plain `null` while it has no recommendations yet. The type can't say that, so such an answer has no body. */
    override fun responseBodyConverter(
        type: Type,
        annotations: Array<out Annotation>,
        retrofit: Retrofit,
    ): Converter<ResponseBody, *>? {
        if (type != UpNextCachedSnapshot::class.java) return null
        return Converter<ResponseBody, UpNextCachedSnapshot?> { body ->
            ShepherdJson.decodeFromString<UpNextCachedSnapshot?>(body.string())
        }
    }

    /** Retrofit would send the constant's name, `_1`. */
    override fun stringConverter(
        type: Type,
        annotations: Array<out Annotation>,
        retrofit: Retrofit,
    ): Converter<*, String>? =
        when (type) {
            DefaultApi.PeekPeekUpNext::class.java -> Converter<DefaultApi.PeekPeekUpNext, String> { it.value }
            DefaultApi.RequeueLeaderPatchEpicRun::class.java ->
                Converter<DefaultApi.RequeueLeaderPatchEpicRun, String> { it.value }
            DefaultApi.NoSupersedePatchEpicRun::class.java ->
                Converter<DefaultApi.NoSupersedePatchEpicRun, String> { it.value }
            else -> null
        }
}
