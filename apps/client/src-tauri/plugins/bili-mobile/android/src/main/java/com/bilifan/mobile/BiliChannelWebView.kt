package com.bilifan.mobile

import android.app.Activity
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import org.json.JSONObject
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

internal fun isAllowedChannelUrl(raw: String?): Boolean {
    if (raw.isNullOrBlank()) return false
    val uri = Uri.parse(raw)
    if (!"https".equals(uri.scheme, ignoreCase = true)) return false
    val host = uri.host?.lowercase() ?: return false
    return host == "www.bilibili.com" || host == "space.bilibili.com"
}

internal fun isAllowedLoginUrl(raw: String?): Boolean {
    if (raw.isNullOrBlank()) return false
    val uri = Uri.parse(raw)
    if (!"https".equals(uri.scheme, ignoreCase = true)) return false
    val host = uri.host?.lowercase() ?: return false
    return host == "bilibili.com" || host.endsWith(".bilibili.com")
}

internal fun readDedeUserId(): Long {
    val cookie = CookieManager.getInstance().getCookie("https://www.bilibili.com/") ?: return 0L
    for (part in cookie.split(";")) {
        val kv = part.trim().split("=", limit = 2)
        if (kv.size == 2 && kv[0].trim() == "DedeUserID") {
            return kv[1].trim().toLongOrNull()?.takeIf { it > 0L } ?: 0L
        }
    }
    return 0L
}

class BiliChannelWebView(private val activity: Activity) {
    private val mainHandler = Handler(Looper.getMainLooper())
    private val lifecycleLock = ReentrantLock()
    private val pending = ConcurrentHashMap<String, CompletableFuture<String>>()

    @Volatile private var webView: WebView? = null
    @Volatile private var ready: Boolean = false
    @Volatile private var callNonce: String = ""
    @Volatile private var replySecret: String = ""
    @Volatile private var initScript: String = ""
    @Volatile private var currentUrl: String = ""

    private inner class ReplyBridge {
        @JavascriptInterface
        fun postReply(reqId: String?, secret: String?, payloadJson: String?) {
            if (reqId.isNullOrEmpty() || secret.isNullOrEmpty() || payloadJson == null) return
            if (!isAllowedChannelUrl(currentUrl)) return
            val expected = replySecret
            if (expected.isEmpty()) return
            val okSecret = MessageDigest.isEqual(
                expected.toByteArray(StandardCharsets.UTF_8),
                secret.toByteArray(StandardCharsets.UTF_8)
            )
            if (!okSecret) return
            pending.remove(reqId)?.complete(payloadJson)
        }
    }

