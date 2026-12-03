package com.bilifan.mobile

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.provider.OpenableColumns
import android.view.WindowManager
import java.nio.charset.StandardCharsets
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit

object BiliSafHelper {
    fun isSafeExternalUrl(raw: String?): Boolean {
        if (raw.isNullOrBlank()) return false
        val uri = Uri.parse(raw)
        val scheme = uri.scheme?.lowercase() ?: return false
        if (scheme != "http" && scheme != "https") return false
        return !uri.host.isNullOrBlank()
    }

    fun openExternalUrl(activity: Activity, url: String) {
        if (!isSafeExternalUrl(url)) {
            throw IllegalArgumentException("仅允许打开含有效域名的 http/https 外部链接")
        }
        val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url)).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        val fut = CompletableFuture<Throwable?>()
        activity.runOnUiThread {
            try {
                activity.startActivity(intent)
                fut.complete(null)
            } catch (e: ActivityNotFoundException) {
                fut.complete(IllegalStateException("未找到可打开外部链接的系统浏览器"))
            } catch (t: Throwable) {
                fut.complete(t)
            }
        }
        val err = fut.get(10, TimeUnit.SECONDS)
        if (err != null) throw err
    }

    fun setKeepAwake(activity: Activity, enabled: Boolean) {
        activity.runOnUiThread {
            if (enabled) {
                activity.window?.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            } else {
                activity.window?.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            }
        }
    }

    fun createSaveDocumentIntent(filename: String): Intent {
        val mime = when {
            filename.endsWith(".zip", ignoreCase = true) -> "application/zip"
            filename.endsWith(".csv", ignoreCase = true) -> "text/csv"
            filename.endsWith(".json", ignoreCase = true) -> "application/json"
            else -> "text/plain"
        }
        return Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = mime
            putExtra(Intent.EXTRA_TITLE, filename)
        }
    }

    fun createOpenJsonIntent(): Intent {
        return Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = "*/*"
            putExtra(Intent.EXTRA_MIME_TYPES, arrayOf("application/json", "text/plain"))
        }
    }

    fun writeTextToUri(activity: Activity, uri: Uri, content: String) {
        writeBytesToUri(activity, uri, content.toByteArray(StandardCharsets.UTF_8))
    }

    fun writeBytesToUri(activity: Activity, uri: Uri, bytes: ByteArray) {
        activity.contentResolver.openOutputStream(uri)?.use { out ->
            out.write(bytes)
            out.flush()
        } ?: throw IllegalStateException("无法打开目标文件输出流")
    }

    fun readTextFromUri(activity: Activity, uri: Uri): Pair<String, String?> {
        val text = activity.contentResolver.openInputStream(uri)?.use { ins ->
            ins.readBytes().toString(StandardCharsets.UTF_8)
        } ?: throw IllegalStateException("无法打开所选文件输入流")

        var displayName: String? = null
        activity.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
            if (c.moveToFirst()) {
                val idx = c.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                if (idx >= 0) displayName = c.getString(idx)
            }
        }
        return text to displayName
    }
}
