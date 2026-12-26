package dev.hive.mobile

// 6.6: a thread's files, the ones Claude showed you and the ones it wrote. Text, Markdown and pictures open here;
// Download saves any of them to Downloads/Orbit, from where another app opens it. Orbit decides which files may be read
// (only the thread's own) and sends one in pieces, each a request of its own.
import android.content.ActivityNotFoundException
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.provider.MediaStore
import android.webkit.MimeTypeMap
import androidx.compose.foundation.Image
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.rememberTransformableState
import androidx.compose.foundation.gestures.transformable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.util.Base64
import java.util.Locale

data class ThreadFile(val path: String, val name: String, val size: Long, val at: Long, val shown: Boolean)

// what a file looks like in the app; Other = only another app can open it
sealed interface FileView {
    data class Markdown(val text: String) : FileView
    data class Lines(val lines: List<String>) : FileView
    data class Picture(val bitmap: Bitmap) : FileView
    data object Other : FileView
}

object ReadFiles {
    const val PREVIEW = 5_000_000L
    private const val MARKDOWN_MAX = 200_000 // longer is shown as plain lines: drawn at once it would freeze the screen
    private const val LINE_MAX = 2_000
    private val texts = setOf("txt", "log", "csv", "tsv", "json", "jsonl", "yml", "yaml", "toml", "ini", "conf", "xml", "sql", "sh", "ps1", "bat", "py", "js", "mjs", "cjs", "ts", "tsx", "jsx", "vue", "css", "scss", "kt", "kts", "java", "go", "rs", "rb", "php", "c", "h", "cpp", "cs", "swift", "diff", "patch", "ipynb")
    private val images = setOf("png", "jpg", "jpeg", "webp", "gif", "bmp")

    fun files(j: JSONObject): List<ThreadFile> = objs(j.optJSONArray("files"))
        .map { ThreadFile(it.optString("path"), it.optString("name"), it.optLong("size"), it.optLong("at"), it.optBoolean("shown")) }.filter { it.path.isNotEmpty() }

    fun extension(name: String): String = name.substringAfterLast('.', "").lowercase(Locale.ROOT)
    fun kind(name: String): String = when (extension(name)) { "md", "markdown" -> "markdown"; in texts -> "text"; in images -> "image"; else -> "other" }

    fun size(bytes: Long): String = when {
        bytes < 1_000 -> "$bytes B"
        bytes < 1_000_000 -> "${bytes / 1_000} kB"
        else -> String.format(Locale.ROOT, "%.1f MB", bytes / 1e6)
    }

    fun text(name: String, bytes: ByteArray): FileView {
        if (bytes.any { it == 0.toByte() }) return FileView.Other // not text, whatever its name says
        val t = String(bytes, Charsets.UTF_8).removePrefix("\uFEFF")
        return if (kind(name) == "markdown" && t.length <= MARKDOWN_MAX) FileView.Markdown(t)
        else FileView.Lines(t.split("\r\n", "\n").flatMap { if (it.length <= LINE_MAX) listOf(it) else it.chunked(LINE_MAX) })
    }

    // One file, piece after piece, each handed to `sink` in order. ask(offset, at) is one request to Orbit. Returns the
    // file's time. max: more than this is not fetched at all.
    suspend fun fetch(max: Long, ask: suspend (Long, Long) -> JSONObject, progress: (Int) -> Unit = {}, sink: suspend (ByteArray) -> Unit): Long {
        var offset = 0L
        var at = 0L
        while (true) {
            val p = ask(offset, at).optJSONObject("file") ?: throw RelayError("Orbit did not send the file")
            val size = p.optLong("size")
            if (size > max) throw RelayError("This file is too big to show here (${size(size)}). Download it to open it.")
            val bytes = Base64.getDecoder().decode(p.optString("data"))
            at = p.optLong("at")
            if (bytes.isNotEmpty()) sink(bytes)
            offset += bytes.size
            if (offset >= size) return at
            if (bytes.isEmpty()) throw RelayError("The file arrived incomplete. Try again.")
            progress((offset * 100 / size).toInt())
        }
    }
}

