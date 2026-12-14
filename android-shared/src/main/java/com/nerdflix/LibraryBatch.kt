package com.nerdflix.host

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive

@Serializable
internal data class LibraryOwner(val serverId: String, val profileId: String, val session: String)

@Serializable
internal data class LibraryRef(val owner: LibraryOwner, val kind: String, val id: String)

@Serializable
internal data class LibraryProgress(val pos: Double, val duration: Double, val watched: Boolean, val resumable: Boolean) {
    fun valid() = pos.isFinite() && pos >= 0 && duration.isFinite() && duration >= 0
}

@Serializable
internal data class LibraryItem(
    val kind: String,
    val id: String,
    val tmdbId: String?,
    val season: Int?,
    val episode: Int?,
    val watchlist: Boolean,
    val progress: LibraryProgress?,
) {
    fun valid() = when (kind) {
        "show" -> id.isNotBlank() && id.toByteArray().size <= 1024 && id.none(Char::isISOControl)
        "movie", "episode", "track" -> id.toLongOrNull()?.takeIf { it > 0 }?.toString() == id
        else -> false
    }
}

@Serializable
internal data class LibraryAction(val reference: LibraryRef, val saved: Boolean)

@Serializable
private data class LibrarySource(val owner: LibraryOwner, val rows: Map<String, List<LibraryItem>>)

@Serializable
private data class LibraryRequest(
    val version: Int,
    val generation: Long,
    val mode: String,
    val query: String,
    val sources: List<LibrarySource>,
    val action: LibraryAction?,
)

@Serializable
private data class LibraryWireVariant(val reference: LibraryRef, val watchlist: Boolean, val progress: LibraryProgress?)

@Serializable
private data class LibraryWireGroup(val key: String, val variants: List<LibraryWireVariant>)

@Serializable
private data class LibraryWireRow(val section: String, val groups: List<LibraryWireGroup>)

@Serializable
private data class LibraryWireResult(
    val version: Int = 0,
    val generation: Long = -1,
    val rows: List<LibraryWireRow> = emptyList(),
    val action: LibraryAction? = null,
    val error: String? = null,
)

internal data class LibraryCard<T>(val source: CombinedSource, val item: T, val metadata: LibraryItem)
internal data class LibraryVariant<T>(val reference: LibraryRef, val card: LibraryCard<T>, val saved: Boolean, val progress: LibraryProgress?)
internal data class LibraryGroup<T>(val key: String, val variants: List<LibraryVariant<T>>)
internal data class LibraryView<T>(val rows: Map<String, List<LibraryGroup<T>>>, val action: LibraryAction?, val engine: String)
internal class LibraryBatchException(val code: String) : IllegalStateException(code)

internal object LibraryNative {
    private val loaded by lazy {
        try {
            System.loadLibrary("nerdflix_library_jni")
            true
        } catch (_: UnsatisfiedLinkError) {
            false
        } catch (_: SecurityException) {
            false
        }.also { native ->
            java.util.logging.Logger.getLogger("NerdflixLibraries")
                .info(if (native) "Combined libraries use native Rust" else "Combined libraries use Kotlin fallback")
        }
    }

    @JvmStatic external fun batch(input: String): String?

    fun available() = loaded
}

private val libraryBatchJson = Json { ignoreUnknownKeys = true; encodeDefaults = true }

internal fun libraryQuery(text: String): String {
    val trimmed = text.trim()
    val length = trimmed.codePointCount(0, trimmed.length)
    return trimmed.substring(0, trimmed.offsetByCodePoints(0, minOf(200, length)))
}

