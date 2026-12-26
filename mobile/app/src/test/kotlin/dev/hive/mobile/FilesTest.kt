package dev.hive.mobile

// Files.kt's reading of Orbit's file list and its joining of a file's pieces, on the JVM
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.util.Base64

class FilesTest {
    private val whole = ByteArray(25) { it.toByte() }
    private fun piece(offset: Long, size: Int = 10, at: Long = 7) = JSONObject().put("file", JSONObject().put("size", whole.size).put("at", at)
        .put("data", Base64.getEncoder().encodeToString(whole.copyOfRange(offset.toInt(), minOf(whole.size, offset.toInt() + size)))))

    @Test fun readsTheList() {
        val l = ReadFiles.files(JSONObject("""{"files":[{"path":"C:\\x\\a.md","name":"a.md","size":5,"at":7,"shown":true},{"path":""}]}"""))
        assertEquals(listOf(ThreadFile("C:\\x\\a.md", "a.md", 5, 7, true)), l)
    }

    @Test fun joinsThePiecesInOrderAndPinsTheVersion() = runBlocking {
        val out = ByteArrayOutputStream()
        val asked = mutableListOf<Pair<Long, Long>>()
        val at = ReadFiles.fetch(100, { o, a -> asked += o to a; piece(o) }) { out.write(it) }
        assertArrayEquals(whole, out.toByteArray())
        assertEquals(listOf(0L to 0L, 10L to 7L, 20L to 7L), asked)
        assertEquals(7L, at)
    }

    @Test fun tooBigOrCutShortIsAnError() = runBlocking {
        val big = runCatching { ReadFiles.fetch(24, { o, _ -> piece(o) }) { } }.exceptionOrNull()
        assertTrue(big is RelayError && big.message!!.contains("too big"))
        val cut = runCatching { ReadFiles.fetch(100, { o, _ -> piece(o, if (o == 0L) 10 else 0) }) { } }.exceptionOrNull()
        assertTrue(cut is RelayError && cut.message!!.contains("incomplete"))
    }

    @Test fun anEmptyFileIsDoneAtOnce() = runBlocking {
        val r = ReadFiles.fetch(100, { _, _ -> JSONObject("""{"file":{"size":0,"at":3,"data":""}}""") }) { error("nothing to write") }
        assertEquals(3L, r)
    }

    @Test fun kindsAndText() {
        assertEquals(listOf("markdown", "text", "image", "other", "other"), listOf("a.MD", "b.py", "c.png", "d.xlsx", "noext").map { ReadFiles.kind(it) })
        assertEquals(FileView.Markdown("# hi"), ReadFiles.text("a.md", "# hi".toByteArray()))
        assertEquals(FileView.Lines(listOf("a", "b")), ReadFiles.text("a.txt", "a\r\nb".toByteArray()))
        assertEquals(FileView.Other, ReadFiles.text("a.txt", byteArrayOf(1, 0, 2)))
        assertEquals(listOf("999 B", "34 kB", "1.2 MB"), listOf(999L, 34_500L, 1_200_000L).map { ReadFiles.size(it) })
    }
}
