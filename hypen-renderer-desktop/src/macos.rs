//! macOS-specific Core Animation layer tweaks.
//!
//! Eliminates the live-resize "flash with diff sizing" by reaching the
//! `CAMetalLayer` that wgpu / `raw-window-metal` set up under the
//! NSView and toggling two properties:
//!
//! - **`presentsWithTransaction = YES`** — the canonical macOS fix.
//!   `[CAMetalDrawable present]` is fire-and-forget by default; with
//!   this flag the present is queued inside the next CATransaction
//!   commit, so AppKit's compositor holds the previous frame's
//!   contents until our new frame is available. Without it, the OS
//!   composites the prior swapchain image stretched to the new window
//!   size during the gap between the resize event and our present.
//! - **`contentsGravity = kCAGravityTopLeft`** — defines what happens
//!   to the layer's existing contents when `bounds` change. Default
//!   `kCAGravityResize` stretches; `TopLeft` pins to the top-left so
//!   any visible artifact is a clean tear of empty space rather than
//!   a stretched image.
//!
//! `raw-window-metal` (which wgpu-hal-metal uses) creates the
//! `CAMetalLayer` as a *sublayer* of the NSView's main `CALayer`
//! [^1] — so we walk the view's layer tree and apply the flags to any
//! sublayer that actually responds as a `CAMetalLayer`. That keeps us
//! safe under non-Metal backends (Vulkan via MoltenVK, etc.) where
//! the layer tree contains no `CAMetalLayer`.
//!
//! Re-applied on every `Gpu::resize` because some wgpu paths
//! reconfigure the surface in a way that re-creates the underlying
//! drawable; the layer pointer itself survives, but it costs nothing
//! to set the flag again and guards against future regressions.
//!
//! [^1]: see `wgpu-hal/src/metal/surface.rs` and the
//! "reasoning-behind-creating-a-sublayer" link inside it.

use objc2::msg_send;
use objc2::runtime::AnyObject;
use objc2_quartz_core::{kCAGravityTopLeft, CAMetalLayer, CATransaction};
use raw_window_handle::{HasWindowHandle, RawWindowHandle};
use winit::window::Window;

/// Tighten the CAMetalLayer's resize semantics. Best-effort: silently
/// no-ops on non-AppKit handles (shouldn't happen on macOS) and on
/// non-Metal backends (no `CAMetalLayer` in the sublayer tree).
pub fn configure_window_layer(window: &Window) {
    let Ok(handle) = window.window_handle() else {
        return;
    };
    let RawWindowHandle::AppKit(h) = handle.as_raw() else {
        return;
    };
    let ns_view: *mut AnyObject = h.ns_view.as_ptr().cast();
    if ns_view.is_null() {
        return;
    }
    // Safety: `ns_view` is the live NSView for the winit window; the
    // selectors below are part of NSView / CALayer / CAMetalLayer's
    // public API. We ignore the layer if it isn't a CAMetalLayer.
    unsafe {
        let root_layer: *mut AnyObject = msg_send![ns_view, layer];
        if root_layer.is_null() {
            return;
        }
        apply_flags_recursive(root_layer);
    }
}

/// Commit the Core Animation transaction that now holds this frame's
/// drawable.
///
/// With `presentsWithTransaction = YES` (see [`configure_window_layer`])
/// `[drawable present]` does not reach the screen on its own: it rides the
/// next CATransaction commit. AppKit commits one while it handles input, so
/// frames painted from a mouse or key event appeared at once, but a frame
/// painted from a background wake (`AppEvent::Wake`: server patches, image
/// fetches) stayed invisible until the next input event. Clicking `+` in a
/// remote app left the old count on screen until the mouse moved. Flushing
/// here commits the pending implicit transaction right after the present,
/// whatever woke the loop. Call it on the main thread, after a successful
/// present.
pub fn flush_presented_frame() {
    CATransaction::flush();
}

/// Walk a CALayer + sublayers, set the present-with-transaction flag
/// on every node that is actually a `CAMetalLayer`. We don't gate on
/// the parent layer's class because raw-window-metal occasionally
/// nests the Metal layer under one or two intermediates.
unsafe fn apply_flags_recursive(layer: *mut AnyObject) {
    if layer.is_null() {
        return;
    }
    // `respondsToSelector:` is the cheapest way to ask "are you a
    // CAMetalLayer?" without importing the full class chain — and it
    // covers any future subclass too. `setPresentsWithTransaction:`
    // is unique to CAMetalLayer.
    let sel = objc2::sel!(setPresentsWithTransaction:);
    let responds: bool = msg_send![layer, respondsToSelector: sel];
    if responds {
        // Promote the raw pointer to a typed CAMetalLayer ref. We
        // don't take ownership (no retain) — the NSView keeps the
        // layer alive for the lifetime of the window.
        let metal_layer: &CAMetalLayer = &*(layer as *const CAMetalLayer);
        metal_layer.setPresentsWithTransaction(true);
        metal_layer.setContentsGravity(kCAGravityTopLeft);
    }
    // Recurse into sublayers regardless — the CAMetalLayer raw-window-metal
    // creates is itself a sublayer of the view's root CALayer.
    let sublayers: *mut AnyObject = msg_send![layer, sublayers];
    if sublayers.is_null() {
        return;
    }
    let count: usize = msg_send![sublayers, count];
    for i in 0..count {
        let child: *mut AnyObject = msg_send![sublayers, objectAtIndex: i];
        apply_flags_recursive(child);
    }
}

