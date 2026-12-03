package com.bilifan.mobile

import android.app.Activity
import android.app.Dialog
import android.os.Handler
import android.os.Looper
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import java.util.concurrent.atomic.AtomicBoolean

data class MobileLoginOutcome(
    val loggedIn: Boolean,
    val mid: Long?,
    val shouldResetChannel: Boolean
)

/**
 * 扫码/账号登录模态 Dialog：
 * 与隐藏通道共享 CookieManager，支持 clearSession 切号清会话并以 initialMid = 0L 重新认证。
 */
object BiliLoginDialog {
    private val openFlag = AtomicBoolean(false)

    private fun evaluateLoginTransition(initialMid: Long, currentMid: Long, sawLogout: Boolean): Boolean {
        if (currentMid <= 0L) return false
        if (initialMid <= 0L) return true
        return currentMid != initialMid || sawLogout
    }

    fun show(
        activity: Activity,
        clearSession: Boolean = false,
        onComplete: (MobileLoginOutcome) -> Unit
    ) {
        if (!openFlag.compareAndSet(false, true)) {
            onComplete(MobileLoginOutcome(loggedIn = false, mid = null, shouldResetChannel = false))
            return
        }

        val handler = Handler(Looper.getMainLooper())
        handler.post {
            try {
                val cm = CookieManager.getInstance()
                cm.setAcceptCookie(true)
                if (clearSession) {
                    cm.removeAllCookies(null)
                    cm.flush()
                }
                val initialMid = if (clearSession) 0L else readDedeUserId()
                var currentMid = initialMid
                var sawLogout = false
                var finished = false

                val dialog = Dialog(activity, android.R.style.Theme_DeviceDefault_Light_NoActionBar_Fullscreen)
                val wv = WebView(activity)
                if (!isAppDebuggable(activity)) {
                    WebView.setWebContentsDebuggingEnabled(false)
                }
                wv.settings.apply {
                    javaScriptEnabled = true
                    domStorageEnabled = true
                    allowFileAccess = false
                    allowContentAccess = false
                    mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                }
                cm.setAcceptThirdPartyCookies(wv, true)
                wv.webViewClient = object : WebViewClient() {
                    override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                        return !isAllowedLoginUrl(request?.url?.toString())
                    }
                }

                var pollRunnable: Runnable? = null
                fun finishOnce(outcome: MobileLoginOutcome) {
                    if (finished) return
                    finished = true
                    pollRunnable?.let { handler.removeCallbacks(it) }
                    openFlag.set(false)
                    try {
                        wv.stopLoading()
                        (wv.parent as? ViewGroup)?.removeView(wv)
                        wv.destroy()
                    } catch (_: Throwable) {
                    }
                    onComplete(outcome)
                }

                pollRunnable = object : Runnable {
                    override fun run() {
                        if (finished) return
                        currentMid = readDedeUserId()
                        if (initialMid > 0L && currentMid == 0L) {
                            sawLogout = true
                        }
                        if (evaluateLoginTransition(initialMid, currentMid, sawLogout)) {
                            cm.flush()
                            try {
                                dialog.dismiss()
                            } catch (_: Throwable) {
                            }
                            finishOnce(
                                MobileLoginOutcome(
                                    loggedIn = true,
                                    mid = currentMid,
                                    shouldResetChannel = true
                                )
                            )
                            return
                        }
                        handler.postDelayed(this, 500L)
                    }
                }

                dialog.setContentView(
                    wv,
                    ViewGroup.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT,
                        ViewGroup.LayoutParams.MATCH_PARENT
                    )
                )
                dialog.setCancelable(true)
                dialog.setOnDismissListener {
                    if (!finished) {
                        val latestMid = readDedeUserId()
                        currentMid = latestMid
                        if (initialMid > 0L && latestMid == 0L) {
                            sawLogout = true
                        }
                        if (evaluateLoginTransition(initialMid, latestMid, sawLogout)) {
                            cm.flush()
                            finishOnce(
                                MobileLoginOutcome(
                                    loggedIn = true,
                                    mid = latestMid,
                                    shouldResetChannel = true
                                )
                            )
                        } else {
                            val shouldReset = clearSession || (sawLogout && latestMid == 0L)
                            if (shouldReset) cm.flush()
                            finishOnce(
                                MobileLoginOutcome(
                                    loggedIn = false,
                                    mid = null,
                                    shouldResetChannel = shouldReset
                                )
                            )
                        }
                    }
                }

                dialog.show()
                wv.loadUrl("https://passport.bilibili.com/login")
                handler.postDelayed(pollRunnable, 1000L)
            } catch (_: Throwable) {
                openFlag.set(false)
                onComplete(MobileLoginOutcome(loggedIn = false, mid = null, shouldResetChannel = clearSession))
            }
        }
    }
}
