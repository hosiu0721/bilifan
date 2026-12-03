use crate::models::*;
use serde::de::DeserializeOwned;
use serde_json::{json, Value};
use tauri::plugin::{PluginApi, PluginHandle};
use tauri::{AppHandle, Runtime};

#[cfg(target_os = "android")]
const PLUGIN_IDENTIFIER: &str = "com.bilifan.mobile";

pub fn init<R: Runtime, C: DeserializeOwned>(
    _app: &AppHandle<R>,
    api: PluginApi<R, C>,
) -> Result<BiliMobile<R>, String> {
    #[cfg(target_os = "android")]
    let handle = api
        .register_android_plugin(PLUGIN_IDENTIFIER, "BiliMobilePlugin")
        .map_err(|e| format!("注册 Android BiliMobilePlugin 失败: {e}"))?;
    #[cfg(not(target_os = "android"))]
    let handle = {
        let _ = api;
        return Err("bili-mobile 仅在 Android 平台可用".to_string());
    };
    Ok(BiliMobile(handle))
}

pub struct BiliMobile<R: Runtime>(PluginHandle<R>);

impl<R: Runtime> BiliMobile<R> {
    pub fn ensure_channel(&self, payload: MobileInitPayload) -> Result<(), String> {
        self.0
            .run_mobile_plugin::<Value>("ensureChannel", payload)
            .map(|_| ())
            .map_err(|e| format!("初始化 Android 通道失败: {e}"))
    }

    pub fn dispatch_once(&self, payload: MobileDispatchPayload) -> Result<Value, String> {
        let resp: MobileEnvelopeResponse = self
            .0
            .run_mobile_plugin("dispatchOnce", payload)
            .map_err(|e| format!("Android 通道调用失败: {e}"))?;
        Ok(resp.payload)
    }

    pub fn close_channel(&self) -> Result<(), String> {
        self.0
            .run_mobile_plugin::<Value>("closeChannel", json!({}))
            .map(|_| ())
            .map_err(|e| format!("关闭 Android 通道失败: {e}"))
    }

    pub fn open_login(&self, clear_session: bool) -> Result<MobileLoginResponse, String> {
        self.0
            .run_mobile_plugin("openLogin", MobileLoginPayload { clear_session })
            .map_err(|e| format!("打开 Android 登录窗口失败: {e}"))
    }

    pub fn set_keep_awake(&self, enabled: bool) -> Result<(), String> {
        self.0
            .run_mobile_plugin::<Value>("setKeepAwake", MobileKeepAwakePayload { enabled })
            .map(|_| ())
            .map_err(|e| format!("设置屏幕常亮失败: {e}"))
    }

    pub fn save_text_file(
        &self,
        filename: String,
        content: String,
    ) -> Result<MobileSaveFileResponse, String> {
        self.0
            .run_mobile_plugin("saveTextFile", MobileSaveFilePayload { filename, content })
            .map_err(|e| format!("保存文件失败: {e}"))
    }

    pub fn save_binary_file(
        &self,
        filename: String,
        data_base64: String,
    ) -> Result<MobileSaveFileResponse, String> {
        self.0
            .run_mobile_plugin(
                "saveBinaryFile",
                MobileSaveBinaryPayload {
                    filename,
                    data_base64,
                },
            )
            .map_err(|e| format!("保存二进制文件失败: {e}"))
    }

    pub fn open_json_file(&self) -> Result<MobileOpenJsonResponse, String> {
        self.0
            .run_mobile_plugin("openJsonFile", json!({}))
            .map_err(|e| format!("读取 JSON 文件失败: {e}"))
    }

    pub fn open_external_url(&self, url: String) -> Result<(), String> {
        self.0
            .run_mobile_plugin::<Value>("openExternalUrl", MobileExternalUrlPayload { url })
            .map(|_| ())
            .map_err(|e| format!("打开外部链接失败: {e}"))
    }
}
