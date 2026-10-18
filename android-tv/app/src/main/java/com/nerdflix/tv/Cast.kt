package com.nerdflix.tv

import android.content.Context
import androidx.mediarouter.media.MediaRouteSelector
import androidx.mediarouter.media.MediaRouter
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

    /** Selects the route; `ready` fires once the session is up. */
    fun connect(c: Context, route: MediaRouter.RouteInfo, ready: (CastSession) -> Unit) {
        val cc = context(c) ?: return
        val sm = cc.sessionManager
        sm.currentCastSession?.takeIf { it.isConnected }?.let { ready(it); return }
        val l = object : SessionManagerListener<CastSession> {
            override fun onSessionStarted(s: CastSession, id: String) { sm.removeSessionManagerListener(this, CastSession::class.java); ready(s) }
            override fun onSessionStartFailed(s: CastSession, e: Int) { sm.removeSessionManagerListener(this, CastSession::class.java) }
            override fun onSessionStarting(s: CastSession) {}; override fun onSessionResumed(s: CastSession, w: Boolean) {}; override fun onSessionResumeFailed(s: CastSession, e: Int) {}
            override fun onSessionEnded(s: CastSession, e: Int) {}; override fun onSessionEnding(s: CastSession) {}; override fun onSessionResuming(s: CastSession, id: String) {}; override fun onSessionSuspended(s: CastSession, r: Int) {}
        }
        sm.addSessionManagerListener(l, CastSession::class.java)
        router(c).selectRoute(route)
    }

    fun load(s: CastSession, url: String, hls: Boolean, title: String, startSec: Double) {
        val md = MediaMetadata(MediaMetadata.MEDIA_TYPE_MOVIE).apply { putString(MediaMetadata.KEY_TITLE, title) }
        val info = MediaInfo.Builder(url).setStreamType(MediaInfo.STREAM_TYPE_BUFFERED).setContentType(if (hls) "application/x-mpegURL" else "video/mp4").setMetadata(md).build()
        s.remoteMediaClient?.load(MediaLoadRequestData.Builder().setMediaInfo(info).setAutoplay(true).setCurrentTime((startSec * 1000).toLong()).build())
    }

    fun position(c: Context): Double = (context(c)?.sessionManager?.currentCastSession?.remoteMediaClient?.approximateStreamPosition ?: 0L) / 1000.0

    fun stop(c: Context) { context(c)?.sessionManager?.endCurrentSession(true) }
    fun casting(c: Context) = context(c)?.sessionManager?.currentCastSession?.isConnected == true
}
