package com.nerdflix.mobile

import android.app.AlertDialog
import android.content.Context
import android.webkit.WebView
import androidx.lifecycle.lifecycleScope
import androidx.mediarouter.media.MediaRouteSelector
import androidx.mediarouter.media.MediaRouter
import com.google.android.gms.cast.CastMediaControlIntent
import com.google.android.gms.cast.CastDevice
import com.google.android.gms.cast.MediaInfo
import com.google.android.gms.cast.MediaLoadRequestData
import com.google.android.gms.cast.MediaMetadata
import com.google.android.gms.cast.MediaSeekOptions
import com.google.android.gms.cast.MediaStatus
import com.google.android.gms.cast.framework.CastContext
import com.google.android.gms.cast.framework.CastOptions
import com.google.android.gms.cast.framework.CastSession
import com.google.android.gms.cast.framework.OptionsProvider
import com.google.android.gms.cast.framework.SessionManagerListener
import com.google.android.gms.cast.framework.SessionProvider
import com.google.android.gms.cast.framework.media.RemoteMediaClient
import java.net.URI
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject

class PhoneCastOptions : OptionsProvider {
    override fun getCastOptions(context: Context): CastOptions = CastOptions.Builder()
        .setReceiverApplicationId(CastMediaControlIntent.DEFAULT_MEDIA_RECEIVER_APPLICATION_ID).build()

    override fun getAdditionalSessionProviders(context: Context): List<SessionProvider>? = null
}

