//! `GpuCanvas` — a rectangle of the UI drawn by the app's own WGSL shader.
//!
//! The escape hatch for anything the component set cannot draw: the app
//! supplies a WGSL program and the renderer runs it on the same wgpu device
//! Vello uses, into an offscreen texture that Vello then composites like any
//! image (so the canvas keeps its place in paint order, its clip, its rounded
//! corners and its transform).
//!
//! ```hypen
//! GpuCanvas(shader: @state.shader, data: @state.values).height(320)
//! ```
//!
//! | Prop        | Meaning                                                             |
//! |-------------|---------------------------------------------------------------------|
//! | `shader`    | WGSL source (also the positional argument). Must define `fs_main`.  |
//! | `data`      | A flat list of numbers, readable in the shader as `data[i]`.        |
//! | `vertices`  | Vertices per instance (default 3 — the built-in full-canvas triangle). |
//! | `instances` | Instances to draw (default 1).                                      |
//! | `topology`  | `triangles` (default), `triangle-strip`, `lines`, `line-strip`, `points`. |
//! | `animate`   | Redraw every frame. Default: on when the shader reads `frame.time`. |
//! | `onError`   | Action dispatched with `{ message }` when the shader does not compile. |
//!
//! What every shader gets, declared for it (see [`PRELUDE`]):
//!
//! ```wgsl
//! struct Frame { size: vec2f, time: f32, scale: f32, mouse: vec2f, pressed: f32, count: f32 }
//! @group(0) @binding(0) var<uniform> frame: Frame;       // size / mouse in pixels, time in seconds
//! @group(0) @binding(1) var<storage, read> data: array<f32>;  // `frame.count` values
//! ```
//!
//! A shader with no `@vertex` function gets a full-canvas triangle and
//! `struct VsOut { @builtin(position) pos: vec4f, @location(0) uv: vec2f }`
//! (`uv` runs 0..1, y down), so the common case is one function:
//!
//! ```wgsl
//! @fragment fn fs_main(in: VsOut) -> @location(0) vec4f {
//!     return vec4f(in.uv, 0.5 + 0.5 * sin(frame.time), 1.0);
//! }
//! ```
//!
//! A shader that defines its own `@vertex fn vs_main` draws geometry instead:
//! there are no vertex buffers, positions are computed from
//! `@builtin(vertex_index)` / `@builtin(instance_index)` and `data`.
//!
//! Nothing a shader does can take the renderer down: the source is parsed and
//! validated with naga before wgpu sees it, pipeline creation runs inside an
//! error scope, and a canvas whose shader fails simply stays blank and
//! reports the compiler's message.

use crate::layout::{ItemKind, LayoutPass};
use crate::tree::Tree;
use std::collections::HashMap;
use std::hash::{Hash, Hasher};
use vello::peniko::{Blob, ImageAlphaType, ImageData, ImageFormat};

/// Element type of the canvas.
pub const ELEMENT_TYPE: &str = "GpuCanvas";
/// Prefix of the synthetic image source a canvas item carries; the rest is
/// the node id. The painter resolves it against [`GpuCanvases::images`].
pub const SRC_PREFIX: &str = "hypen-gpu:";
/// Default height (logical px) of a canvas with no explicit height.
pub const DEFAULT_HEIGHT_PX: f32 = 240.0;

/// Largest texture edge a canvas is given, in physical pixels.
const MAX_EDGE: u32 = 4096;
/// Most `data` values uploaded (4 MiB of f32).
const MAX_DATA: usize = 1 << 20;
const SAMPLES: u32 = 4;

/// Declared ahead of every shader. One line, so that line numbers in a
/// compiler message are the author's own.
pub const PRELUDE: &str = "struct Frame { size: vec2f, time: f32, scale: f32, mouse: vec2f, pressed: f32, count: f32 } @group(0) @binding(0) var<uniform> frame: Frame; @group(0) @binding(1) var<storage, read> data: array<f32>; ";

/// Appended to a shader that has no vertex stage of its own.
pub const DEFAULT_VERTEX: &str = "\nstruct VsOut { @builtin(position) pos: vec4f, @location(0) uv: vec2f } @vertex fn vs_main(@builtin(vertex_index) i: u32) -> VsOut { var o: VsOut; let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u)); o.pos = vec4f(p * 2.0 - 1.0, 0.0, 1.0); o.uv = vec2f(p.x, 1.0 - p.y); return o; }\n";