/// Merge the window's title bar into the content, Safari-style:
///
/// - **`titlebarAppearsTransparent = YES`** — the title bar's chrome
///   background goes away so the app's own pixels show through.
/// - **`titleVisibility = Hidden`** — drop the centered title text.
/// - **`NSWindowStyleMaskFullSizeContentView`** — the content view
///   grows up under the title bar so the app draws edge-to-edge; the
///   traffic lights float over the top-left of the content. The window
///   still has a (transparent) title bar, so its height stays draggable
///   and the traffic lights stay live.
///
/// The app must inset its own top-left chrome so nothing important
/// hides behind the traffic lights — the browser shell does this with a
/// top pad on its toolbar.
pub fn configure_unified_titlebar(window: &Window) {
    let Ok(handle) = window.window_handle() else {
        return;
    };
    let RawWindowHandle::AppKit(h) = handle.as_raw() else {
        return;
    };
    let ns_view: *mut AnyObject = h.ns_view.as_ptr().cast();
    if ns_view.is_null() {
        return;
    }
    // Safety: `ns_view` is the live NSView; `window` returns its
    // owning NSWindow. All selectors below are public NSWindow API.
    unsafe {
        let ns_window: *mut AnyObject = msg_send![ns_view, window];
        if ns_window.is_null() {
            return;
        }
        let _: () = msg_send![ns_window, setTitlebarAppearsTransparent: true];
        // NSWindowTitleVisibilityHidden = 1.
        let _: () = msg_send![ns_window, setTitleVisibility: 1isize];
        // OR in NSWindowStyleMaskFullSizeContentView (1 << 15) while
        // preserving the existing titled / closable / resizable bits.
        let mask: usize = msg_send![ns_window, styleMask];
        const FULL_SIZE_CONTENT_VIEW: usize = 1 << 15;
        let _: () = msg_send![ns_window, setStyleMask: mask | FULL_SIZE_CONTENT_VIEW];
    }
}

/// Hide the close / minimise / zoom buttons, for an app that draws its own
/// window controls (see `DesktopApp::chromeless`). The window stays a
/// titled, resizable NSWindow — rounded corners, shadow and edge resizing
/// are kept — it just shows no buttons of its own.
/// The NSWindow behind a winit window.
unsafe fn ns_window_of(window: &Window) -> Option<*mut AnyObject> {
    let handle = window.window_handle().ok()?;
    let RawWindowHandle::AppKit(h) = handle.as_raw() else {
        return None;
    };
    let ns_view: *mut AnyObject = h.ns_view.as_ptr().cast();
    if ns_view.is_null() {
        return None;
    }
    let ns_window: *mut AnyObject = msg_send![ns_view, window];
    (!ns_window.is_null()).then_some(ns_window)
}

/// Paint the window itself (what shows wherever the content has not been
/// drawn yet — the strip uncovered while the window grows) in the app's
/// own background colour instead of the system's white.
pub fn set_window_background(window: &Window, rgb: [u8; 3]) {
    // Safety: public NSColor / NSWindow API on the live window.
    unsafe {
        let Some(ns_window) = ns_window_of(window) else {
            return;
        };
        let (r, g, b) = (rgb[0] as f64 / 255.0, rgb[1] as f64 / 255.0, rgb[2] as f64 / 255.0);
        let color: *mut AnyObject = msg_send![
            objc2::class!(NSColor),
            colorWithSRGBRed: r,
            green: g,
            blue: b,
            alpha: 1.0f64
        ];
        if !color.is_null() {
            let _: () = msg_send![ns_window, setBackgroundColor: color];
        }
    }
}

/// Fill the screen's usable area at once, or go back to the frame the
/// window had before — the system's own zoom animates the frame, and an
/// app that draws its own chrome repaints at every step of it. `restore`
/// holds the frame to return to while the window is maximised.
pub fn toggle_maximize(window: &Window, restore: &mut Option<objc2_foundation::NSRect>) {
    // Safety: public NSWindow / NSScreen API on the live window.
    unsafe {
        let Some(ns_window) = ns_window_of(window) else {
            return;
        };
        let target = match restore.take() {
            Some(frame) => frame,
            None => {
                let screen: *mut AnyObject = msg_send![ns_window, screen];
                if screen.is_null() {
                    return;
                }
                let current: objc2_foundation::NSRect = msg_send![ns_window, frame];
                *restore = Some(current);
                msg_send![screen, visibleFrame]
            }
        };
        let _: () = msg_send![ns_window, setFrame: target, display: true];
    }
}

pub fn hide_window_buttons(window: &Window) {
    let Ok(handle) = window.window_handle() else {
        return;
    };
    let RawWindowHandle::AppKit(h) = handle.as_raw() else {
        return;
    };
    let ns_view: *mut AnyObject = h.ns_view.as_ptr().cast();
    if ns_view.is_null() {
        return;
    }
    // Safety: as in `configure_unified_titlebar`; `standardWindowButton:`
    // and `setHidden:` are public NSWindow / NSView API.
    unsafe {
        let ns_window: *mut AnyObject = msg_send![ns_view, window];
        if ns_window.is_null() {
            return;
        }
        // NSWindowCloseButton = 0, NSWindowMiniaturizeButton = 1, NSWindowZoomButton = 2.
        for kind in 0usize..3 {
            let button: *mut AnyObject = msg_send![ns_window, standardWindowButton: kind];
            if !button.is_null() {
                let _: () = msg_send![button, setHidden: true];
            }
        }
    }
}