internal class LibrarySnapshot<T>(
    sources: List<CombinedSource>,
    rows: Map<String, List<LibraryCard<T>>>,
    mode: String,
    query: String,
    generation: Long,
) {
    private val cards = rows.mapValues { (_, cards) ->
        cards.filter { it.metadata.valid() }.distinctBy { reference(it) }.associateBy { reference(it) }
    }
    private val term = libraryQuery(query)
    private val request = LibraryRequest(
        1, generation, if (mode == "search" && term.isEmpty()) "home" else mode, term,
        sources.distinctBy { it.session.owner.serverId }.map { source ->
            LibrarySource(source.session.libraryOwner, cards.mapValues { (_, entries) ->
                entries.values.filter { it.source.session === source.session }.map { it.metadata }
            })
        },
        null,
    )

    suspend fun assemble(action: LibraryAction? = null): LibraryView<T> = withContext(Dispatchers.Default) {
        val input = request.copy(action = action)
        val (result, engine) = if (LibraryNative.available()) {
            val output = try {
                val raw = LibraryNative.batch(libraryBatchJson.encodeToString(input))
                    ?: throw LibraryBatchException("native_failure")
                libraryBatchJson.decodeFromString<LibraryWireResult>(raw)
            } catch (e: IllegalArgumentException) {
                throw LibraryBatchException("invalid_native_output")
            } catch (e: LinkageError) {
                throw LibraryBatchException("native_failure")
            }
            output to "native-rust"
        } else {
            fallbackBatch(input) to "kotlin"
        }
        result.error?.let { throw LibraryBatchException(it) }
        if (result.version != 1 || result.generation != input.generation || result.action != action) {
            throw LibraryBatchException("stale_batch")
        }
        val rows = result.rows.associate { row ->
            val local = cards[row.section].orEmpty()
            row.section to row.groups.map { group ->
                LibraryGroup(group.key, group.variants.map { variant ->
                    val card = local[variant.reference] ?: throw LibraryBatchException("invalid_reference")
                    LibraryVariant(variant.reference, card, variant.watchlist, variant.progress)
                })
            }
        }
        LibraryView(rows, result.action, engine)
    }

    private fun reference(card: LibraryCard<T>) =
        LibraryRef(card.source.session.libraryOwner, card.metadata.kind, card.metadata.id)
}

private fun fallbackBatch(input: LibraryRequest): LibraryWireResult {
    val sections = when (input.mode) {
        "home" -> listOf("resume", "recent", "movies", "shows")
        "resume" -> listOf("resume")
        "search" -> listOf("results")
        "watchlist" -> listOf("saved")
        else -> return LibraryWireResult(error = "malformed_request")
    }
    val visible = mutableSetOf<LibraryRef>()
    val rows = sections.map { section ->
        val seen = mutableSetOf<LibraryRef>()
        val groups = linkedMapOf<String, MutableList<LibraryWireVariant>>()
        for (source in input.sources) for (item in source.rows[section].orEmpty()) {
            val ref = LibraryRef(source.owner, item.kind, item.id)
            if (!seen.add(ref)) continue
            if (section == "resume" && item.progress?.watched == true) continue
            visible += ref
            groups.getOrPut(libraryKey(ref, item)) { mutableListOf() }
                .add(LibraryWireVariant(ref, section == "saved" || item.watchlist, item.progress))
        }
        LibraryWireRow(section, groups.map { (key, variants) -> LibraryWireGroup(key, variants) })
    }
    val action = input.action
    if (action != null && (action.reference.kind == "show" || action.reference !in visible)) {
        return LibraryWireResult(error = "stale_action")
    }
    return LibraryWireResult(input.version, input.generation, rows, action)
}

private fun libraryKey(ref: LibraryRef, item: LibraryItem): String {
    val tmdb = item.tmdbId
    val parts = when {
        tmdb != null && item.kind == "movie" -> listOf(JsonPrimitive("movie"), JsonPrimitive(tmdb))
        tmdb != null && item.kind == "episode" && item.season != null && item.episode != null -> listOf(
            JsonPrimitive("episode"), JsonPrimitive(tmdb), JsonPrimitive(item.season), JsonPrimitive(item.episode),
        )
        else -> listOf("source", ref.owner.serverId, ref.owner.profileId, ref.kind, ref.id).map(::JsonPrimitive)
    }
    return JsonArray(parts).toString()
}

private val SourceConnection.libraryOwner: LibraryOwner
    get() = LibraryOwner(owner.serverId, owner.profileId, sessionGeneration)