pub fn is_gpu_canvas(element_type: &str) -> bool {
    element_type.eq_ignore_ascii_case(ELEMENT_TYPE)
}

/// The full WGSL module compiled for an author's `shader`.
pub fn assemble(source: &str) -> String {
    let mut out = String::with_capacity(PRELUDE.len() + source.len() + DEFAULT_VERTEX.len());
    out.push_str(PRELUDE);
    out.push_str(source);
    if !source.contains("@vertex") {
        out.push_str(DEFAULT_VERTEX);
    }
    out
}

/// Parse and validate a shader exactly as the canvas will compile it.
/// `Err` is the compiler's message, with the author's line numbers.
pub fn validate(source: &str) -> Result<(), String> {
    use wgpu::naga;
    if source.trim().is_empty() {
        return Err("the shader is empty".to_string());
    }
    let full = assemble(source);
    let module = naga::front::wgsl::parse_str(&full).map_err(|e| e.emit_to_string(&full))?;
    naga::valid::Validator::new(
        naga::valid::ValidationFlags::all(),
        naga::valid::Capabilities::empty(),
    )
    .validate(&module)
    .map_err(|e| e.emit_to_string(&full))?;
    let has = |name: &str, stage: naga::ShaderStage| {
        module
            .entry_points
            .iter()
            .any(|ep| ep.name == name && ep.stage == stage)
    };
    if !has("fs_main", naga::ShaderStage::Fragment) {
        return Err("the shader needs a fragment entry point: @fragment fn fs_main(...) -> @location(0) vec4f".to_string());
    }
    if !has("vs_main", naga::ShaderStage::Vertex) {
        return Err("a shader with its own vertex stage must name it vs_main: @vertex fn vs_main(...)".to_string());
    }
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Topology {
    Triangles,
    TriangleStrip,
    Lines,
    LineStrip,
    Points,
}

impl Topology {
    fn parse(raw: Option<&str>) -> Self {
        match raw.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
            Some("triangle-strip") | Some("trianglestrip") | Some("strip") => Self::TriangleStrip,
            Some("lines") | Some("line-list") => Self::Lines,
            Some("line-strip") | Some("linestrip") => Self::LineStrip,
            Some("points") | Some("point-list") => Self::Points,
            _ => Self::Triangles,
        }
    }

    fn wgpu(self) -> wgpu::PrimitiveTopology {
        match self {
            Self::Triangles => wgpu::PrimitiveTopology::TriangleList,
            Self::TriangleStrip => wgpu::PrimitiveTopology::TriangleStrip,
            Self::Lines => wgpu::PrimitiveTopology::LineList,
            Self::LineStrip => wgpu::PrimitiveTopology::LineStrip,
            Self::Points => wgpu::PrimitiveTopology::PointList,
        }
    }
}

/// One canvas as the current frame's layout describes it.
#[derive(Debug, Clone, PartialEq)]
pub struct CanvasSpec {
    pub id: String,
    /// Where it is painted, in physical pixels (for the pointer).
    pub origin: (f32, f32),
    /// Texture size in physical pixels.
    pub size: (u32, u32),
    pub shader: String,
    pub data: Vec<f32>,
    pub vertices: u32,
    pub instances: u32,
    pub topology: Topology,
    pub animate: bool,
    /// Whether the shader reads the pointer (a pointer move must repaint).
    pub reads_mouse: bool,
    pub on_error: Option<String>,
}

fn prop<'a>(node: &'a crate::tree::Node, name: &str) -> Option<&'a serde_json::Value> {
    node.props
        .get(name)
        .or_else(|| node.props.get(&format!("{name}.0")))
}

fn count_prop(node: &crate::tree::Node, name: &str, default: u32) -> u32 {
    prop(node, name)
        .and_then(|v| v.as_f64().or_else(|| v.as_str().and_then(|s| s.trim().parse().ok())))
        .filter(|v| v.is_finite() && *v >= 0.0)
        .map(|v| (v as u64).min(16_000_000) as u32)
        .unwrap_or(default)
}

fn flatten(value: &serde_json::Value, out: &mut Vec<f32>) {
    if out.len() >= MAX_DATA {
        return;
    }
    match value {
        serde_json::Value::Number(n) => out.push(n.as_f64().unwrap_or(0.0) as f32),
        serde_json::Value::Bool(b) => out.push(if *b { 1.0 } else { 0.0 }),
        serde_json::Value::Array(items) => items.iter().for_each(|v| flatten(v, out)),
        _ => {}
    }
}

