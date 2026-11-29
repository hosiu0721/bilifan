use url::Url;

pub const RAW_INPAGE_BUNDLE: &str =
    include_str!("../../../../packages/core/dist/inpage-bundle.iife.js");
pub const NONCE_PLACEHOLDER: &str = "__BF_NONCE__";

/// 隐藏通道窄白名单（M3-2）：与 capabilities/bili-channel.json 100% 对齐
pub fn is_allowed_channel_url(url: &Url) -> bool {
    if url.scheme() != "https" {
        return false;
    }
    matches!(
        url.host_str().map(|h| h.to_ascii_lowercase()).as_deref(),
        Some("www.bilibili.com" | "space.bilibili.com")
    )
}

/// 扫码登录窗白名单：允许 passport.bilibili.com 等 B 站 HTTPS 域名完成认证跳转
#[allow(dead_code)]
pub fn is_allowed_login_url(url: &Url) -> bool {
    if url.scheme() != "https" {
        return false;
    }
    match url.host_str() {
        Some(host) => {
            let h = host.to_ascii_lowercase();
            h == "bilibili.com" || h.ends_with(".bilibili.com")
        }
        None => false,
    }
}

/// 与 @bilifan/core retry-policy.ts 保持一致：写命令绝不重放
pub fn can_replay_command(cmd: &str, code: i64) -> bool {
    if matches!(cmd, "createGroup" | "setGroup" | "followUser") {
        return false;
    }
    !matches!(
        code,
        -101 | -111 | -400 | -404 | -992 | -352 | -412 | -799 | -995
    )
}

/// 登录成功判定（M3-5）：
/// - 初始未登录 → 出现有效 mid
/// - 初始已登录 → 切换为不同账号，或先退出登录再重新登录
#[allow(dead_code)]
pub fn evaluate_login_transition(initial_mid: u64, current_mid: u64, saw_logout: bool) -> bool {
    if current_mid == 0 {
        return false;
    }
    if initial_mid == 0 {
        return true;
    }
    current_mid != initial_mid || saw_logout
}

/// 构造注入 bili-channel 的双凭据闭包脚本（M3-2 加固版）：
/// 1. 用不可写/不可配置属性锁定 __bfBridgeInstalled 与 __bfDispatch；
/// 2. 仅捕获初始化期 __TAURI_INTERNALS__.invoke，禁止运行期回退；
/// 3. nonce 不匹配时直接 return，绝不调用 bf_channel_reply 暴露 REPLY_SECRET。
#[allow(dead_code)]
pub fn build_init_script(
    raw_bundle: &str,
    call_nonce: &str,
    reply_secret: &str,
) -> Result<String, String> {
    if !raw_bundle.contains(NONCE_PLACEHOLDER) {
        return Err(format!("注入脚本缺少凭据占位符 {NONCE_PLACEHOLDER}"));
    }
    if call_nonce.len() < 16 || call_nonce.contains(NONCE_PLACEHOLDER) {
        return Err("非法 call_nonce".to_string());
    }
    if reply_secret.len() < 16 {
        return Err("非法 reply_secret".to_string());
    }
    let replaced = raw_bundle.replace(NONCE_PLACEHOLDER, call_nonce);
    if replaced.contains(NONCE_PLACEHOLDER) {
        return Err("替换后仍残留未替换凭据占位符".to_string());
    }
    let call_nonce_js = serde_json::to_string(call_nonce).map_err(|e| e.to_string())?;
    let reply_secret_js = serde_json::to_string(reply_secret).map_err(|e| e.to_string())?;

    Ok(format!(
        r#"(() => {{
  'use strict';
  if (window.__bfBridgeInstalled) return;
  Object.defineProperty(window, '__bfBridgeInstalled', {{
    value: true,
    writable: false,
    configurable: false,
    enumerable: false
  }});
  const CALL_NONCE = {call_nonce_js};
  const REPLY_SECRET = {reply_secret_js};
  const capturedInvoke =
    window.__TAURI_INTERNALS__ && typeof window.__TAURI_INTERNALS__.invoke === 'function'
      ? window.__TAURI_INTERNALS__.invoke.bind(window.__TAURI_INTERNALS__)
      : null;
  {replaced}
  const origCall = typeof window.__bfCall === 'function' ? window.__bfCall : null;
  try {{ delete window.__bfCall; }} catch {{}}
  if (window.__bfCall !== undefined) {{
    try {{ window.__bfCall = undefined; }} catch {{}}
  }}
  Object.defineProperty(window, '__bfDispatch', {{
    value: async function (reqId, cmd, args, nonce) {{
      if (nonce !== CALL_NONCE) return;
      if (!capturedInvoke) return;
      let payload;
      if (!origCall) {{
        payload = {{ ok: false, error: {{ code: -992, message: '通道脚本未就绪' }} }};
      }} else {{
        try {{
          payload = await origCall(cmd, args || {{}}, nonce);
        }} catch (e) {{
          payload = {{ ok: false, error: {{ code: (e && e.code) || -1, message: (e && e.message) || String(e) }} }};
        }}
      }}
      try {{
        await capturedInvoke('bf_channel_reply', {{ reqId, replySecret: REPLY_SECRET, payload }});
      }} catch {{}}
    }},
    writable: false,
    configurable: false,
    enumerable: false
  }});
}})();"#
    ))
}

