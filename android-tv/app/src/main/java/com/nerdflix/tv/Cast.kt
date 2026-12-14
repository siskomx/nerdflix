package com.nerdflix.tv

import android.content.Context
import androidx.mediarouter.media.MediaRouteSelector
import androidx.mediarouter.media.MediaRouter
import com.google.android.gms.cast.CastDevice
import com.google.android.gms.cast.MediaInfo
import com.google.android.gms.cast.MediaLoadRequestData
import com.google.android.gms.cast.MediaMetadata
import com.google.android.gms.cast.framework.CastContext
import com.google.android.gms.cast.framework.CastSession
import com.google.android.gms.cast.framework.OptionsProvider
import com.google.android.gms.cast.framework.SessionManagerListener
import com.google.android.gms.cast.framework.SessionProvider
import com.google.android.gms.cast.framework.CastOptions
import com.google.android.gms.cast.CastMediaControlIntent
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.withTimeoutOrNull

/** Declared in the manifest: sends to the stock Default Media Receiver, which plays the server's HLS / MP4 URLs as they are. */
class CastOpts : OptionsProvider {
    override fun getCastOptions(c: Context): CastOptions = CastOptions.Builder().setReceiverApplicationId(CastMediaControlIntent.DEFAULT_MEDIA_RECEIVER_APPLICATION_ID).build()
    override fun getAdditionalSessionProviders(c: Context): List<SessionProvider>? = null
}

/** Thin wrapper: list Cast devices on the LAN, connect to one, hand it a URL, report the remote position when stopping. */
object Cast {
    private fun router(c: Context) = MediaRouter.getInstance(c)
    private fun selector() = MediaRouteSelector.Builder().addControlCategory(CastMediaControlIntent.categoryForCast(CastMediaControlIntent.DEFAULT_MEDIA_RECEIVER_APPLICATION_ID)).build()

    /** Null when Google Play services' Cast is unavailable on this device. */
    fun context(c: Context) = runCatching { CastContext.getSharedInstance(c) }.getOrNull()

    /** Calls back with the current Cast routes while the lambda's return handle is alive; call the returned function to stop. */
    fun watchRoutes(c: Context, onChange: (List<MediaRouter.RouteInfo>) -> Unit): () -> Unit {
        context(c) ?: return {}
        val r = router(c)
        val cb = object : MediaRouter.Callback() {
            fun push() = onChange(r.routes.filter { it.matchesSelector(selector()) && !it.isDefault })
            override fun onRouteAdded(m: MediaRouter, route: MediaRouter.RouteInfo) = push()
            override fun onRouteRemoved(m: MediaRouter, route: MediaRouter.RouteInfo) = push()
            override fun onRouteChanged(m: MediaRouter, route: MediaRouter.RouteInfo) = push()
        }
        r.addCallback(selector(), cb, MediaRouter.CALLBACK_FLAG_REQUEST_DISCOVERY)
        cb.push()
        return { r.removeCallback(cb) }
    }

    /** Reuse a session only when it already belongs to the selected route. */
    suspend fun connect(c: Context, route: MediaRouter.RouteInfo): CastSession {
        val manager = context(c)?.sessionManager ?: error("Cast is unavailable on this device")
        val router = router(c)
        val deviceId = route.extras?.let(CastDevice::getFromBundle)?.deviceId
        fun selected(session: CastSession) = router.selectedRoute.id == route.id &&
            (deviceId == null || session.castDevice?.deviceId == deviceId)
        manager.currentCastSession?.takeIf { it.isConnected && selected(it) }?.let { return it }
        val ready = CompletableDeferred<CastSession>()
        val listener = object : CastListener() {
            override fun onSessionStarted(session: CastSession, id: String) = accept(session)
            override fun onSessionResumed(session: CastSession, wasSuspended: Boolean) = accept(session)
            override fun onSessionStartFailed(session: CastSession, error: Int) = failed(error)
            override fun onSessionResumeFailed(session: CastSession, error: Int) = failed(error)

            private fun accept(session: CastSession) {
                if (selected(session)) ready.complete(session)
            }

            private fun failed(code: Int) {
                if (router.selectedRoute.id == route.id) {
                    ready.completeExceptionally(IllegalStateException("Receiver connection failed ($code)"))
                }
            }
        }
        manager.addSessionManagerListener(listener, CastSession::class.java)
        try {
            router.selectRoute(route)
            return withTimeoutOrNull(15_000) { ready.await() } ?: error("Receiver did not connect")
        } finally {
            manager.removeSessionManagerListener(listener, CastSession::class.java)
        }
    }

    suspend fun load(session: CastSession, url: String, hls: Boolean, title: String, startMs: Long) {
        val client = session.remoteMediaClient ?: error("Receiver is unavailable")
        val metadata = MediaMetadata(MediaMetadata.MEDIA_TYPE_MOVIE).apply { putString(MediaMetadata.KEY_TITLE, title) }
        val media = MediaInfo.Builder(url).setStreamType(MediaInfo.STREAM_TYPE_BUFFERED)
            .setContentType(if (hls) "application/x-mpegURL" else "video/mp4").setMetadata(metadata).build()
        val request = MediaLoadRequestData.Builder().setMediaInfo(media).setAutoplay(true).setCurrentTime(startMs).build()
        val pending = client.load(request)
        val accepted = CompletableDeferred<Boolean>()
        pending.setResultCallback { accepted.complete(it.status.isSuccess) }
        try {
            check(withTimeoutOrNull(15_000) { accepted.await() } == true) { "Receiver did not accept playback" }
        } finally {
            if (!accepted.isCompleted) pending.cancel()
        }
    }

    fun watchEnd(c: Context, session: CastSession, ended: () -> Unit): () -> Unit {
        val manager = context(c)?.sessionManager ?: return {}
        val listener = object : CastListener() {
            override fun onSessionEnded(current: CastSession, error: Int) {
                if (current === session) ended()
            }
        }
        manager.addSessionManagerListener(listener, CastSession::class.java)
        if (manager.currentCastSession !== session) ended()
        return { manager.removeSessionManagerListener(listener, CastSession::class.java) }
    }

    fun stop(c: Context, session: CastSession) {
        val manager = context(c)?.sessionManager ?: return
        if (manager.currentCastSession === session) manager.endCurrentSession(true)
    }

    private abstract class CastListener : SessionManagerListener<CastSession> {
        override fun onSessionStarting(session: CastSession) {}
        override fun onSessionStarted(session: CastSession, id: String) {}
        override fun onSessionStartFailed(session: CastSession, error: Int) {}
        override fun onSessionResuming(session: CastSession, id: String) {}
        override fun onSessionResumed(session: CastSession, wasSuspended: Boolean) {}
        override fun onSessionResumeFailed(session: CastSession, error: Int) {}
        override fun onSessionEnding(session: CastSession) {}
        override fun onSessionEnded(session: CastSession, error: Int) {}
        override fun onSessionSuspended(session: CastSession, reason: Int) {}
    }
}

/** HLS starts a new stream clock. Direct playback uses the title's original timeline. */
internal class CastTimeline(offer: Playback, private val requested: Double) {
    private val base = if (offer.mode == "hls") offer.start ?: requested else 0.0
    val receiverStartMs = if (offer.mode == "hls") 0L else (requested * 1000).toLong()
    fun position(receiverMs: Long?) = receiverMs?.takeIf { it >= 0 }?.let { base + it / 1000.0 } ?: requested
}
