pub mod models;

#[cfg(target_os = "android")]
mod mobile;

#[cfg(target_os = "android")]
pub use mobile::BiliMobile;

#[cfg(target_os = "android")]
use tauri::{
    plugin::{Builder, TauriPlugin},
    Manager, Runtime,
};

#[cfg(target_os = "android")]
pub trait BiliMobileExt<R: Runtime> {
    fn bili_mobile(&self) -> &BiliMobile<R>;
}

#[cfg(target_os = "android")]
impl<R: Runtime, T: Manager<R>> BiliMobileExt<R> for T {
    fn bili_mobile(&self) -> &BiliMobile<R> {
        self.state::<BiliMobile<R>>().inner()
    }
}

#[cfg(target_os = "android")]
pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("bili-mobile")
        .setup(|app, api| {
            let mobile_handle = mobile::init(app, api)?;
            app.manage(mobile_handle);
            Ok(())
        })
        .build()
}
