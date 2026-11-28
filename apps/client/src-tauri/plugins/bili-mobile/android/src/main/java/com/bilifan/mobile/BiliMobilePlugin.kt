package com.bilifan.mobile

import android.app.Activity
import androidx.activity.result.ActivityResult
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import org.json.JSONObject
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicReference

@InvokeArg
class EnsureChannelArgs {
    var targetUrl: String = "https://www.bilibili.com/"
    var initScript: String = ""
    var callNonce: String = ""
    var replySecret: String = ""
}

@InvokeArg
class DispatchOnceArgs {
    var cmd: String = ""
    var args: JSObject? = null
    var timeoutMs: Long = 25000L
}

@InvokeArg
class KeepAwakeArgs {
    var enabled: Boolean = false
}

@InvokeArg
class SaveTextFileArgs {
    var filename: String = "bilifan-export.json"
    var content: String = ""
}

@InvokeArg
class ExternalUrlArgs {
    var url: String = ""
}

@TauriPlugin
class BiliMobilePlugin(private val activity: Activity) : Plugin(activity) {
    private val worker = Executors.newCachedThreadPool()
    private val channel = BiliChannelWebView(activity)
    private val pendingSaveContent = AtomicReference<String?>(null)

    @Command
    fun ensureChannel(invoke: Invoke) {
        val args = invoke.parseArgs(EnsureChannelArgs::class.java)
        worker.execute {
            try {
                channel.ensureReady(args.targetUrl, args.initScript, args.callNonce, args.replySecret)
                invoke.resolve(JSObject().put("ok", true))
            } catch (t: Throwable) {
                invoke.reject(t.message ?: "初始化 Android 通道失败")
            }
        }
    }

    @Command
    fun dispatchOnce(invoke: Invoke) {
        val args = invoke.parseArgs(DispatchOnceArgs::class.java)
        val argsJson = args.args?.toString() ?: "{}"
        worker.execute {
            try {
                val payloadStr = channel.dispatchOnce(args.cmd, argsJson, args.timeoutMs)
                val payloadObj = try {
                    JSObject(payloadStr)
                } catch (_: Throwable) {
                    JSObject(
                        JSONObject()
                            .put("ok", false)
                            .put("error", JSONObject().put("code", -1).put("message", "通道响应 JSON 解析失败"))
                            .toString()
                    )
                }
                invoke.resolve(JSObject().put("payload", payloadObj))
            } catch (t: Throwable) {
                invoke.reject(t.message ?: "Android 通道调用异常")
            }
        }
    }

    @Command
    fun closeChannel(invoke: Invoke) {
        worker.execute {
            try {
                channel.close()
                invoke.resolve(JSObject().put("ok", true))
            } catch (t: Throwable) {
                invoke.reject(t.message ?: "关闭 Android 通道失败")
            }
        }
    }

    @Command
    fun openLogin(invoke: Invoke) {
        BiliLoginDialog.show(activity) { outcome ->
            if (outcome.shouldResetChannel) {
                worker.execute { channel.close() }
            }
            val ret = JSObject()
                .put("loggedIn", outcome.loggedIn)
                .put("shouldResetChannel", outcome.shouldResetChannel)
            if (outcome.mid != null) {
                ret.put("mid", outcome.mid)
            }
            invoke.resolve(ret)
        }
    }

    @Command
    fun setKeepAwake(invoke: Invoke) {
        val args = invoke.parseArgs(KeepAwakeArgs::class.java)
        try {
            BiliSafHelper.setKeepAwake(activity, args.enabled)
            invoke.resolve(JSObject().put("ok", true))
        } catch (t: Throwable) {
            invoke.reject(t.message ?: "设置屏幕常亮失败")
        }
    }

    @Command
    fun openExternalUrl(invoke: Invoke) {
        val args = invoke.parseArgs(ExternalUrlArgs::class.java)
        try {
            BiliSafHelper.openExternalUrl(activity, args.url)
            invoke.resolve(JSObject().put("ok", true))
        } catch (t: Throwable) {
            invoke.reject(t.message ?: "打开外部链接失败")
        }
    }

    @Command
    fun saveTextFile(invoke: Invoke) {
        val args = invoke.parseArgs(SaveTextFileArgs::class.java)
        pendingSaveContent.set(args.content)
        val intent = BiliSafHelper.createSaveDocumentIntent(args.filename)
        startActivityForResult(invoke, intent, "onSaveTextResult")
    }

    @ActivityCallback
    fun onSaveTextResult(invoke: Invoke, result: ActivityResult) {
        val content = pendingSaveContent.getAndSet(null)
        val uri = if (result.resultCode == Activity.RESULT_OK) result.data?.data else null
        if (uri == null || content == null) {
            invoke.resolve(JSObject().put("canceled", true))
            return
        }
        worker.execute {
            try {
                BiliSafHelper.writeTextToUri(activity, uri, content)
                invoke.resolve(JSObject().put("canceled", false).put("path", uri.toString()))
            } catch (t: Throwable) {
                invoke.reject(t.message ?: "写入文件失败")
            }
        }
    }

    @Command
    fun openJsonFile(invoke: Invoke) {
        val intent = BiliSafHelper.createOpenJsonIntent()
        startActivityForResult(invoke, intent, "onOpenJsonResult")
    }

    @ActivityCallback
    fun onOpenJsonResult(invoke: Invoke, result: ActivityResult) {
        val uri = if (result.resultCode == Activity.RESULT_OK) result.data?.data else null
        if (uri == null) {
            invoke.resolve(JSObject().put("canceled", true))
            return
        }
        worker.execute {
            try {
                val (text, name) = BiliSafHelper.readTextFromUri(activity, uri)
                val ret = JSObject().put("canceled", false).put("text", text)
                if (name != null) ret.put("filename", name)
                invoke.resolve(ret)
            } catch (t: Throwable) {
                invoke.reject(t.message ?: "读取 JSON 文件失败")
            }
        }
    }
}
