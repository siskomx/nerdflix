package com.nerdflix.tv

import android.content.Context
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.TimeUnit

/** One video in a YouTube list. */
data class YtCard(val url: String, val name: String, val thumb: String?, val sub: String)

class YtCode(val device: String, val user: String, val url: String, val interval: Int, val expires: Int)

/**
 * YouTube account sign-in with the TV device-code flow (the same one the YouTube TV app uses).
 * The token lives only in this TV's private storage, one per profile; the server never sees it.
 * ponytail: unverified against a live account yet; endpoints and client are the public YouTube-for-TV ones.
 */
object YtAuth {
    private const val ID = "861556708454-d6dlm3lh05idd8npek18k6be8ba3oc68.apps.googleusercontent.com"
    private const val SECRET = "SboVhoG9s0rNafixCSGGKXAT" // public, shipped inside the YouTube TV app
    private const val SCOPE = "http://gdata.youtube.com https://www.googleapis.com/auth/youtube-paid-content"
    private val http = OkHttpClient.Builder().readTimeout(30, TimeUnit.SECONDS).build()
    private val JSON = "application/json".toMediaType()

    private fun prefs(c: Context) = c.getSharedPreferences("hmp_yt", 0)
    private fun key() = "tok_" + Api.token.hashCode() // per TV profile
    fun signedIn(c: Context) = prefs(c).contains(key())
    fun signOut(c: Context) { prefs(c).edit().remove(key()).apply() }

    private fun post(url: String, body: JSONObject, bearer: String? = null): JSONObject {
        val b = Request.Builder().url(url).post(body.toString().toRequestBody(JSON))
        bearer?.let { b.header("Authorization", "Bearer $it") }
        http.newCall(b.build()).execute().use { return JSONObject(it.body?.string() ?: "{}") }
    }

    suspend fun start(): YtCode = withContext(Dispatchers.IO) {
        val r = post("https://www.youtube.com/o/oauth2/device/code", JSONObject().put("client_id", ID).put("scope", SCOPE).put("device_id", java.util.UUID.randomUUID().toString().replace("-", "")).put("device_model", "ytlr::"))
        YtCode(r.getString("device_code"), r.getString("user_code"), r.optString("verification_url", "https://www.youtube.com/activate"), r.optInt("interval", 5), r.optInt("expires_in", 600))
    }

    /** Polls until the viewer approves on their phone; true when signed in, false on timeout/denial. */
    suspend fun finish(c: Context, code: YtCode): Boolean = withContext(Dispatchers.IO) {
        val end = System.currentTimeMillis() + code.expires * 1000L
        while (System.currentTimeMillis() < end) {
            kotlinx.coroutines.delay(code.interval * 1000L)
            val r = post("https://www.youtube.com/o/oauth2/token", JSONObject().put("client_id", ID).put("client_secret", SECRET).put("code", code.device).put("grant_type", "http://oauth.net/grant_type/device/1.0"))
            if (r.has("refresh_token")) { store(c, r, r.getString("refresh_token")); return@withContext true }
            if (r.optString("error") !in listOf("authorization_pending", "slow_down")) return@withContext false
        }
        false
    }

    private fun store(c: Context, r: JSONObject, refresh: String) {
        val t = JSONObject().put("access", r.getString("access_token")).put("refresh", refresh).put("exp", System.currentTimeMillis() + r.optLong("expires_in", 3600) * 1000 - 60_000)
        prefs(c).edit().putString(key(), t.toString()).apply()
    }

    private fun token(c: Context): String? {
        val t = JSONObject(prefs(c).getString(key(), null) ?: return null)
        if (System.currentTimeMillis() < t.getLong("exp")) return t.getString("access")
        val r = post("https://www.youtube.com/o/oauth2/token", JSONObject().put("client_id", ID).put("client_secret", SECRET).put("refresh_token", t.getString("refresh")).put("grant_type", "refresh_token"))
        if (!r.has("access_token")) { signOut(c); return null }
        store(c, r, t.getString("refresh")); return r.getString("access_token")
    }

    /** A signed-in browse page ("FEsubscriptions", "FEwhat_to_watch", "FEhistory") parsed into video cards. */
    suspend fun browse(c: Context, id: String): List<YtCard> = withContext(Dispatchers.IO) {
        val tok = token(c) ?: error("signed out")
        val ctx = JSONObject().put("client", JSONObject().put("clientName", "TVHTML5").put("clientVersion", "7.20240724.13.00").put("hl", "en"))
        val r = post("https://www.youtube.com/youtubei/v1/browse?prettyPrint=false", JSONObject().put("context", ctx).put("browseId", id), tok)
        val out = LinkedHashMap<String, YtCard>()
        fun text(o: JSONObject?) = o?.optString("simpleText")?.takeIf { it.isNotEmpty() } ?: o?.optJSONArray("runs")?.optJSONObject(0)?.optString("text") ?: ""
        fun walk(n: Any?) {
            when (n) {
                is JSONObject -> {
                    val vid = n.optString("contentId").takeIf { n.has("metadata") && it.length == 11 } ?: n.optString("videoId").takeIf { n.has("title") && it.length == 11 }
                    if (vid != null && vid !in out) {
                        val m = n.optJSONObject("metadata")?.optJSONObject("tileMetadataRenderer")
                        val th = (n.optJSONObject("header")?.optJSONObject("tileHeaderRenderer") ?: n).optJSONObject("thumbnail")?.optJSONArray("thumbnails")
                        val title = text(m?.optJSONObject("title") ?: n.optJSONObject("title"))
                        val by = m?.optJSONArray("lines")?.optJSONObject(0)?.optJSONObject("lineRenderer")?.optJSONArray("items")?.optJSONObject(0)?.optJSONObject("lineItemRenderer")?.optJSONObject("text")?.let { text(it) } ?: ""
                        if (title.isNotEmpty()) out[vid] = YtCard("https://www.youtube.com/watch?v=$vid", title, th?.optJSONObject(th.length() - 1)?.optString("url"), by)
                    }
                    n.keys().forEach { walk(n.opt(it)) }
                }
                is JSONArray -> for (i in 0 until n.length()) walk(n.opt(i))
            }
        }
        walk(r)
        out.values.toList()
    }
}