/// Every canvas in `layout`, with its props read off `tree`.
pub fn specs(tree: &Tree, layout: &LayoutPass) -> Vec<CanvasSpec> {
    let mut out = Vec::new();
    for item in &layout.items {
        let ItemKind::Image { src: Some(src), .. } = &item.kind else {
            continue;
        };
        if !src.starts_with(SRC_PREFIX) {
            continue;
        }
        let Some(node) = tree.get(&item.node_id) else {
            continue;
        };
        let shader = prop(node, "shader")
            .or_else(|| node.props.get("0"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let mut data = Vec::new();
        if let Some(value) = prop(node, "data") {
            // A list may arrive whole or as a JSON string (Remote UI hosts).
            match value {
                serde_json::Value::String(s) => {
                    if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(s) {
                        flatten(&parsed, &mut data);
                    }
                }
                other => flatten(other, &mut data),
            }
        }
        let animate = match prop(node, "animate") {
            Some(serde_json::Value::Bool(b)) => *b,
            Some(serde_json::Value::String(s)) => s.trim() == "true",
            _ => shader.contains("frame.time"),
        };
        let visual = item.visual_rect();
        let on_error = prop(node, "onError")
            .and_then(|v| v.as_str())
            .filter(|s| s.starts_with('@'))
            .map(|s| {
                let s = s.trim_start_matches('@');
                s.strip_prefix("actions.").unwrap_or(s).to_string()
            });
        out.push(CanvasSpec {
            id: item.node_id.clone(),
            origin: (visual.x, visual.y),
            size: (
                (item.rect.w.round() as u32).clamp(1, MAX_EDGE),
                (item.rect.h.round() as u32).clamp(1, MAX_EDGE),
            ),
            reads_mouse: shader.contains("frame.mouse") || shader.contains("frame.pressed"),
            shader,
            data,
            vertices: count_prop(node, "vertices", 3),
            instances: count_prop(node, "instances", 1),
            topology: Topology::parse(prop(node, "topology").and_then(|v| v.as_str())),
            animate,
            on_error,
        });
    }
    out
}

/// Pointer state handed to the shaders, in physical window pixels.
#[derive(Debug, Clone, Copy, Default)]
pub struct Pointer {
    pub x: f32,
    pub y: f32,
    pub pressed: bool,
}

struct Target {
    size: (u32, u32),
    texture: wgpu::Texture,
    view: wgpu::TextureView,
    msaa_view: wgpu::TextureView,
    /// What the painter draws; Vello swaps in `texture` for its pixels.
    image: ImageData,
}

struct Program {
    key: u64,
    pipeline: Option<wgpu::RenderPipeline>,
}

struct Entry {
    target: Option<Target>,
    program: Option<Program>,
    uniforms: wgpu::Buffer,
    data: wgpu::Buffer,
    data_capacity: u64,
    data_key: Option<u64>,
    bind_group: Option<wgpu::BindGroup>,
}

/// A compile failure to report to the app: `(node id, action, message)`.
pub type CanvasError = (String, Option<String>, String);

/// The renderer-side state of every live canvas.
pub struct GpuCanvases {
    entries: HashMap<String, Entry>,
    layout: Option<wgpu::BindGroupLayout>,
    started: std::time::Instant,
    errors: Vec<CanvasError>,
    animating: bool,
    reads_mouse: bool,
}

impl Default for GpuCanvases {
    fn default() -> Self {
        Self::new()
    }
}

fn hash_of(parts: impl Hash) -> u64 {
    let mut h = std::collections::hash_map::DefaultHasher::new();
    parts.hash(&mut h);
    h.finish()
}

impl GpuCanvases {
    pub fn new() -> Self {
        Self {
            entries: HashMap::new(),
            layout: None,
            started: std::time::Instant::now(),
            errors: Vec::new(),
            animating: false,
            reads_mouse: false,
        }
    }

    /// True while some canvas wants a new frame every frame.
    pub fn animating(&self) -> bool {
        self.animating
    }

    /// True while some canvas reads the pointer.
    pub fn reads_mouse(&self) -> bool {
        self.reads_mouse
    }

    /// Compile failures since the last call.
    pub fn take_errors(&mut self) -> Vec<CanvasError> {
        std::mem::take(&mut self.errors)
    }

    /// The image the painter draws for each canvas, keyed by node id.
    pub fn images(&self) -> HashMap<String, ImageData> {
        self.entries
            .iter()
            .filter_map(|(id, e)| e.target.as_ref().map(|t| (id.clone(), t.image.clone())))
            .collect()
    }

    fn layout(&mut self, device: &wgpu::Device) -> wgpu::BindGroupLayout {
        if let Some(layout) = &self.layout {
            return layout.clone();
        }
        let stages = wgpu::ShaderStages::VERTEX | wgpu::ShaderStages::FRAGMENT;
        let layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("hypen gpu-canvas layout"),
            entries: &[
                wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: stages,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Uniform,
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 1,
                    visibility: stages,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Storage { read_only: true },
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
            ],
        });
        self.layout = Some(layout.clone());
        layout
    }

    /// Bring textures in line with this frame's canvases: create, resize and
    /// drop. Call BEFORE the scene is built so the painter has an image for
    /// every canvas. Returns `true` when the set of images changed.
    pub fn prepare(&mut self, device: &wgpu::Device, specs: &[CanvasSpec]) -> bool {
        let mut changed = false;
        let before = self.entries.len();
        self.entries.retain(|id, _| specs.iter().any(|s| &s.id == id));
        changed |= self.entries.len() != before;
        for spec in specs {
            let entry = self.entries.entry(spec.id.clone()).or_insert_with(|| {
                let uniforms = device.create_buffer(&wgpu::BufferDescriptor {
                    label: Some("hypen gpu-canvas frame"),
                    size: 32,
                    usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
                    mapped_at_creation: false,
                });
                let data = device.create_buffer(&wgpu::BufferDescriptor {
                    label: Some("hypen gpu-canvas data"),
                    size: 16,
                    usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
                    mapped_at_creation: false,
                });
                Entry {
                    target: None,
                    program: None,
                    uniforms,
                    data,
                    data_capacity: 16,
                    data_key: None,
                    bind_group: None,
                }
            });
            if entry.target.as_ref().map(|t| t.size) != Some(spec.size) {
                entry.target = Some(make_target(device, spec.size));
                changed = true;
            }
        }
        changed
    }

    /// Draw every canvas into its texture and point Vello at the result.
    /// Call after the scene is built and before it is presented.
    pub fn render(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        renderer: &mut vello::Renderer,
        specs: &[CanvasSpec],
        pointer: Pointer,
    ) {
        self.animating = false;
        self.reads_mouse = false;
        if specs.is_empty() {
            return;
        }
        let layout = self.layout(device);
        let time = self.started.elapsed().as_secs_f32();
        let mut encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("hypen gpu-canvas"),
        });
        for spec in specs {
            let Some(entry) = self.entries.get_mut(&spec.id) else {
                continue;
            };
            let Some(target) = entry.target.as_ref() else {
                continue;
            };

            // Program: recompiled when the source or the topology changes.
            let key = hash_of((&spec.shader, spec.topology));
            if entry.program.as_ref().map(|p| p.key) != Some(key) {
                let pipeline = match compile(device, &layout, &spec.shader, spec.topology) {
                    Ok(pipeline) => Some(pipeline),
                    Err(message) => {
                        log::warn!("GpuCanvas {}: {message}", spec.id);
                        self.errors
                            .push((spec.id.clone(), spec.on_error.clone(), message));
                        None
                    }
                };
                entry.program = Some(Program { key, pipeline });
            }

            // Data: re-uploaded when it changes; the buffer only grows.
            let values: &[f32] = if spec.data.is_empty() { &[0.0] } else { &spec.data };
            let data_key = hash_of(values.iter().map(|v| v.to_bits()).collect::<Vec<u32>>());
            if entry.data_key != Some(data_key) {
                let bytes: &[u8] = bytemuck::cast_slice(values);
                if bytes.len() as u64 > entry.data_capacity {
                    entry.data_capacity = (bytes.len() as u64).next_power_of_two();
                    entry.data = device.create_buffer(&wgpu::BufferDescriptor {
                        label: Some("hypen gpu-canvas data"),
                        size: entry.data_capacity,
                        usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
                        mapped_at_creation: false,
                    });
                    entry.bind_group = None;
                }
                queue.write_buffer(&entry.data, 0, bytes);
                entry.data_key = Some(data_key);
            }
            if entry.bind_group.is_none() {
                entry.bind_group = Some(device.create_bind_group(&wgpu::BindGroupDescriptor {
                    label: Some("hypen gpu-canvas bindings"),
                    layout: &layout,
                    entries: &[
                        wgpu::BindGroupEntry {
                            binding: 0,
                            resource: entry.uniforms.as_entire_binding(),
                        },
                        wgpu::BindGroupEntry {
                            binding: 1,
                            resource: entry.data.as_entire_binding(),
                        },
                    ],
                }));
            }

            let frame: [f32; 8] = [
                spec.size.0 as f32,
                spec.size.1 as f32,
                time,
                1.0,
                pointer.x - spec.origin.0,
                pointer.y - spec.origin.1,
                if pointer.pressed { 1.0 } else { 0.0 },
                spec.data.len() as f32,
            ];
            queue.write_buffer(&entry.uniforms, 0, bytemuck::cast_slice(&frame));

            {
                let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                    label: Some("hypen gpu-canvas pass"),
                    color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                        view: &target.msaa_view,
                        depth_slice: None,
                        resolve_target: Some(&target.view),
                        ops: wgpu::Operations {
                            load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT),
                            store: wgpu::StoreOp::Discard,
                        },
                    })],
                    depth_stencil_attachment: None,
                    timestamp_writes: None,
                    occlusion_query_set: None,
                    multiview_mask: None,
                });
                if let (Some(pipeline), Some(bind_group)) = (
                    entry.program.as_ref().and_then(|p| p.pipeline.as_ref()),
                    entry.bind_group.as_ref(),
                ) {
                    if spec.vertices > 0 && spec.instances > 0 {
                        pass.set_pipeline(pipeline);
                        pass.set_bind_group(0, bind_group, &[]);
                        pass.draw(0..spec.vertices, 0..spec.instances);
                    }
                    self.animating |= spec.animate;
                    self.reads_mouse |= spec.reads_mouse;
                }
            }

            // Vello copies the texture into its atlas wherever the image is
            // drawn; re-registering marks it dirty so this frame's pixels
            // are the ones copied.
            renderer.override_image(
                &target.image,
                Some(wgpu::TexelCopyTextureInfoBase {
                    texture: target.texture.clone(),
                    mip_level: 0,
                    origin: wgpu::Origin3d::ZERO,
                    aspect: wgpu::TextureAspect::All,
                }),
            );
        }
        queue.submit(Some(encoder.finish()));
    }
}