internal class PhoneCast(
    private val activity: MainActivity,
    private val isCurrent: (WebView, String) -> Boolean,
    private val credential: suspend (WebView, String) -> JSONObject?,
) {
    private data class Playback(
        val page: WebView, val origin: String, val id: Long, val start: Double, val title: String,
        val token: String, val profile: String?,
        var session: CastSession? = null, var newSession: Boolean = false, var sid: String? = null, var base: Double = 0.0,
        var position: Double = start, var contentId: String? = null,
    )

    private val http = OkHttpClient.Builder().followRedirects(false).followSslRedirects(false)
        .callTimeout(25, TimeUnit.SECONDS).build()
    private val router get() = MediaRouter.getInstance(activity)
    private val selector = MediaRouteSelector.Builder().addControlCategory(
        CastMediaControlIntent.categoryForCast(CastMediaControlIntent.DEFAULT_MEDIA_RECEIVER_APPLICATION_ID)
    ).build()
    private val manager get() = runCatching { CastContext.getSharedInstance(activity).sessionManager }.getOrNull()
    val available get() = manager != null
    private var playback: Playback? = null
    private var discovery: MediaRouter.Callback? = null
    private var dialog: AlertDialog? = null
    private var task: Job? = null
    private var pending: Pair<WebView, Long>? = null

    fun message(page: WebView, origin: String, data: String?) {
        val command = data?.takeIf { it.length <= 4096 }
            ?.let { runCatching { JSONObject(it) }.getOrNull() } ?: return
        val id = command.optLong("mediaId").takeIf { it in 1..9_007_199_254_740_991 } ?: return
        val action = command.optString("action")
        val current = playback
        if (action == "stop") {
            if (current?.page === page && current.id == id) finish(current, "ended")
            if (pending == (page to id)) {
                pending = null
                task?.cancel()
            }
            return
        }
        if (current != null) {
            if (current.page !== page || current.id != id) return
            activity.lifecycleScope.launch {
                if (!stillCurrent(current)) {
                    finish(current, "ended")
                    return@launch
                }
                if (action in setOf("start", "controls") && current.contentId != null) controls(current)
            }
            return
        }
        if (action != "start" || pending != null) return
        val start = command.optDouble("positionSeconds", 0.0).takeIf { it.isFinite() && it >= 0 } ?: 0.0
        val title = command.optString("title", "Nerdflix").take(200)
        pending = page to id
        task = activity.lifecycleScope.launch {
            val state = credential(page, origin)
            pending = null
            val token = (state?.opt("token") as? String)?.takeIf { it.isNotBlank() && it.length <= 512 }
            if (!isCurrent(page, origin)) return@launch
            val request = Playback(page, origin, id, start, title, token.orEmpty(), state?.opt("profile") as? String)
            if (token == null || !available) {
                emit(request, "error")
                return@launch
            }
            playback = request
            pickRoute(request)
        }
    }

    private fun pickRoute(request: Playback) {
        val picker = AlertDialog.Builder(activity).setTitle("Cast to").setItems(emptyArray<String>(), null)
            .setNegativeButton("Cancel", null).create()
        fun refresh() {
            val routes = router.routes.filter { !it.isDefault && it.isEnabled && it.matchesSelector(selector) }
            val names = if (routes.isEmpty()) arrayOf("Looking for Cast devices…") else routes.map { it.name }.toTypedArray()
            picker.listView.adapter = android.widget.ArrayAdapter(activity, android.R.layout.simple_list_item_1, names)
            picker.listView.setOnItemClickListener { _, _, index, _ ->
                val selected = routes.getOrNull(index) ?: return@setOnItemClickListener
                closeDialog()
                emit(request, "starting")
                task = activity.lifecycleScope.launch { handOff(request, selected) }
            }
        }
        val callback = object : MediaRouter.Callback() {
            override fun onRouteAdded(router: MediaRouter, route: MediaRouter.RouteInfo) = refresh()
            override fun onRouteRemoved(router: MediaRouter, route: MediaRouter.RouteInfo) = refresh()
            override fun onRouteChanged(router: MediaRouter, route: MediaRouter.RouteInfo) = refresh()
        }
        dialog = picker
        picker.setOnDismissListener { finish(request, "cancelled") }
        picker.show()
        discovery = callback
        router.addCallback(selector, callback, MediaRouter.CALLBACK_FLAG_REQUEST_DISCOVERY)
        refresh()
    }

    private fun closeDialog() {
        discovery?.let { router.removeCallback(it) }
        discovery = null
        dialog?.setOnDismissListener(null)
        dialog?.dismiss()
        dialog = null
    }

    private suspend fun stillCurrent(request: Playback): Boolean {
        if (playback !== request || !isCurrent(request.page, request.origin)) return false
        val state = credential(request.page, request.origin)
        return playback === request && isCurrent(request.page, request.origin) &&
            state?.opt("token") == request.token && state.opt("profile") as? String == request.profile
    }

    private suspend fun handOff(request: Playback, route: MediaRouter.RouteInfo) {
        try {
            check(stillCurrent(request))
            val (session, newSession) = connect(route)
            request.session = session
            request.newSession = newSession
            check(stillCurrent(request))
            val body = JSONObject().put("cast", true).put("start", request.start)
            if (request.origin.startsWith("https://")) body.put("castBase", request.origin)
            val offer = withContext(NonCancellable + Dispatchers.IO) {
                JSONObject(call(request, "POST", "/api/media/${request.id}/playback", body))
                    .also { request.sid = it.optString("sid").takeIf(String::isNotBlank) }
            }
            check(stillCurrent(request))
            val hls = offer.getString("mode") == "hls"
            val url = URI(request.origin).resolve(offer.getString("url"))
            require(url.scheme in setOf("http", "https") && url.host != null && url.userInfo == null)
            request.base = if (hls) offer.optDouble("start", request.start) else 0.0
            val client = session.remoteMediaClient ?: error("Cast receiver unavailable")
            val info = MediaInfo.Builder(url.toString()).setStreamType(MediaInfo.STREAM_TYPE_BUFFERED)
                .setContentType(if (hls) "application/x-mpegURL" else "video/mp4")
                .setMetadata(MediaMetadata(MediaMetadata.MEDIA_TYPE_GENERIC).apply {
                    putString(MediaMetadata.KEY_TITLE, request.title)
                }).build()
            request.contentId = info.contentId
            val accepted = CompletableDeferred<Boolean>()
            val pending = client.load(MediaLoadRequestData.Builder().setMediaInfo(info).setAutoplay(true)
                .setCurrentTime(if (hls) 0 else (request.start * 1000).toLong()).build())
            try {
                pending.setResultCallback { accepted.complete(it.status.isSuccess) }
                check(withTimeout(15_000) { accepted.await() })
                withTimeout(5_000) {
                    while (client.mediaInfo?.contentId != info.contentId) delay(100)
                }
            } finally {
                if (!accepted.isCompleted) pending.cancel()
            }
            check(stillCurrent(request))
            emit(request, "connected")
            while (session.isConnected && stillCurrent(request) && client.mediaInfo?.contentId == info.contentId) {
                val status = client.mediaStatus
                if (status?.playerState == MediaStatus.PLAYER_STATE_IDLE &&
                    status.idleReason != MediaStatus.IDLE_REASON_NONE) {
                    finish(request, if (status.idleReason == MediaStatus.IDLE_REASON_ERROR) "error" else "ended",
                        completed = status.idleReason == MediaStatus.IDLE_REASON_FINISHED)
                    return
                }
                request.position = request.base + client.approximateStreamPosition / 1000.0
                delay(1500)
            }
            finish(request, "ended")
        } catch (_: TimeoutCancellationException) {
            finish(request, "error")
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            finish(request, "error")
        } finally {
            withContext(NonCancellable + Dispatchers.IO) {
                request.sid?.let { sid -> runCatching { call(request, "DELETE", "/api/hls/$sid") } }
            }
        }
    }

    private suspend fun connect(route: MediaRouter.RouteInfo): Pair<CastSession, Boolean> {
        val sessions = manager ?: error("Cast unavailable")
        val ready = CompletableDeferred<CastSession>()
        val deviceId = route.extras?.let(CastDevice::getFromBundle)?.deviceId
        fun selected(session: CastSession) = router.selectedRoute.id == route.id &&
            (deviceId == null || session.castDevice?.deviceId == deviceId)
        sessions.currentCastSession?.takeIf { it.isConnected && selected(it) }?.let { return it to false }
        val listener = object : SessionManagerListener<CastSession> {
            override fun onSessionStarting(session: CastSession) = Unit
            override fun onSessionStarted(session: CastSession, id: String) { if (selected(session)) ready.complete(session) }
            override fun onSessionStartFailed(session: CastSession, error: Int) {
                if (router.selectedRoute.id == route.id) ready.completeExceptionally(IllegalStateException())
            }
            override fun onSessionResuming(session: CastSession, id: String) = Unit
            override fun onSessionResumed(session: CastSession, wasSuspended: Boolean) { if (selected(session)) ready.complete(session) }
            override fun onSessionResumeFailed(session: CastSession, error: Int) {
                if (router.selectedRoute.id == route.id) ready.completeExceptionally(IllegalStateException())
            }
            override fun onSessionEnding(session: CastSession) = Unit
            override fun onSessionEnded(session: CastSession, error: Int) = Unit
            override fun onSessionSuspended(session: CastSession, reason: Int) = Unit
        }
        sessions.addSessionManagerListener(listener, CastSession::class.java)
        try {
            router.selectRoute(route)
            return withTimeout(15_000) { ready.await() } to true
        } catch (failure: Exception) {
            if (router.selectedRoute.id == route.id) router.unselect(MediaRouter.UNSELECT_REASON_DISCONNECTED)
            throw failure
        } finally {
            sessions.removeSessionManagerListener(listener, CastSession::class.java)
        }
    }

    private fun controls(request: Playback) {
        val client = request.session?.remoteMediaClient ?: return
        closeDialog()
        dialog = AlertDialog.Builder(activity).setTitle(request.title)
            .setItems(arrayOf(if (client.isPlaying) "Pause" else "Play", "Back 10 seconds", "Forward 10 seconds",
                "Volume down", "Volume up", "Stop casting")) { _, choice ->
                if (playback !== request || client.mediaInfo?.contentId != request.contentId) return@setItems
                when (choice) {
                    0 -> if (client.isPlaying) client.pause() else client.play()
                    1 -> seek(client, -10_000)
                    2 -> seek(client, 10_000)
                    3, 4 -> {
                        val volume = client.mediaStatus?.streamVolume ?: return@setItems
                        client.setStreamVolume((volume + if (choice == 3) -0.05 else 0.05).coerceIn(0.0, 1.0))
                    }
                    5 -> finish(request, "ended")
                }
            }.setNegativeButton("Close", null).show()
    }

    private fun seek(client: RemoteMediaClient, offset: Long) {
        val target = (client.approximateStreamPosition + offset).coerceIn(0, client.streamDuration.takeIf { it > 0 } ?: Long.MAX_VALUE)
        client.seek(MediaSeekOptions.Builder().setPosition(target).build())
    }

    fun reset() {
        playback?.let { finish(it, "ended") }
        pending = null
        task?.cancel()
    }

    private fun finish(request: Playback, state: String, completed: Boolean = false) {
        if (playback !== request) return
        playback = null
        closeDialog()
        val client = request.session?.remoteMediaClient
        val receiverContent = client?.mediaInfo?.contentId
        val ownsMedia = request.contentId != null && receiverContent == request.contentId
        if (ownsMedia && client != null) {
            request.position = request.base + client.approximateStreamPosition / 1000.0
        }
        val sessions = manager
        if ((ownsMedia || request.newSession && receiverContent == null) &&
            request.session != null && sessions?.currentCastSession === request.session) sessions?.endCurrentSession(true)
        emit(request, state, completed)
        if (state != "error") task?.cancel()
    }

    private fun emit(request: Playback, state: String, completed: Boolean = false) {
        if (!isCurrent(request.page, request.origin)) return
        val detail = JSONObject().put("state", state).put("mediaId", request.id)
            .put("positionSeconds", request.position).put("completed", completed)
        val origin = JSONObject.quote(request.origin)
        val token = JSONObject.quote(request.token)
        val profile = request.profile?.let(JSONObject::quote) ?: "null"
        request.page.evaluateJavascript("""
            if (location.origin === $origin &&
                ($token === "" || (localStorage.getItem("hmp_token") === $token &&
                   localStorage.getItem("hmp_profile") === $profile))) {
                dispatchEvent(new CustomEvent("nerdflix-cast-state", {detail: $detail}));
            }
        """.trimIndent(), null)
    }

    private fun call(request: Playback, method: String, path: String, payload: JSONObject? = null): String {
        val builder = Request.Builder().url(request.origin + path).header("Authorization", "Bearer ${request.token}")
        request.profile?.let { builder.header("X-Profile", it) }
        val body = payload?.toString()?.toRequestBody("application/json".toMediaType())
        return http.newCall(builder.method(method, body).build()).execute().use { response ->
            check(response.isSuccessful)
            response.body?.string().orEmpty()
        }
    }
}
