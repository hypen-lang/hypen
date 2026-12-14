//! wgpu surface management + Vello scene compositor.
//!
//! Replaces the Phase 1 hand-rolled CPU-pixmap upload + fullscreen
//! blit with [`vello`], which encodes a 2D [`Scene`](vello::Scene)
//! into wgpu compute + render passes and rasterises directly on the
//! GPU. The painter side now emits Vello scene commands instead of
//! per-pixel writes; on a modern GPU per-frame paint cost moves off
//! the main thread entirely.
//!
//! Vello 0.10 uses wgpu 29; that's what we depend on too.
//! Vello's compute pipeline writes to an intermediate
//! `Rgba8Unorm + STORAGE_BINDING` texture; a `TextureBlitter` then
//! copies that intermediate into the real surface texture (which
//! may be BGRA / sRGB / whatever the platform prefers).
//! [`vello::util::RenderContext`] does this bookkeeping for us — we
//! own one per `Gpu` instance.

use std::path::Path;
use std::path::PathBuf;
use std::sync::Arc;
use vello::util::{RenderContext, RenderSurface};
use vello::{AaConfig, AaSupport, Renderer, RendererOptions, Scene};
use winit::window::Window;

/// Result of one swapchain present attempt.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PresentStatus {
    /// A frame reached the compositor.
    Presented,
    /// The surface could not provide a drawable yet. The caller should retry
    /// after a short delay; this is normal around minimise/restore, Spaces,
    /// display changes, and live surface reconfiguration.
    Retry(SurfaceRetryReason),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SurfaceRetryReason {
    Lost,
    Outdated,
    Timeout,
    Occluded,
    Validation,
}

pub struct Gpu {
    /// Vello's render-context owns the wgpu device / queue / adapter
    /// used for the surface. We borrow them out via `device()` /
    /// `queue()` for the painter.
    pub render_ctx: RenderContext,
    pub surface: RenderSurface<'static>,
    pub size: (u32, u32),
    /// One Vello renderer per device. Reused across `present`.
    renderer: Renderer,
    /// Page background — clears the surface each frame. Matches the
    /// `0xfb fbfd` the CPU painter used.
    base_color: vello::peniko::Color,
    /// Persistent wgpu pipeline cache. Initialised from disk in
    /// `new()` and written back in `Drop` so cold-start shader
    /// compilation reuses prior work across launches. `None` if the
    /// platform cache directory can't be resolved or the backend
    /// doesn't support pipeline caches (Metal: no-op, Vulkan / D3D12:
    /// real win). Held as `Option` so callers can drop it via
    /// `Drop` without panicking on the no-op case.
    pipeline_cache: Option<wgpu::PipelineCache>,
}

impl Gpu {
    pub async fn new(window: Arc<Window>) -> Self {
        let inner = window.inner_size();
        let size = (inner.width.max(1), inner.height.max(1));
        let mut render_ctx = RenderContext::new();
        let surface = render_ctx
            .create_surface(window.clone(), size.0, size.1, wgpu::PresentMode::Fifo)
            .await
            .expect("create vello surface");
        // macOS: tell the CAMetalLayer to commit presents inside a
        // CATransaction (eliminates the live-resize stretch flash —
        // see `crate::macos`). When the flag is set, wgpu-hal-metal's
        // present already calls `waitUntilScheduled` internally before
        // `[drawable present]`, so we don't add our own GPU sync.
        // No-op on other platforms / non-Metal backends.
        #[cfg(target_os = "macos")]
        crate::macos::configure_window_layer(&window);
        let dev_id = surface.dev_id;
        let device = &render_ctx.devices[dev_id].device;
        // The on-screen painter only uses `AaConfig::Area` (see
        // `present()` below). `AaSupport::all()` would also compile
        // Vello's MSAA8 + MSAA16 pipelines and allocate their
        // intermediate buffers — ~15-25 MB of permanent overhead for
        // shaders + buffers that never run. `area_only()` is the
        // smallest pipeline footprint Vello supports.
        let pipeline_cache = load_pipeline_cache(device);
        let renderer = Renderer::new(
            device,
            RendererOptions {
                use_cpu: false,
                antialiasing_support: AaSupport::area_only(),
                num_init_threads: std::num::NonZeroUsize::new(1),
                pipeline_cache: pipeline_cache.clone(),
            },
        )
        .expect("vello renderer");
        Self {
            render_ctx,
            surface,
            size,
            renderer,
            base_color: vello::peniko::Color::from_rgba8(0xfb, 0xfb, 0xfd, 0xff),
            pipeline_cache,
        }
    }

