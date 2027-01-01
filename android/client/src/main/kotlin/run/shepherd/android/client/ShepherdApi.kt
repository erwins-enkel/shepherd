package run.shepherd.android.client

import kotlinx.serialization.json.Json
import okhttp3.HttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import retrofit2.Retrofit
import retrofit2.converter.kotlinx.serialization.asConverterFactory
import retrofit2.converter.scalars.ScalarsConverterFactory
import run.shepherd.android.api.apis.DefaultApi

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
        .addConverterFactory(ShepherdJson.asConverterFactory("application/json".toMediaType()))
        .build()
        .create(DefaultApi::class.java)