// Downloads, kept for as long as the app runs, so leaving the screen does not lose one.
// pct: 0-100 while it runs, -1 when it does not. uri: where it was saved. at: the version that was saved.
data class Saved(val pct: Int = -1, val uri: Uri? = null, val at: Long = 0, val error: String = "")

object Downloads {
    val state = mutableStateMapOf<String, Saved>()
    fun key(thread: String, path: String) = "$thread:$path"

    fun ask(thread: String, path: String): suspend (Long, Long) -> JSONObject = { offset, at -> Relay.ask("file", mapOf("id" to thread, "path" to path, "offset" to offset, "at" to at)) }

    // into Downloads/Orbit (no permission needed from Android 10 on); a download that fails leaves nothing behind
    suspend fun save(ctx: Context, thread: String, path: String) {
        val k = key(thread, path)
        if ((state[k]?.pct ?: -1) >= 0) return // it is on its way
        state[k] = Saved(pct = 0)
        val name = Words.folderName(path)
        val store = ctx.contentResolver
        var uri: Uri? = null
        try {
            // an unknown kind goes as plain bytes, or Android adds an ending of its own to the name
            val mime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ReadFiles.extension(name)) ?: "application/octet-stream"
            val row = ContentValues().apply {
                put(MediaStore.MediaColumns.DISPLAY_NAME, name)
                put(MediaStore.MediaColumns.MIME_TYPE, mime)
                put(MediaStore.MediaColumns.RELATIVE_PATH, "Download/Orbit")
                put(MediaStore.MediaColumns.IS_PENDING, 1)
            }
            val at = withContext(Dispatchers.IO) {
                val made = store.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, row) ?: throw RelayError("The phone could not make the file")
                uri = made
                val got = (store.openOutputStream(made) ?: throw RelayError("The phone could not write the file")).use { out ->
                    ReadFiles.fetch(Long.MAX_VALUE, ask(thread, path), { pct -> state[k] = Saved(pct = pct) }) { out.write(it) }
                }
                store.update(made, ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }, null, null)
                got
            }
            state[k] = Saved(uri = uri, at = at)
        } catch (e: Exception) {
            uri?.let { u -> runCatching { store.delete(u, null, null) } }
            state[k] = Saved(error = if (e is RelayError) e.message ?: "The download failed" else "The download failed: ${e.message ?: "the phone could not save it"}")
        }
    }

    // in the app the phone has for it; "" or why not
    fun open(ctx: Context, name: String, uri: Uri): String {
        val mime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ReadFiles.extension(name)) ?: if (ReadFiles.kind(name) == "other") "application/octet-stream" else "text/plain"
        return try {
            ctx.startActivity(Intent(Intent.ACTION_VIEW).setDataAndType(uri, mime).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK))
            ""
        } catch (e: ActivityNotFoundException) { "No app on this phone opens this kind of file. It is in Downloads/Orbit." }
    }

    // a file to show in the app, read into memory
    suspend fun view(thread: String, path: String): FileView {
        val name = Words.folderName(path)
        val kind = ReadFiles.kind(name)
        if (kind == "other") return FileView.Other
        val out = ByteArrayOutputStream()
        ReadFiles.fetch(ReadFiles.PREVIEW, ask(thread, path)) { out.write(it) }
        return withContext(Dispatchers.Default) { if (kind == "image") picture(out.toByteArray()) else ReadFiles.text(name, out.toByteArray()) }
    }

    private fun picture(bytes: ByteArray): FileView {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
        var sample = 1
        while (maxOf(bounds.outWidth, bounds.outHeight) / sample > 4096) sample *= 2
        return BitmapFactory.decodeByteArray(bytes, 0, bytes.size, BitmapFactory.Options().apply { inSampleSize = sample })?.let { FileView.Picture(it) } ?: FileView.Other
    }
}

// a file Claude showed, in the conversation: tap to open it
@Composable
fun FileCard(path: String, onClick: () -> Unit) {
    Panel(pad = 12.dp, onClick = onClick) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            IconChip(Ic.notes)
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                Text(Words.folderName(path), style = T.title, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text("Tap to open or download", style = T.label)
            }
            Ico(Ic.next, C.dim, 16.dp)
        }
    }
}