    pub fn device(&self) -> &wgpu::Device {
        &self.render_ctx.devices[self.surface.dev_id].device
    }

    pub fn queue(&self) -> &wgpu::Queue {
        &self.render_ctx.devices[self.surface.dev_id].queue
    }

    /// The colour the surface is cleared to before the app's content.
    pub fn set_base_color(&mut self, rgb: [u8; 3]) {
        self.base_color = vello::peniko::Color::from_rgba8(rgb[0], rgb[1], rgb[2], 0xff);
    }

    /// The device, for work done outside a frame (canvas textures).
    pub(crate) fn device_owned(&self) -> wgpu::Device {
        self.device().clone()
    }

    /// Run every `GpuCanvas` shader into its texture, ready for the scene
    /// that draws them to be presented.
    pub(crate) fn render_canvases(
        &mut self,
        canvases: &mut crate::gpu_canvas::GpuCanvases,
        specs: &[crate::gpu_canvas::CanvasSpec],
        pointer: crate::gpu_canvas::Pointer,
    ) {
        let handle = &self.render_ctx.devices[self.surface.dev_id];
        canvases.render(&handle.device, &handle.queue, &mut self.renderer, specs, pointer);
    }

    pub fn resize(&mut self, w: u32, h: u32) {
        if w == 0 || h == 0 {
            return;
        }
        self.size = (w, h);
        self.render_ctx.resize_surface(&mut self.surface, w, h);
    }

    /// Render `scene` to the next surface texture and present it.
    /// `scene` is owned by the caller (the painter); the painter
    /// rebuilds it per frame from `LayoutPass.items`.
    pub(crate) fn present(&mut self, scene: &Scene) -> Result<PresentStatus, &'static str> {
        let device_handle = &self.render_ctx.devices[self.surface.dev_id];
        let device = &device_handle.device;
        let queue = &device_handle.queue;