fn make_target(device: &wgpu::Device, size: (u32, u32)) -> Target {
    let extent = wgpu::Extent3d {
        width: size.0,
        height: size.1,
        depth_or_array_layers: 1,
    };
    let texture = device.create_texture(&wgpu::TextureDescriptor {
        label: Some("hypen gpu-canvas"),
        size: extent,
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format: wgpu::TextureFormat::Rgba8Unorm,
        usage: wgpu::TextureUsages::RENDER_ATTACHMENT
            | wgpu::TextureUsages::COPY_SRC
            | wgpu::TextureUsages::TEXTURE_BINDING,
        view_formats: &[],
    });
    let msaa = device.create_texture(&wgpu::TextureDescriptor {
        label: Some("hypen gpu-canvas msaa"),
        size: extent,
        mip_level_count: 1,
        sample_count: SAMPLES,
        dimension: wgpu::TextureDimension::D2,
        format: wgpu::TextureFormat::Rgba8Unorm,
        usage: wgpu::TextureUsages::RENDER_ATTACHMENT,
        view_formats: &[],
    });
    // The blob only gives the image an identity and a size: its pixels are
    // never read (Vello takes them from the texture), so one shared
    // allocation of zeros per target is all it costs.
    let image = ImageData {
        data: Blob::new(std::sync::Arc::new(vec![0u8; (size.0 * size.1 * 4) as usize])),
        format: ImageFormat::Rgba8,
        alpha_type: ImageAlphaType::AlphaPremultiplied,
        width: size.0,
        height: size.1,
    };
    Target {
        size,
        view: texture.create_view(&wgpu::TextureViewDescriptor::default()),
        msaa_view: msaa.create_view(&wgpu::TextureViewDescriptor::default()),
        texture,
        image,
    }
}

