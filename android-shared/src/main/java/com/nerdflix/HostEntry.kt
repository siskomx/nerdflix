package com.nerdflix.host

import android.app.Activity
import android.app.Application
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.content.Context
import android.content.Intent
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow

object HostEntry {
    private val lanAddress = MutableStateFlow<String?>(null)
    internal val sharingAddress = lanAddress.asStateFlow()
    private val destination = MutableStateFlow<String?>(null)
    internal val settingsDestination = destination.asStateFlow()
    internal data class RunningHost(val id: String, val origin: String)
    private val hosts = MutableStateFlow<RunningHost?>(null)
    internal val runningHost = hosts.asStateFlow()
    internal val loopbackOrigin: String? get() = hosts.value?.origin
    @Volatile internal var mode = LOCAL

    internal fun rememberAddresses(address: String?, lan: String?, hostId: String?) {
        val active = if (address != null && !hostId.isNullOrBlank()) RunningHost("local:$hostId", "http://$address") else null
        if (active != hosts.value) mode = LOCAL
        hosts.value = active
        rememberLanAddress(lan)
    }

    internal fun rememberLanAddress(lan: String?) { lanAddress.value = lan }

    internal fun isOwnLanAddress(address: String): Boolean = address == lanAddress.value

    private fun intent(context: Context) = Intent().setClassName(context, "com.nerdflix.host.ServerActivity")

    fun available(context: Context): Boolean {
        val component = intent(context).component ?: return false
        return try {
            context.packageManager.getActivityInfo(component, 0).enabled
        } catch (_: android.content.pm.PackageManager.NameNotFoundException) {
            false
        }
    }

    fun open(activity: Activity, requestCode: Int) {
        @Suppress("DEPRECATION")
        activity.startActivityForResult(intent(activity), requestCode)
    }

    internal fun openTvSettings(activity: Activity, pair: Boolean = false) {
        @Suppress("DEPRECATION")
        activity.startActivityForResult(intent(activity).putExtra(TV_SETTINGS, true).putExtra(PAIR, pair), REQUEST)
    }

    internal fun selectSettingsPage(label: String?) { destination.value = label }

    internal sealed interface Selection {
        data object Client : Selection
        class Local(val address: String, val device: String, val hostId: String, val mesh: Boolean) : Selection
    }

    internal fun selection(result: Intent?): Selection? {
        return when (result?.getStringExtra(MODE)) {
            CLIENT -> Selection.Client
            LOCAL, MESH -> {
                val running = hosts.value ?: return null
                val address = result.getStringExtra(ADDRESS)?.takeIf { it == running.origin } ?: return null
                val device = result.getStringExtra(DEVICE)?.takeIf { it.isNotBlank() } ?: return null
                val hostId = result.getStringExtra(HOST_ID)?.takeIf { "local:$it" == running.id } ?: return null
                Selection.Local(address, device, hostId, result.getStringExtra(MODE) == MESH)
            }
            else -> null
        }
    }

    private var tracking = false
    fun track(activity: Activity) {
        if (tracking || !available(activity)) return
        tracking = true
        val app = activity.application
        val main = Handler(Looper.getMainLooper())
        var visible = 0
        val stop = Runnable {
            if (visible == 0) app.stopService(Intent().setClassName(app, "com.nerdflix.host.ServerService"))
        }
        app.registerActivityLifecycleCallbacks(object : Application.ActivityLifecycleCallbacks {
            override fun onActivityStarted(activity: Activity) {
                visible++
                main.removeCallbacks(stop)
            }
            override fun onActivityStopped(activity: Activity) {
                visible = (visible - 1).coerceAtLeast(0)
                if (visible == 0) main.postDelayed(stop, 1000)
            }
            override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) {}
            override fun onActivityResumed(activity: Activity) {}
            override fun onActivityPaused(activity: Activity) {}
            override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) {}
            override fun onActivityDestroyed(activity: Activity) {}
        })
    }

    const val REQUEST = 620
    const val ADDRESS = "com.nerdflix.host.ADDRESS"
    const val HOST_ID = "com.nerdflix.host.HOST_ID"
    const val MODE = "com.nerdflix.host.MODE"
    const val LOCAL = "local"
    const val MESH = "mesh"
    const val CLIENT = "client"
    const val DEVICE = "com.nerdflix.host.DEVICE"
    internal const val TV_SETTINGS = "com.nerdflix.host.TV_SETTINGS"
    internal const val PAIR = "com.nerdflix.host.PAIR"
}