/// 构造注入 Android 同 Activity 隐藏子 WebView 的双凭据闭包脚本（M4）：
/// 1. 不可写/不可配置锁定 __bfBridgeInstalled 与 __bfDispatch；
/// 2. 捕获并立即删除全局 __bfAndroidBridge 与 __bfCall，防止页面脚本伪造回包或调用；
/// 3. 错误 nonce 直接 return，绝不向 @JavascriptInterface 暴露 REPLY_SECRET。
#[allow(dead_code)]
pub fn build_mobile_init_script(
    raw_bundle: &str,
    call_nonce: &str,
    reply_secret: &str,
) -> Result<String, String> {
    if !raw_bundle.contains(NONCE_PLACEHOLDER) {
        return Err(format!("注入脚本缺少凭据占位符 {NONCE_PLACEHOLDER}"));
    }
    if call_nonce.len() < 16 || call_nonce.contains(NONCE_PLACEHOLDER) {
        return Err("非法 call_nonce".to_string());
    }
    if reply_secret.len() < 16 {
        return Err("非法 reply_secret".to_string());
    }
    let replaced = raw_bundle.replace(NONCE_PLACEHOLDER, call_nonce);
    if replaced.contains(NONCE_PLACEHOLDER) {
        return Err("替换后仍残留未替换凭据占位符".to_string());
    }
    let call_nonce_js = serde_json::to_string(call_nonce).map_err(|e| e.to_string())?;
    let reply_secret_js = serde_json::to_string(reply_secret).map_err(|e| e.to_string())?;

    Ok(format!(
        r#"(() => {{
  'use strict';
  if (window.__bfBridgeInstalled) return;
  Object.defineProperty(window, '__bfBridgeInstalled', {{
    value: true,
    writable: false,
    configurable: false,
    enumerable: false
  }});
  const CALL_NONCE = {call_nonce_js};
  const REPLY_SECRET = {reply_secret_js};
  const bridge = window.__bfAndroidBridge;
  const postReply = bridge && typeof bridge.postReply === 'function' ? bridge.postReply.bind(bridge) : null;
  try {{ delete window.__bfAndroidBridge; }} catch {{}}
  if (window.__bfAndroidBridge !== undefined) {{
    try {{ window.__bfAndroidBridge = undefined; }} catch {{}}
  }}
  {replaced}
  const origCall = typeof window.__bfCall === 'function' ? window.__bfCall : null;
  try {{ delete window.__bfCall; }} catch {{}}
  if (window.__bfCall !== undefined) {{
    try {{ window.__bfCall = undefined; }} catch {{}}
  }}
  Object.defineProperty(window, '__bfDispatch', {{
    value: async function (reqId, cmd, args, nonce) {{
      if (nonce !== CALL_NONCE) return;
      if (!postReply) return;
      let payload;
      if (!origCall) {{
        payload = {{ ok: false, error: {{ code: -992, message: '通道脚本未就绪' }} }};
      }} else {{
        try {{
          payload = await origCall(cmd, args || {{}}, nonce);
        }} catch (e) {{
          payload = {{ ok: false, error: {{ code: (e && e.code) || -1, message: (e && e.message) || String(e) }} }};
        }}
      }}
      try {{
        postReply(String(reqId), REPLY_SECRET, JSON.stringify(payload));
      }} catch {{}}
    }},
    writable: false,
    configurable: false,
    enumerable: false
  }});
}})();"#
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn channel_url_whitelist_matches_capability_strictly() {
        assert!(is_allowed_channel_url(&Url::parse("https://www.bilibili.com/").unwrap()));
        assert!(is_allowed_channel_url(&Url::parse("https://space.bilibili.com/123").unwrap()));
        // 隐藏通道绝不允许跳往其他子域或非 https
        assert!(!is_allowed_channel_url(&Url::parse("https://passport.bilibili.com/login").unwrap()));
        assert!(!is_allowed_channel_url(&Url::parse("https://live.bilibili.com/").unwrap()));
        assert!(!is_allowed_channel_url(&Url::parse("http://www.bilibili.com/").unwrap()));
        assert!(!is_allowed_channel_url(&Url::parse("https://bilibili.com.evil.com/").unwrap()));
    }

    #[test]
    fn login_url_whitelist_allows_only_https_bilibili() {
        assert!(is_allowed_login_url(&Url::parse("https://passport.bilibili.com/login").unwrap()));
        assert!(is_allowed_login_url(&Url::parse("https://www.bilibili.com/").unwrap()));
        assert!(!is_allowed_login_url(&Url::parse("http://passport.bilibili.com/login").unwrap()));
        assert!(!is_allowed_login_url(&Url::parse("https://evil-bilibili.com/").unwrap()));
        assert!(!is_allowed_login_url(&Url::parse("file:///C:/Windows/win.ini").unwrap()));
    }

    #[test]
    fn write_commands_never_replay() {
        for code in [-1, -400, -412, -992, -995, 0, 500] {
            assert!(!can_replay_command("createGroup", code));
            assert!(!can_replay_command("setGroup", code));
            assert!(!can_replay_command("followUser", code));
        }
        assert!(can_replay_command("upVideos", -1));
        assert!(!can_replay_command("upVideos", -412));
        assert!(!can_replay_command("upVideos", -995));
    }

    #[test]
    fn init_script_hardens_closure_and_blocks_wrong_nonce_reply() {
        let script = build_init_script(
            RAW_INPAGE_BUNDLE,
            "0123456789abcdef0123456789abcdef",
            "fedcba9876543210fedcba9876543210",
        )
        .expect("build init script");
        assert!(!script.contains("__BF_NONCE__"));
        assert!(script.contains("'use strict';"));
        assert!(script.contains("delete window.__bfCall"));
        assert!(script.contains("window.__bfCall !== undefined"));
        assert!(script.contains("if (nonce !== CALL_NONCE) return;"));
        assert!(!script.contains("getInvoke"));
        assert!(script.contains("defineProperty(window, '__bfBridgeInstalled'"));
        assert!(script.contains("defineProperty(window, '__bfDispatch'"));

        let mobile_script = build_mobile_init_script(
            RAW_INPAGE_BUNDLE,
            "0123456789abcdef0123456789abcdef",
            "fedcba9876543210fedcba9876543210",
        )
        .expect("build mobile init script");
        assert!(!mobile_script.contains("__BF_NONCE__"));
        assert!(mobile_script.contains("'use strict';"));
        assert!(mobile_script.contains("delete window.__bfAndroidBridge"));
        assert!(mobile_script.contains("window.__bfAndroidBridge !== undefined"));
        assert!(mobile_script.contains("delete window.__bfCall"));
        assert!(mobile_script.contains("if (nonce !== CALL_NONCE) return;"));
    }

    #[test]
    fn login_transition_handles_cancel_switch_and_relogin() {
        // 初始未登录：扫码后拿到 mid → 成功
        assert!(!evaluate_login_transition(0, 0, false));
        assert!(evaluate_login_transition(0, 100, false));
        // 初始已登录 100：未换号取消关窗 → 不算成功
        assert!(!evaluate_login_transition(100, 100, false));
        // 初始已登录 100：换号为 200 → 成功
        assert!(evaluate_login_transition(100, 200, false));
        // 初始已登录 100：先登出又重新登录 100 → 成功
        assert!(!evaluate_login_transition(100, 0, true));
        assert!(evaluate_login_transition(100, 100, true));
    }
}