/// Build the pipeline for `source`. Validated with naga first (a bad module
/// must never reach wgpu's uncaptured-error handler); pipeline creation —
/// where stage interfaces are checked — runs inside an error scope.
fn compile(
    device: &wgpu::Device,
    layout: &wgpu::BindGroupLayout,
    source: &str,
    topology: Topology,
) -> Result<wgpu::RenderPipeline, String> {
    validate(source)?;
    let scope = device.push_error_scope(wgpu::ErrorFilter::Validation);
    let module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
        label: Some("hypen gpu-canvas shader"),
        source: wgpu::ShaderSource::Wgsl(assemble(source).into()),
    });
    let pipeline_layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
        label: Some("hypen gpu-canvas pipeline layout"),
        bind_group_layouts: &[Some(layout)],
        immediate_size: 0,
    });
    let pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
        label: Some("hypen gpu-canvas pipeline"),
        layout: Some(&pipeline_layout),
        vertex: wgpu::VertexState {
            module: &module,
            entry_point: Some("vs_main"),
            buffers: &[],
            compilation_options: Default::default(),
        },
        fragment: Some(wgpu::FragmentState {
            module: &module,
            entry_point: Some("fs_main"),
            targets: &[Some(wgpu::ColorTargetState {
                format: wgpu::TextureFormat::Rgba8Unorm,
                // Straight-alpha colours out of the shader, premultiplied
                // pixels in the texture — what Vello's atlas expects.
                blend: Some(wgpu::BlendState::ALPHA_BLENDING),
                write_mask: wgpu::ColorWrites::ALL,
            })],
            compilation_options: Default::default(),
        }),
        primitive: wgpu::PrimitiveState {
            topology: topology.wgpu(),
            cull_mode: None,
            ..Default::default()
        },
        depth_stencil: None,
        multisample: wgpu::MultisampleState {
            count: SAMPLES,
            mask: !0,
            alpha_to_coverage_enabled: false,
        },
        multiview_mask: None,
        cache: None,
    });
    match pollster::block_on(scope.pop()) {
        Some(error) => Err(error.to_string()),
        None => Ok(pipeline),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_fragment_only_shader_gets_the_built_in_vertex_stage() {
        let src = "@fragment fn fs_main(in: VsOut) -> @location(0) vec4f { return vec4f(in.uv, sin(frame.time), 1.0); }";
        assert_eq!(validate(src), Ok(()));
        assert!(assemble(src).contains("fn vs_main"));
    }

    #[test]
    fn a_shader_with_its_own_vertex_stage_is_used_as_written() {
        let src = "struct V { @builtin(position) pos: vec4f, @location(0) c: vec3f }
@vertex fn vs_main(@builtin(vertex_index) v: u32, @builtin(instance_index) i: u32) -> V {
  var o: V;
  let x = data[i * 2u] / frame.size.x * 2.0 - 1.0;
  o.pos = vec4f(x + f32(v) * 0.01, data[i * 2u + 1u], 0.0, 1.0);
  o.c = vec3f(1.0);
  return o;
}
@fragment fn fs_main(in: V) -> @location(0) vec4f { return vec4f(in.c, 1.0); }";
        assert_eq!(validate(src), Ok(()));
        assert!(!assemble(src).contains("struct VsOut"));
    }

    #[test]
    fn a_broken_shader_is_an_error_message_with_the_authors_line_numbers() {
        let src = "@fragment fn fs_main(in: VsOut) -> @location(0) vec4f {\n  return vec4f(in.uv, nope, 1.0);\n}";
        let message = validate(src).expect_err("does not compile");
        assert!(message.contains("nope"), "{message}");
        assert!(message.contains(":2:"), "points at line 2: {message}");
    }

    #[test]
    fn a_shader_without_the_entry_points_says_what_is_missing() {
        let message = validate("fn helper() -> f32 { return 1.0; }").expect_err("no entry point");
        assert!(message.contains("fs_main"), "{message}");
        assert!(validate("").is_err());
        let message = validate(
            "@vertex fn main_vs() -> @builtin(position) vec4f { return vec4f(0.0); } @fragment fn fs_main() -> @location(0) vec4f { return vec4f(1.0); }",
        )
        .expect_err("wrong vertex name");
        assert!(message.contains("vs_main"), "{message}");
    }

    #[test]
    fn data_is_flattened_to_numbers() {
        let mut out = Vec::new();
        flatten(&serde_json::json!([[1, 2.5], [true, "x", 4]]), &mut out);
        assert_eq!(out, vec![1.0, 2.5, 1.0, 4.0]);
    }

    #[test]
    fn topology_names() {
        assert_eq!(Topology::parse(Some("lines")), Topology::Lines);
        assert_eq!(Topology::parse(Some("Triangle-Strip")), Topology::TriangleStrip);
        assert_eq!(Topology::parse(Some("points")), Topology::Points);
        assert_eq!(Topology::parse(None), Topology::Triangles);
    }
}