    private fun <T> runOnUiSync(block: () -> T): T {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            return block()
        }
        val fut = CompletableFuture<T>()
        mainHandler.post {
            try {
                fut.complete(block())
            } catch (t: Throwable) {
                fut.completeExceptionally(t)
            }
        }
        return fut.get(15, TimeUnit.SECONDS)
    }

    private fun errorEnvelope(code: Int, message: String): String {
        val err = JSONObject().put("code", code).put("message", message)
        return JSONObject().put("ok", false).put("error", err).toString()
    }

    private fun destroyLocked() {
        ready = false
        callNonce = ""
        replySecret = ""
        initScript = ""
        currentUrl = ""
        val aborted = errorEnvelope(-992, "通道已重置或关闭")
        for ((k, fut) in pending) {
            pending.remove(k)?.complete(aborted)
        }
        val old = webView
        webView = null
        if (old != null) {
            runOnUiSync {
                (old.parent as? ViewGroup)?.removeView(old)
                old.stopLoading()
                old.removeJavascriptInterface("__bfAndroidBridge")
                old.destroy()
            }
        }
    }

    fun ensureReady(targetUrl: String, script: String, nonce: String, secret: String) {
        lifecycleLock.withLock {
            if (ready && webView != null && callNonce.isNotEmpty()) {
                return
            }
            if (!isAllowedChannelUrl(targetUrl)) {
                throw IllegalArgumentException("目标地址不在隐藏通道 HTTPS 白名单内")
            }
            destroyLocked()
            callNonce = nonce
            replySecret = secret
            initScript = script
            currentUrl = targetUrl

            val wv = runOnUiSync {
                val created = WebView(activity)
                WebView.setWebContentsDebuggingEnabled(false)
                created.settings.apply {
                    javaScriptEnabled = true
                    domStorageEnabled = true
                    allowFileAccess = false
                    allowContentAccess = false
                    mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                }
                val cm = CookieManager.getInstance()
                cm.setAcceptCookie(true)
                cm.setAcceptThirdPartyCookies(created, true)

                created.alpha = 0f
                // 严禁使用 View.GONE，防止部分国产 Chromium WebView 冻结回调
                created.visibility = View.INVISIBLE
                created.addJavascriptInterface(ReplyBridge(), "__bfAndroidBridge")
                created.webViewClient = object : WebViewClient() {
                    override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                        val dest = request?.url?.toString()
                        return !isAllowedChannelUrl(dest)
                    }

                    override fun onPageStarted(view: WebView?, url: String?, favicon: android.graphics.Bitmap?) {
                        if (url != null) currentUrl = url
                        if (isAllowedChannelUrl(url)) {
                            view?.evaluateJavascript(initScript, null)
                        }
                    }

                    override fun onPageFinished(view: WebView?, url: String?) {
                        if (url != null) currentUrl = url
                        if (isAllowedChannelUrl(url)) {
                            view?.evaluateJavascript(initScript, null)
                        }
                    }
                }
                val root = activity.window?.decorView as? ViewGroup
                    ?: throw IllegalStateException("无法获取 Activity 根视图")
                root.addView(created, FrameLayout.LayoutParams(1, 1))
                created.loadUrl(targetUrl)
                created
            }
            webView = wv

            for (attempt in 0 until 20) {
                val probeStr = dispatchInternal(wv, "ping", "{}", 500L)
                val ok = try {
                    JSONObject(probeStr).optBoolean("ok", false)
                } catch (_: Throwable) {
                    false
                }
                if (ok) {
                    ready = true
                    return
                }
                Thread.sleep(250L)
            }

            destroyLocked()
            throw IllegalStateException("隐藏数据通道初始化超时")
        }
    }

    private fun dispatchInternal(wv: WebView, cmd: String, argsJson: String, timeoutMs: Long): String {
        val nonce = callNonce
        if (nonce.isEmpty()) return errorEnvelope(-992, "通道尚未初始化")
        val reqId = UUID.randomUUID().toString().replace("-", "")
        val fut = CompletableFuture<String>()
        pending[reqId] = fut

        val js = "if (typeof window.__bfDispatch === 'function') { void window.__bfDispatch(" +
            "${JSONObject.quote(reqId)}, ${JSONObject.quote(cmd)}, $argsJson, ${JSONObject.quote(nonce)}); }"
        try {
            runOnUiSync {
                wv.evaluateJavascript(js, null)
            }
        } catch (t: Throwable) {
            pending.remove(reqId)
            return errorEnvelope(-992, "投递 Android 通道指令失败: ${t.message}")
        }

        return try {
            fut.get(timeoutMs, TimeUnit.MILLISECONDS)
        } catch (_: java.util.concurrent.TimeoutException) {
            pending.remove(reqId)
            errorEnvelope(-995, "指令 $cmd 执行超时")
        } catch (t: Throwable) {
            pending.remove(reqId)
            errorEnvelope(-992, "通道调用中断: ${t.message}")
        }
    }

    fun dispatchOnce(cmd: String, argsJson: String, timeoutMs: Long): String {
        val wv = webView
        if (!ready || wv == null) {
            return errorEnvelope(-992, "通道尚未初始化")
        }
        return dispatchInternal(wv, cmd, argsJson, timeoutMs)
    }

    fun close() {
        lifecycleLock.withLock {
            destroyLocked()
        }
    }
}
