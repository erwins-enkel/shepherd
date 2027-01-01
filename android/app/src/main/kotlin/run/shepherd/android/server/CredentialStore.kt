package run.shepherd.android.server

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.security.GeneralSecurityException
import java.security.KeyStore
import java.security.ProviderException
import java.util.UUID
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import kotlinx.serialization.Serializable
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json

/** An access token and the id that revokes it. The token is never printed. */
@Serializable
data class StoredCredential(val token: String, val tokenId: String) {
    override fun toString() = "StoredCredential($tokenId)"
}

/** Where the access token of each server profile lives. Every method may throw [StorageException]. */
interface CredentialStore {
    /** Null only when nothing is stored. Something stored that can't be read throws. */
    fun load(profile: UUID): StoredCredential?

    fun save(profile: UUID, credential: StoredCredential)

    fun delete(profile: UUID)
}

/** One AES-GCM encrypted file per profile, bound to that profile's id. */
class EncryptedCredentialStore(private val dir: File, private val key: () -> SecretKey) : CredentialStore {
    private fun file(profile: UUID) = File(dir, "$profile.bin")

    override fun load(profile: UUID): StoredCredential? {
        val file = file(profile)
        if (!file.exists()) return null
        val plain =
            guarded("read") {
                val bytes = file.readBytes()
                if (bytes.size <= IV_BYTES) throw StorageException("the stored credential is damaged")
                val cipher = Cipher.getInstance(TRANSFORMATION)
                cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(TAG_BITS, bytes, 0, IV_BYTES))
                cipher.updateAAD(profile.toString().encodeToByteArray())
                cipher.doFinal(bytes, IV_BYTES, bytes.size - IV_BYTES)
            }
        return try {
            Json.decodeFromString(plain.decodeToString())
        } catch (_: SerializationException) {
            // Without the cause: its message quotes the decrypted text.
            throw StorageException("the stored credential is damaged")
        }
    }

    override fun save(profile: UUID, credential: StoredCredential) {
        val sealed =
            guarded("encrypt") {
                val cipher = Cipher.getInstance(TRANSFORMATION)
                cipher.init(Cipher.ENCRYPT_MODE, key())
                check(cipher.iv.size == IV_BYTES)
                cipher.updateAAD(profile.toString().encodeToByteArray())
                cipher.iv + cipher.doFinal(Json.encodeToString(credential).encodeToByteArray())
            }
        file(profile).replaceWith(sealed)
    }

    override fun delete(profile: UUID) {
        guarded("delete") { Files.deleteIfExists(file(profile).toPath()) }
    }

    private fun <T> guarded(action: String, block: () -> T): T =
        try {
            block()
        } catch (e: GeneralSecurityException) {
            throw StorageException("could not $action the credential", e)
        } catch (e: ProviderException) {
            // How the Android Keystore reports its own failures.
            throw StorageException("could not $action the credential", e)
        } catch (e: IOException) {
            throw StorageException("could not $action the credential", e)
        }

    private companion object {
        const val TRANSFORMATION = "AES/GCM/NoPadding"
        const val IV_BYTES = 12
        const val TAG_BITS = 128
    }
}

/** The app's encryption key. It is created in the Android Keystore and can't leave it. */
object KeystoreKey {
    private const val PROVIDER = "AndroidKeyStore"
    private const val ALIAS = "run.shepherd.android.credentials"

    fun get(): SecretKey {
        val store = KeyStore.getInstance(PROVIDER).apply { load(null) }
        (store.getKey(ALIAS, null) as SecretKey?)?.let { return it }
        val purposes = KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
        val spec =
            KeyGenParameterSpec.Builder(ALIAS, purposes)
                .setKeySize(256)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .build()
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, PROVIDER).apply { init(spec) }.generateKey()
    }
}