@Composable
fun FilesScreen(files: List<ThreadFile>?, now: Long, notice: String = "", error: String = "", saved: (ThreadFile) -> Saved? = { null }, onBack: () -> Unit = {}, onFile: (ThreadFile) -> Unit = {}, onSave: (ThreadFile) -> Unit = {}) {
    Column(Modifier.fillMaxSize()) {
        Head("Files", count = files?.let { Words.plural(it.size, "file") } ?: "", onBack = onBack)
        Notice(notice)
        Notice(error)
        if (files == null) { if (error.isEmpty()) Empty("Reading the thread's files."); return@Column }
        if (files.isEmpty()) { Empty("This thread has not shown or written any file yet."); return@Column }
        LazyColumn(Modifier.weight(1f).fillMaxWidth().clipToBounds(), contentPadding = PaddingValues(top = 8.dp, bottom = 12.dp)) {
            items(files, key = { it.path }) { f ->
                val s = saved(f)
                Row(Modifier.fillMaxWidth().padding(horizontal = Pad).clip(Sh.option).clickable { onFile(f) }.padding(12.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                        Text(f.name, style = T.title, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        val word = when { s == null -> ""; s.pct >= 0 -> "Downloading ${s.pct}%"; s.error.isNotEmpty() -> s.error; s.uri != null && s.at == f.at -> "Saved in Downloads/Orbit"; else -> "" }
                        Text(word.ifEmpty { listOf(ReadFiles.size(f.size), Words.age(f.at, now), if (f.shown) "shown to you" else "").filter { it.isNotEmpty() }.joinToString(" · ") }, style = T.label, color = if (s?.error.isNullOrEmpty()) C.dim else C.fail, maxLines = 2, overflow = TextOverflow.Ellipsis)
                    }
                    IconBtn(Ic.download, "Download ${f.name}", enabled = (s?.pct ?: -1) < 0) { onSave(f) }
                }
                RowRule()
            }
        }
    }
}

// one file: shown when the app can, and always Download; once saved, Open hands it to the phone's own app
@Composable
fun FileScreen(name: String, view: FileView?, notice: String = "", error: String = "", saved: Saved? = null, onBack: () -> Unit = {}, onSave: () -> Unit = {}, onOpen: () -> Unit = {}) {
    Column(Modifier.fillMaxSize()) {
        Head(name, onBack = onBack)
        Notice(notice)
        Notice(error)
        if (!saved?.error.isNullOrEmpty()) Notice(saved!!.error)
        if (saved?.uri != null) Notice("Saved in Downloads/Orbit.", C.done)
        Box(Modifier.weight(1f).fillMaxWidth().clipToBounds()) {
            when (view) {
                null -> if (error.isEmpty()) Empty("Opening the file.")
                is FileView.Markdown -> Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(vertical = 8.dp)) { SelectionContainer { ReplyText(view.text) } }
                is FileView.Lines -> SelectionContainer { LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(horizontal = 16.dp, vertical = 10.dp)) { items(view.lines) { Text(it, style = T.mono.copy(fontSize = 12.sp, lineHeight = 17.sp, color = C.ink)) } } }
                is FileView.Picture -> Zoomable(view.bitmap, name)
                FileView.Other -> Empty("This kind of file opens in another app. Download it first, then tap Open.")
            }
        }
        val busy = (saved?.pct ?: -1) >= 0
        Row(Modifier.fillMaxWidth().padding(horizontal = Pad, vertical = 10.dp), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            if (saved?.uri != null) Btn("Open", Modifier.weight(1f), primary = true, onClick = onOpen)
            else Btn(if (busy) "Downloading ${saved!!.pct}%" else "Download", Modifier.weight(1f), primary = true, enabled = !busy, onClick = onSave)
        }
    }
}

@Composable
private fun Zoomable(b: Bitmap, name: String) {
    var scale by remember { mutableStateOf(1f) }
    var move by remember { mutableStateOf(Offset.Zero) }
    val t = rememberTransformableState { zoom, pan, _ -> scale = (scale * zoom).coerceIn(1f, 8f); move = if (scale == 1f) Offset.Zero else move + pan }
    Image(b.asImageBitmap(), contentDescription = name, contentScale = ContentScale.Fit, modifier = Modifier.fillMaxSize().transformable(t).graphicsLayer(scaleX = scale, scaleY = scale, translationX = move.x, translationY = move.y))
}