        let surface_texture = match self.surface.surface.get_current_texture() {
            wgpu::CurrentSurfaceTexture::Success(t)
            | wgpu::CurrentSurfaceTexture::Suboptimal(t) => t,
            wgpu::CurrentSurfaceTexture::Lost => {
                self.surface.surface.configure(device, &self.surface.config);
                return Ok(PresentStatus::Retry(SurfaceRetryReason::Lost));
            }
            wgpu::CurrentSurfaceTexture::Outdated => {
                self.surface.surface.configure(device, &self.surface.config);
                return Ok(PresentStatus::Retry(SurfaceRetryReason::Outdated));
            }
            wgpu::CurrentSurfaceTexture::Timeout => {
                return Ok(PresentStatus::Retry(SurfaceRetryReason::Timeout));
            }
            wgpu::CurrentSurfaceTexture::Occluded => {
                return Ok(PresentStatus::Retry(SurfaceRetryReason::Occluded));
            }
            wgpu::CurrentSurfaceTexture::Validation => {
                return Ok(PresentStatus::Retry(SurfaceRetryReason::Validation));
            }
        };
        let params = vello::RenderParams {
            base_color: self.base_color,
            width: self.size.0,
            height: self.size.1,
            antialiasing_method: AaConfig::Area,
        };
        // 1. Vello renders into the intermediate Rgba8Unorm texture.
        self.renderer
            .render_to_texture(device, queue, scene, &self.surface.target_view, &params)
            .map_err(|_| "vello render failed")?;
        // 2. Blit the intermediate into the real swapchain image.
        let surface_view = surface_texture
            .texture
            .create_view(&wgpu::TextureViewDescriptor::default());
        let mut encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("hypen-desktop blit"),
        });
        self.surface.blitter.copy(
            device,
            &mut encoder,
            &self.surface.target_view,
            &surface_view,
        );
        queue.submit(Some(encoder.finish()));
        // On macOS with `presentsWithTransaction = YES`, wgpu-hal-metal
        // calls `commandBuffer.waitUntilScheduled` then `[drawable
        // present]` inside this call — that's the synchronisation we
        // need with AppKit's compositor. No additional GPU sync.
        surface_texture.present();
        // Drive wgpu's internal resource tracker. Without this, each
        // frame's command encoder, bind groups, and Vello's intermediate
        // compute buffers stay alive in the device's pending-work list
        // until *something* polls — long-running sessions accumulate
        // hundreds of MB → GB of dead-but-tracked GPU and CPU shadow
        // memory. `PollType::Poll` returns immediately if the GPU is
        // still busy; we don't need to wait.
        if let Err(e) = device.poll(wgpu::PollType::Poll) {
            log::warn!("device poll failed: {e:?}");
        }
        Ok(PresentStatus::Presented)
    }

    /// Render the current Vello scene into a readable RGBA texture and save a
    /// chrome-free PNG. `output_size` is logical; a HiDPI physical frame is
    /// downsampled so screenshot dimensions stay stable across displays.
    pub fn capture_scene_png(
        &mut self,
        scene: &Scene,
        path: &Path,
        output_size: (u32, u32),
    ) -> Result<(), String> {
        let device_handle = &self.render_ctx.devices[self.surface.dev_id];
        let device = &device_handle.device;
        let queue = &device_handle.queue;
        let (width, height) = self.size;

        let texture = device.create_texture(&wgpu::TextureDescriptor {
            label: Some("hypen-desktop screenshot texture"),
            size: wgpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba8Unorm,
            usage: wgpu::TextureUsages::STORAGE_BINDING
                | wgpu::TextureUsages::TEXTURE_BINDING
                | wgpu::TextureUsages::COPY_SRC,
            view_formats: &[],
        });
        let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
        let params = vello::RenderParams {
            base_color: self.base_color,
            width,
            height,
            antialiasing_method: AaConfig::Area,
        };
        self.renderer
            .render_to_texture(device, queue, scene, &view, &params)
            .map_err(|error| format!("Vello screenshot render failed: {error}"))?;

        let unpadded_bytes_per_row = width * 4;
        let alignment = wgpu::COPY_BYTES_PER_ROW_ALIGNMENT;
        let padded_bytes_per_row = unpadded_bytes_per_row.div_ceil(alignment) * alignment;
        let buffer = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("hypen-desktop screenshot readback"),
            size: u64::from(padded_bytes_per_row) * u64::from(height),
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });
        let mut encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("hypen-desktop screenshot copy"),
        });
        encoder.copy_texture_to_buffer(
            wgpu::TexelCopyTextureInfo {
                texture: &texture,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            wgpu::TexelCopyBufferInfo {
                buffer: &buffer,
                layout: wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(padded_bytes_per_row),
                    rows_per_image: Some(height),
                },
            },
            wgpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
        );
        let submission = queue.submit(Some(encoder.finish()));
        let (sender, receiver) = std::sync::mpsc::sync_channel(1);
        buffer
            .slice(..)
            .map_async(wgpu::MapMode::Read, move |result| {
                let _ = sender.send(result.map_err(|error| error.to_string()));
            });
        device
            .poll(wgpu::PollType::Wait {
                submission_index: Some(submission),
                timeout: Some(std::time::Duration::from_secs(10)),
            })
            .map_err(|error| format!("screenshot GPU wait failed: {error:?}"))?;
        receiver
            .recv_timeout(std::time::Duration::from_secs(10))
            .map_err(|_| "screenshot buffer mapping timed out".to_string())?
            .map_err(|error| format!("screenshot buffer mapping failed: {error}"))?;

        let mapped = buffer.slice(..).get_mapped_range();
        let mut rgba = vec![0u8; unpadded_bytes_per_row as usize * height as usize];
        for row in 0..height as usize {
            let source = row * padded_bytes_per_row as usize;
            let target = row * unpadded_bytes_per_row as usize;
            rgba[target..target + unpadded_bytes_per_row as usize]
                .copy_from_slice(&mapped[source..source + unpadded_bytes_per_row as usize]);
        }
        drop(mapped);
        buffer.unmap();

        let image = image::RgbaImage::from_raw(width, height, rgba)
            .ok_or_else(|| "invalid screenshot RGBA buffer".to_string())?;
        let image = if (width, height) == output_size {
            image
        } else {
            image::imageops::resize(
                &image,
                output_size.0,
                output_size.1,
                image::imageops::FilterType::Lanczos3,
            )
        };
        image
            .save_with_format(path, image::ImageFormat::Png)
            .map_err(|error| format!("save screenshot PNG failed: {error}"))
    }
}

