package run.shepherd.android.server

import java.io.File
import java.util.UUID
import javax.crypto.SecretKey
import javax.crypto.spec.SecretKeySpec
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.Rule
import org.junit.rules.TemporaryFolder

fun testKey(fill: Int = 1): SecretKey = SecretKeySpec(ByteArray(32) { fill.toByte() }, "AES")

class EncryptedCredentialStoreTest {
    @get:Rule val folder = TemporaryFolder()

    private val id = UUID.randomUUID()
    private val credential = StoredCredential("shp_secret", "tok_1")
    private val dir by lazy { File(folder.root, "servers") }

    private fun store(key: SecretKey = testKey()) = EncryptedCredentialStore(dir) { key }

    private fun file(profile: UUID = id) = File(dir, "$profile.bin")

    @Test
    fun `what was saved can be read again, also by a new store`() {
        assertNull(store().load(id))
        store().save(id, credential)
        assertEquals(credential, store().load(id))
        store().save(id, StoredCredential("shp_other", "tok_2"))
        assertEquals("tok_2", store().load(id)?.tokenId)
        assertEquals(listOf(file().name), dir.list()?.toList())
    }

    @Test
    fun `the token is not readable in the file and no two files are alike`() {
        store().save(id, credential)
        val first = file().readBytes()
        assertFalse("shp_" in first.toString(Charsets.ISO_8859_1))
        store().save(id, credential)
        assertFalse(first.contentEquals(file().readBytes()))
    }

    @Test
    fun `a wrong key, a changed file and a foreign file are errors, not a missing sign-in`() {
        store().save(id, credential)
        val good = file().readBytes()
        assertFailsWith<StorageException> { store(testKey(2)).load(id) }

        val other = UUID.randomUUID()
        file(other).writeBytes(good)
        assertFailsWith<StorageException> { store().load(other) }

        val changed = good.copyOf().also { it[it.lastIndex] = (it.last() + 1).toByte() }
        for (bad in listOf(changed, good.copyOf(5), ByteArray(0))) {
            file().writeBytes(bad)
            assertFailsWith<StorageException> { store().load(id) }
            // It stays until a new sign-in replaces it.
            assertContentEquals(bad, file().readBytes())
        }
        store().save(id, credential)
        assertEquals(credential, store().load(id))
    }

    @Test
    fun `deleting removes the file and may be repeated`() {
        store().save(id, credential)
        store().delete(id)
        store().delete(id)
        assertNull(store().load(id))
    }

    @Test
    fun `a failing save says so`() {
        dir.writeText("not a directory")
        assertFailsWith<StorageException> { store().save(id, credential) }
    }

    @Test fun `the token is never printed`() = assertFalse("shp_" in credential.toString())
}

class ProfileStoreTest {
    @get:Rule val folder = TemporaryFolder()

    private val file by lazy { File(folder.root, "servers/profiles.json") }

    @Test
    fun `profiles survive a restart`() {
        val profiles =
            listOf(
                ServerProfile("https://box.example.ts.net/".toHttpUrl()),
                ServerProfile("http://localhost:7330/".toHttpUrl(), name = "Mine"),
            )
        assertEquals(emptyList(), ProfileStore(file).load())
        ProfileStore(file).save(profiles)
        assertEquals(profiles, ProfileStore(file).load())
        assertEquals("http://localhost:7330", profiles[1].address)
    }

    @Test
    fun `a damaged file and an address that is not allowed are errors, not an empty list`() {
        file.parentFile!!.mkdirs()
        val entry = """[{"id":"${UUID.randomUUID()}","name":"x","address":"http://example.com"}]"""
        for (content in listOf("", "{", "[{}]", """[{"id":"x","name":"x","address":"https://a.b"}]""", entry)) {
            file.writeText(content)
            assertFailsWith<StorageException>(content) { ProfileStore(file).load() }
        }
    }
}
