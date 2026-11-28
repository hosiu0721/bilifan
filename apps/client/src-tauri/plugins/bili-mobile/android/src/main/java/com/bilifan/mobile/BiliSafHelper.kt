package com.bilifan.mobile

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.provider.OpenableColumns
import android.view.WindowManager
import java.nio.charset.StandardCharsets

object BiliSafHelper {
    fun isSafeExternalUrl(raw: String?): Boolean {
        if (raw.isNullOrBlank()) return false
        val scheme = Uri.parse(raw).scheme?.lowercase() ?: return false
        return scheme == "http" || scheme == "https"
    }

    fun openExternalUrl(activity: Activity, url: String) {
        if (!isSafeExternalUrl(url)) {
            throw IllegalArgumentException("仅允许打开 http/https 外部链接")
        }
        val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url)).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        activity.startActivity(intent)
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
        activity.contentResolver.openOutputStream(uri)?.use { out ->
            out.write(content.toByteArray(StandardCharsets.UTF_8))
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