impl Drop for Gpu {
    fn drop(&mut self) {
        if let Some(cache) = self.pipeline_cache.take() {
            save_pipeline_cache(&cache);
        }
    }
}

/// Cache file the wgpu pipeline cache is serialised to and loaded from
/// on the next launch. wgpu's `fallback: true` flag means a stale
/// file (driver update, wgpu version bump, GPU swap) downgrades
/// gracefully to "start empty" instead of erroring — we don't need
/// version stamps or invalidation logic of our own. Per-app path
/// keeps multiple Hypen-based binaries from stomping on each other.
const PIPELINE_CACHE_FILE: &str = "vello-pipeline.bin";

fn pipeline_cache_path() -> Option<PathBuf> {
    let mut path = dirs::cache_dir()?;
    path.push("hypen");
    path.push(PIPELINE_CACHE_FILE);
    Some(path)
}

fn load_pipeline_cache(device: &wgpu::Device) -> Option<wgpu::PipelineCache> {
    // `create_pipeline_cache` is *fatally* unsafe when the device
    // wasn't created with the `PIPELINE_CACHE` feature — wgpu hits a
    // validation error and panics out through winit's app delegate.
    // The `fallback: true` flag on the descriptor only handles
    // invalid *data*; a missing feature is a hard panic. So gate on
    // the feature being present *before* we ever touch the API.
    //
    // Today this is a no-op everywhere: Vello's `RenderContext`
    // doesn't request `PIPELINE_CACHE` from the adapter on any
    // backend, so the feature is never present at the device level.
    // The cache file machinery is wired and waiting — the day we
    // bypass `RenderContext` to request the feature on Vulkan / D3D12
    // (Metal doesn't have it; CoreGraphics caches at the driver
    // level), launches will start populating the file.
    if !device.features().contains(wgpu::Features::PIPELINE_CACHE) {
        log::debug!(
            "pipeline cache: device lacks PIPELINE_CACHE feature (backend doesn't \
             support it, or feature not requested at device creation) — skipping"
        );
        return None;
    }
    let path = pipeline_cache_path()?;
    let data = std::fs::read(&path).ok();
    // SAFETY: the unsafe-ness here is wgpu's: it can't fully validate
    // that an opaque blob of driver bytecode is safe to feed back into
    // a driver. Risks if the bytes were tampered with externally are
    // on the caller. We feed bytes from a file we wrote ourselves
    // last session, and `fallback: true` makes wgpu downgrade to an
    // empty cache when the *data* fails validation (different driver
    // / GPU / wgpu version) so the worst case is "as if the cache
    // wasn't there" — never UB. The feature-availability check above
    // covers the panic path.
    let cache = unsafe {
        device.create_pipeline_cache(&wgpu::PipelineCacheDescriptor {
            label: Some("hypen-vello-pipeline-cache"),
            data: data.as_deref(),
            fallback: true,
        })
    };
    Some(cache)
}

fn save_pipeline_cache(cache: &wgpu::PipelineCache) {
    let Some(path) = pipeline_cache_path() else {
        return;
    };
    // Backends without pipeline-cache support (Metal, WebGPU) return
    // `None` here — just skip writing rather than overwrite a real
    // cache from another backend that ran on the same machine.
    let Some(bytes) = cache.get_data() else {
        return;
    };
    if let Some(parent) = path.parent() {
        if let Err(e) = std::fs::create_dir_all(parent) {
            log::warn!("pipeline cache: create dir failed: {e}");
            return;
        }
    }
    match std::fs::write(&path, &bytes) {
        Ok(()) => log::debug!(
            "pipeline cache: saved {} bytes to {}",
            bytes.len(),
            path.display()
        ),
        Err(e) => log::warn!("pipeline cache: write failed: {e}"),
    }
}
