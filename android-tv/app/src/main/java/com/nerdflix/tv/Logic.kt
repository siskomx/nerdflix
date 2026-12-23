package com.nerdflix.tv

/** Pure TV logic (no Android types) so it can be unit-tested on the JVM. */

/** What the show page's main button plays: the episode in progress ("Resume"), else the one after the last watched ("Play next"), else the first ("Play"). */
data class ShowTarget(val episode: Item, val action: String)

fun showTarget(detail: ShowDetail): ShowTarget? {
    val target = detail.target ?: return showTarget(detail.seasons)
    val episode = detail.seasons.asSequence().flatMap { it.episodes.asSequence() }
        .firstOrNull { it.id == target.id } ?: return showTarget(detail.seasons)
    val label = when (target.action) {
        "resume" -> "Resume"
        "next" -> "Play next"
        "replay" -> "Play again"
        else -> "Play"
    }
    return ShowTarget(episode, label)
}

// Compatibility with older servers.
fun showTarget(seasons: List<Season>): ShowTarget? {
    val eps = seasons.sortedBy { it.season }.flatMap { s -> s.episodes.sortedBy { it.episode ?: 0 } }
    if (eps.isEmpty()) return null
    val touched = eps.indexOfLast { it.progress?.resumable == true || it.progress?.watched == true }
    if (touched < 0) return ShowTarget(eps.first(), "Play")
    val e = eps[touched]
    if (e.progress?.resumable == true && e.progress.watched != true) return ShowTarget(e, "Resume")
    return eps.getOrNull(touched + 1)?.let { ShowTarget(it, "Play next") } ?: ShowTarget(eps.first(), "Play again")
}

/** The other 253 addresses of the /24 that [ip] sits in ("192.168.1.114" -> 192.168.1.1..254 without itself); empty when [ip] is not dotted IPv4. */
fun subnetHosts(ip: String): List<String> {
    val p = ip.split('.')
    if (p.size != 4 || p.any { it.toIntOrNull() !in 0..255 }) return emptyList()
    val prefix = p.take(3).joinToString(".")
    return (1..254).map { "$prefix.$it" }.filter { it != ip }
}

/** Styles "auto" always rotates through, then the seasonal ones (Birthday is manual only), in menu order after "auto". */
val BASE_VIZ = listOf("bars", "mirror", "wave", "circle", "rings", "aurora", "stars", "galaxy", "night", "dancer", "cozy")
val SEASONAL_VIZ = listOf("birthday", "christmas", "halloween", "fireworks", "hearts")
val VIZ_STYLES = listOf("auto") + BASE_VIZ + SEASONAL_VIZ

/** Seasonal styles that join the Auto rotation around their date. */
fun seasonalStyles(month: Int, day: Int): List<String> = listOfNotNull(
    "christmas".takeIf { month == 12 && day <= 26 },
    "fireworks".takeIf { (month == 12 && day >= 27) || (month == 1 && day <= 2) },
    "hearts".takeIf { month == 2 && day in 7..14 },
    "halloween".takeIf { month == 10 && day >= 24 },
)

/** The style after [current] in the menu cycle (an unknown value starts again at "auto"). */
fun nextVizStyle(current: String): String = VIZ_STYLES[(VIZ_STYLES.indexOf(current) + 1) % VIZ_STYLES.size]

/** What "auto" shows after [ms] on screen: each style (plus any in-season [extra]) for 25 s in turn. */
fun autoVizStyle(ms: Long, extra: List<String> = emptyList()): String = (BASE_VIZ + extra).let { it[((ms / 25_000) % it.size).toInt()] }

/** Fallback addresses after the TV switched from [old] to [good]: everything known except the one now in use, no duplicates. */
fun fallbacksAfterSwitch(old: String, good: String, alt: List<String>, known: List<String> = emptyList()): List<String> =
    (listOf(old) + alt + known).filter { it.startsWith("http://") || it.startsWith("https://") }.map { it.trimEnd('/') }.distinct().filter { it != good.trimEnd('/') }

/** Audio item (a track or an uploaded audio file): can keep playing in the mini player. */
val Item.isAudioTrack get() = type == "audio" || type == "track"

/** "1h 12m left", "12 min left", "40 s left" for the player's bottom row. */
fun remainingLabel(sec: Double): String {
    val s = sec.toInt().coerceAtLeast(0)
    return if (s >= 3600) "${s / 3600}h ${s % 3600 / 60}m left" else if (s >= 60) "${(s + 30) / 60} min left" else "$s s left"
}

/** What to tell the viewer when playback fails: the server's own reason if it gave one, else a plain sentence. */
fun friendlyError(message: String?, code: String? = null): String {
    val m = message.orEmpty()
    val server = m.substringAfter(": ", "").trim().trimEnd('.')
    return when {
        server.isNotEmpty() -> server.replaceFirstChar { it.uppercase() } + "."
        m.startsWith("HTTP 403") -> "This profile can't play this now. It may be outside its allowed hours, or today's time is used up."
        m.startsWith("HTTP 404") -> "This is no longer on the server."
        m.startsWith("HTTP 410") -> "This file is not available on the server."
        m.startsWith("HTTP 5") -> "The server could not start this. Try again in a moment."
        code?.contains("NETWORK") == true || m.contains("connect", true) || m.contains("timeout", true) || m.contains("resolve", true) -> "Cannot reach the server. Check the network."
        code?.contains("DECOD") == true || code?.contains("UNSUPPORTED") == true || code?.contains("PARSING") == true -> "This format isn't supported on this TV."
        code?.contains("HTTP") == true -> "The channel is offline right now."
        else -> "Can't play this right now."
    }
}
