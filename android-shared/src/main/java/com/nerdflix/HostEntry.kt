package com.nerdflix.host

import android.app.Activity
import android.app.Application
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.content.Context
import android.content.Intent

object HostEntry {
    @Volatile private var lanAddress: String? = null

    internal fun rememberLanAddress(address: String?) {
        lanAddress = address
    }

    internal fun isOwnLanAddress(address: String): Boolean = address == lanAddress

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
    const val DEVICE = "com.nerdflix.host.DEVICE"
}
