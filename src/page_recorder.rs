use std::collections::HashSet;
use std::sync::atomic::{AtomicU64, Ordering};

use crate::picture_recorder::PictureRecorder;
use crate::sk::{Canvas, FilterQuality, Matrix, Path as SkPath, SkImage, SkPicture};

/// Monotonic identity for chargeable resources (canvas contexts, image
/// patterns). Raw backing pointers are NOT usable as identities: a dropped
/// source frees its SkSurface/SkBitmap, the allocator hands the address to the
/// next allocation, and a stale retained_rasters key would let the new raster
/// escape its charge entirely.
static NEXT_RESOURCE_ID: AtomicU64 = AtomicU64::new(1);

/// Hand out a fresh resource identity. Starts at 1 so id 0 stays free for
/// the nonce-keyed sources in ctx.rs.
pub(crate) fn next_resource_id() -> u64 {
  NEXT_RESOURCE_ID.fetch_add(1, Ordering::Relaxed)
}

/// Identity key for one retained raster inside `retained_rasters`. The two
/// arms MUST NOT share a raw id space: `Resource::id` comes from our own
/// `next_resource_id()` counter while `Picture::uid` comes from Skia's
/// SkPicture::uniqueID() counter, and the two counters collide freely --
/// under one flat key a small drawImage source and a large drawCanvas
/// source can swap ids and dedup each other, silently uncharging rasters.
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum RasterKey {
  /// `next_resource_id()` identity plus the source's content generation.
  /// The generation distinguishes a canvas surface's COW snapshot
  /// generations, which share the source's resource id.
  Resource { id: u64, generation: u64 },
  /// SkPicture::uniqueID() of the source's composite picture (drawCanvas).
  Picture { uid: u64 },
  /// SkPathData identity (SkPath::getGenerationID) of a recorded path
  /// payload. Its counter is a third id space (SkPathData::uniqueID), so it
  /// needs its own arm: drawPath/clip ops pin a COW-shared SkPathData, and
  /// distinct-data paths of identical size must not alias each other.
  Path { data_id: u32 },
  /// SkImage::uniqueID() of a decode a recorded drawImage drew in place of
  /// its source (Chrome's decode cache), a fourth id space. A level the
  /// cache keeps is drawn as the same SkImage and charged once; one made
  /// again, or made for a single draw, is a new allocation with a new id.
  Image { uid: u32 },
  /// Content hash of the resolved-font descriptor (family/style/variations)
  /// folded with the font-collection generation. Each recorded text op's
  /// blob refs the resolved typeface, and identical descriptors resolve to
  /// the SAME face, so a per-draw charge would bill one pinned typeface N
  /// times. Hashes can alias across descriptors (a bounded under-charge,
  /// ~2^-64), which the Resource counter's id space cannot give back.
  Typeface { key: u64 },
}

/// Recorded-byte cap on the pending recording, after which Context flushes it
/// to the surface. Mirrors Blink's recorded-op-bytes cap
/// (memory_managed_paint_recorder.cc). SkPicture exposes no byte metric, so
/// callers charge estimates: a base 256 B/op (~265 B/op measured in
/// https://github.com/Brooooooklyn/canvas/issues/1342) plus per-payload
/// estimates for paths, bitmaps, text and putImageData.
/// Default for `PageRecorder::recording_limit`; tests may shrink it.
const MAX_RECORDED_BYTES: usize = 32 * 1024 * 1024;

/// Base per-recorded-op byte estimate; ~265 B/op was measured in issue #1342.
const BYTES_PER_RECORDED_OP: usize = 256;

/// Per-SkPicture overhead estimate (SkRecord + SkPicture/SkImage objects)
/// for each finalized layer; ~1.2 KB/layer measured with a 1x1 putImageData
/// loop, whose pixel charge alone cannot see it.
const BYTES_PER_PICTURE_LAYER: usize = 1024;

/// Layer-based deferred rendering recorder (based on skia-canvas)
/// with integrated bitmap caching for incremental rendering.
pub struct PageRecorder {
  current: PictureRecorder, // Active recording
  layers: Vec<SkPicture>,   // Accumulated finalized layers
  width: f32,
  height: f32,
  /// The bytes of one surface pixel: 8 on a float16 canvas.
  pub(crate) bytes_per_pixel: usize,
  changed: bool,                     // Dirty flag for lazy layer promotion
  depth: usize, // Tracks how many layers have been rendered to external surface
  cached_picture: Option<SkPicture>, // Cached composite picture for get_picture()
  layers_at_cache: usize, // Layer count when cached_picture was created
  pending_bytes: usize, // Recorded bytes charged since last flush
  // The subset of pending_bytes that pays for retained payloads
  // approximateBytesUsed cannot see: pinned raster copies (putImageData /
  // drawImage / image-pattern payloads), recorded typefaces, and the
  // consolidated snapshot's raster. drawCanvas charges destinations with it.
  raster_bytes: usize,
  // Identity keys of rasters already charged in this window. Recorded ops
  // pin a shared reference, so re-drawing one UNCHANGED source must not
  // charge its raster again; a canvas source's drawImage op retains a fresh
  // makeImageSnapshot, so a mutation bumps the source's content_version and
  // re-charges under the new generation. Resource identity is a monotonic
  // id (next_resource_id) or a SkPicture::uniqueID -- never a raw pointer:
  // a pointer is recycled once its owner is freed and a stale key would
  // silently uncharge the new raster. Cleared when the layers pinning them
  // are released by consolidate_with_snapshot/reset -- the next recorded op
  // re-charges, matching the new picture's fresh reference.
  retained_rasters: HashSet<RasterKey>,
  // Monotonic content generation, bumped on every recorded mutation. Never
  // reset: it is only an identity distinguisher for retained_rasters keys,
  // not a byte tally.
  content_version: u64,
  // Set when a direct surface write bypassed the recording (lottie frame,
  // alpha:false base fill). While set, `layers` hold only post-write content
  // and cannot reproduce the write, so get_picture() has to be rebased on a
  // surface snapshot before returning a composite.
  surface_dirty: bool,
  // The context's save stack, replayed after a recording restart like
  // Blink's RestoreMatrixClipStack (canvas_2d_recorder_context.cc:793-821):
  // one entry per open save(), then the current level. Each level keeps its
  // CTM and the clips added while it was current.
  saved_levels: Vec<RecorderLevel>,
  top_level: RecorderLevel,
  // Byte cap that trips flush_if_recording_limit_exceeded. A field rather
  // than MAX_RECORDED_BYTES so tests can shrink it and exercise the flush
  // path in a handful of ops instead of filling 32 MiB.
  recording_limit: usize,
  // Lifetime consolidation count (consolidate_with_snapshot completions) --
  // the observable "a flush collapsed the recording" signal for tests.
  consolidations: u64,
  // alpha:false: reset() clears to opaque black instead of transparent.
  opaque: bool,
  // The recording holds an op that is not a plain source-over draw (a clear,
  // a putImageData kSrc write, another composite mode). Replayed straight
  // onto another canvas such an op reaches that canvas's pixels, so
  // drawCanvas replays the picture inside a layer. A snapshot rebase clears
  // it: the snapshot is drawn source-over.
  needs_isolation: bool,
}

/// One level of the context's save stack, for resume_recording.
#[derive(Default)]
struct RecorderLevel {
  transform: Matrix,
  /// Each clip() of this level: the CTM it ran under, its path, and its AA flag.
  clips: Vec<(Matrix, SkPath, bool)>,
}

impl PageRecorder {
  pub fn new(width: f32, height: f32) -> Self {
    let mut recorder = PictureRecorder::new();
    recorder.begin_recording(0.0, 0.0, width, height);

    PageRecorder {
      current: recorder,
      layers: Vec::new(),
      width,
      height,
      bytes_per_pixel: 4,
      changed: false,
      depth: 0,
      cached_picture: None,
      layers_at_cache: 0,
      pending_bytes: 0,
      raster_bytes: 0,
      retained_rasters: HashSet::new(),
      content_version: 0,
      surface_dirty: false,
      saved_levels: Vec::new(),
      top_level: RecorderLevel::default(),
      recording_limit: MAX_RECORDED_BYTES,
      consolidations: 0,
      opaque: false,
      needs_isolation: false,
    }
  }

  pub(crate) fn set_opaque(&mut self) {
    self.opaque = true;
  }

  /// Begin a new recording and replay the context's save stack into it, as
  /// Blink's RestoreMatrixClipStack does: the root level, then one save()
  /// per later level; each level's own clips in the order they were added,
  /// then that level's CTM. A later canvas.restore() then lands on exactly
  /// the saved clip and matrix.
  ///
  /// Blink replays each clip as its device-space path at identity. Here each
  /// clip runs again as recorded, its path under its CTM: the same Skia ops,
  /// so a restart never changes a pixel, as in Chrome. A device-space path
  /// at identity clips a few edge pixels differently in this Skia build.
  fn resume_recording(&mut self) {
    self
      .current
      .begin_recording(0.0, 0.0, self.width, self.height);
    self.replay_levels();
    self.changed = false;
  }

  /// Replay the context's save stack into the recording that just began.
  fn replay_levels(&mut self) {
    let mut charges = Vec::new();
    if let Some(canvas) = self.current.get_recording_canvas() {
      let levels = self
        .saved_levels
        .iter()
        .chain(std::iter::once(&self.top_level));
      for (index, level) in levels.enumerate() {
        if index > 0 {
          canvas.save();
        }
        for (transform, clip, aa) in &level.clips {
          canvas.set_transform(transform);
          canvas.set_clip_path(clip, *aa);
          charges.push((clip.generation_id(), clip.estimated_bytes()));
        }
        canvas.set_transform(&level.transform);
      }
    }
    // Each replayed clip re-pins its SkPathData inside the new recording.
    // Dedup makes it once per window per data version; after consolidate
    // clears the set the resumed layer gets a fresh charge, matching its
    // fresh reference.
    for (data_id, bytes) in charges {
      self.account_raster_resource(RasterKey::Path { data_id }, bytes);
    }
  }

  /// Push a finalized picture onto the layer stack, charging its per-layer
  /// object overhead and invalidating the composite-picture cache.
  fn push_layer(&mut self, picture: SkPicture) {
    self.layers.push(picture);
    self.cached_picture = None;
    self.pending_bytes += BYTES_PER_PICTURE_LAYER;
  }

  /// Promote current recording to a layer if changed (lazy finalization)
  fn promote_layer(&mut self) {
    if self.changed {
      // Finalize the current recording as a picture
      match self.current.finish_recording_as_picture() {
        Some(picture) => {
          self.push_layer(picture);
        }
        None => {
          // This can happen if the recording was empty or if there was an error
          #[cfg(debug_assertions)]
          eprintln!(
            "Warning: Failed to finalize recording as picture - recording may have been empty"
          );
        }
      }
      self.resume_recording();
    }
  }

  /// The current level's CTM changed.
  pub fn set_transform(&mut self, transform: &Matrix) {
    self.top_level.transform = transform.clone();
  }

  /// clip() added `path` under `transform` with antialiasing `aa` to the current level.
  pub fn add_clip(&mut self, transform: &Matrix, path: SkPath, aa: bool) {
    self.top_level.clips.push((transform.clone(), path, aa));
  }

  /// ctx.save(): the new level starts with the same CTM and no clips of its
  /// own (Blink's kDontCopyClipList).
  pub fn push_save(&mut self) {
    let next = RecorderLevel {
      transform: self.top_level.transform.clone(),
      clips: Vec::new(),
    };
    self
      .saved_levels
      .push(std::mem::replace(&mut self.top_level, next));
  }

  /// ctx.restore(): back to the level below.
  pub fn pop_restore(&mut self) {
    if let Some(level) = self.saved_levels.pop() {
      self.top_level = level;
    }
  }

  /// Get composite picture of all layers (for drawCanvas)
  pub fn get_picture(&mut self) -> Option<SkPicture> {
    // A composite of `layers` alone cannot be complete while a direct
    // surface write is unrebased: the write bypassed the recording. Caller
    // (Context::get_picture) materializes the rebase snapshot; a defensive
    // None here keeps any other path from vending a partial picture.
    if self.surface_dirty {
      return None;
    }
    self.promote_layer();

    if self.layers.is_empty() {
      return None;
    }

    // Return cached picture if layers haven't changed
    if self.cached_picture.is_some() && self.layers_at_cache == self.layers.len() {
      return self.cached_picture.clone();
    }

    // Regenerate composite picture
    let mut compositor = PictureRecorder::new();
    compositor.begin_recording(0.0, 0.0, self.width, self.height);

    if let Some(canvas) = compositor.get_recording_canvas() {
      for layer in &self.layers {
        // Use direct playback() for better performance
        layer.playback(canvas);
      }
    }

    let picture = compositor.finish_recording_as_picture();
    self.cached_picture = picture.clone();
    self.layers_at_cache = self.layers.len();
    picture
  }

  /// Replay only NEW layers to a target canvas (incremental rendering for flush)
  pub fn playback_to(&mut self, target: &mut Canvas) {
    self.promote_layer();

    // Only render NEW layers since last playback
    if self.depth < self.layers.len() {
      for layer in self.layers.iter().skip(self.depth) {
        // Use direct playback() instead of draw_picture() for better performance
        // playback() doesn't wrap in save/restore or create temporary layers
        layer.playback(target);
      }
      self.depth = self.layers.len(); // Update depth to mark all layers as rendered
    }
    // pending_bytes is NOT reset here: replay does not release the layers'
    // memory. Only consolidate_with_snapshot (which replaces them with one
    // snapshot picture) and reset() may clear the charge; resetting here
    // would erase the accounting while the memory persists.
    //
    // An over-cap pending_bytes with <= 1 layer cannot livelock: the next
    // recorded op sets changed=true, so the retried flush promotes it to a
    // second layer and consolidation proceeds; layers > 1 always means
    // consolidation was possible (its failure retries instead of forgetting).
  }

  /// Returns whether layers should be consolidated to prevent memory buildup.
  /// A single oversized layer (e.g. one large putImageData) consolidates too:
  /// flush() plays every pending layer to the surface before this runs, so
  /// the snapshot is equivalent to the layer it replaces.
  pub fn should_consolidate(&self) -> bool {
    self.layers.len() > 1 || (self.layers.len() == 1 && self.recording_limit_exceeded())
  }

  /// Replace all accumulated layers with a single picture that draws the given
  /// surface snapshot. This bounds memory to O(canvas_size) instead of
  /// O(total_draw_commands), preventing unbounded growth when a canvas is
  /// repeatedly drawn via drawImage().
  pub fn consolidate_with_snapshot(&mut self, image: SkImage) {
    let mut compositor = PictureRecorder::new();
    compositor.begin_recording(0.0, 0.0, self.width, self.height);
    let Some(canvas) = compositor.get_recording_canvas() else {
      return;
    };
    image.draw(canvas, 0.0, 0.0, FilterQuality::Low);
    if let Some(picture) = compositor.finish_recording_as_picture() {
      self.layers.clear();
      self.layers.push(picture);
      self.depth = 1;
      self.cached_picture = None;
      self.layers_at_cache = 0;
      self.pending_bytes = 0;
      // The snapshot picture retains the passed raster (~width*height*bpp);
      // approx_bytes_used on a composited picture cannot see it, so it joins
      // the raster-byte tally a drawCanvas destination is charged with.
      self.raster_bytes = self.width as usize * self.height as usize * self.bytes_per_pixel;
      // The layers that pinned the deduped rasters are gone; future ops
      // re-charge shared sources under the new window.
      self.retained_rasters.clear();
      // The snapshot rebase makes `layers` a complete picture again.
      self.surface_dirty = false;
      self.needs_isolation = false;
      self.consolidations += 1;
    }
  }

  /// Reset recorder (on canvas resize or explicit clear)
  pub fn reset(&mut self, width: f32, height: f32) {
    self.layers.clear();
    self.width = width;
    self.height = height;
    // Discard the pending recording without finishing it:
    // finishRecordingAsPicture would optimize and bound every queued op for
    // a picture that is dropped anyway, and beginning a new recording
    // without ending the previous one would reuse its SkRecord, leaking its
    // ops (e.g. a state-restore transform) into the fresh record.
    self.current = PictureRecorder::new();
    self.current.begin_recording(0.0, 0.0, width, height);
    // Record a clear() command to ensure picture playback clears the target canvas
    // This is necessary because begin_recording may not fully reset canvas state
    if let Some(canvas) = self.current.get_recording_canvas() {
      if self.opaque {
        canvas.fill(0, 0, 0, 255);
      } else {
        canvas.clear();
      }
    }
    self.needs_isolation = true;
    self.changed = false;
    // Reset all caches
    self.depth = 0;
    self.cached_picture = None;
    self.layers_at_cache = 0;
    self.pending_bytes = 0;
    self.raster_bytes = 0;
    self.retained_rasters.clear();
    self.surface_dirty = false;
    // Discard also bumps the generation: callers pair reset() with a
    // surface.canvas.clear() (full-canvas clearRect fast path, Context::reset),
    // which copy-on-writes the backing pixels. A dest recording holding a
    // pre-clear snapshot must not dedup the next draw against the cleared
    // raster under the old (id, version) key.
    self.content_version += 1;
    // Reset the save stack mirror
    self.saved_levels.clear();
    self.top_level = RecorderLevel::default();
  }

  /// clearRect() over the whole canvas: everything recorded so far is gone, as
  /// after reset(), but the context's save stack stays, for the restore() calls
  /// that are still to come.
  pub fn clear(&mut self) {
    let saved_levels = std::mem::take(&mut self.saved_levels);
    let top_level = std::mem::take(&mut self.top_level);
    self.reset(self.width, self.height);
    self.saved_levels = saved_levels;
    self.top_level = top_level;
    self.replay_levels();
    // The surface still has the old pixels until the next playback.
    self.changed = true;
  }

  /// Write pixel data as a separate layer, bypassing clip and transform.
  /// This is used for putImageData which per HTML spec must ignore
  /// the current transform, clip, globalAlpha, and compositing state.
  ///
  /// The approach:
  /// 1. Promote current recording to a layer (preserving pending draw operations)
  /// 2. Create a fresh recording (no clip, identity transform) and execute the draw
  /// 3. Promote that recording as another layer
  /// 4. Start a new recording with the original state restored
  ///
  /// `pixel_bytes` is the exact size of the pinned pixel copy: the recorded
  /// draw holds a snapshot (`snapshot=true` at the call sites) that keeps the
  /// whole ImageData buffer alive until the layer is consolidated.
  pub fn put_pixels<F>(&mut self, pixel_bytes: usize, f: F)
  where
    F: FnOnce(&mut Canvas),
  {
    // Step 1: Always end the current recording before starting the
    // pixel-data record. SkPictureRecorder reuses the same SkRecord until
    // finishRecordingAsPicture moves it out, so beginning without ending the
    // previous recording would append the pixel draw after the state-restore
    // ops (transform/clip) that resume_recording emitted into it — the draw
    // would inherit the current transform/clip, which putImageData must
    // ignore per the HTML spec.
    if self.changed {
      if let Some(picture) = self.current.finish_recording_as_picture() {
        self.push_layer(picture);
      }
    } else {
      // Nothing was drawn: the record holds only resume_recording's
      // state-restore ops. Discard the recorder instead of finishing it —
      // finishing would optimize and bound every queued op for a picture
      // that is dropped anyway.
      self.current = PictureRecorder::new();
    }
    self.changed = false;

    // Step 2: Fresh recording for pixel data (clean canvas: no clip, identity transform)
    self
      .current
      .begin_recording(0.0, 0.0, self.width, self.height);
    if let Some(canvas) = self.current.get_recording_canvas() {
      f(canvas);
    }

    // Step 3: Promote the pixel data recording as a layer
    if let Some(picture) = self.current.finish_recording_as_picture() {
      self.push_layer(picture);
    }

    // Step 4: Start new recording and restore state
    self.resume_recording();
    self.content_version += 1;
    // The pixels are drawn with kSrc.
    self.needs_isolation = true;
    self.account_raster_bytes(pixel_bytes);
  }

  /// Get recording canvas for direct access (needed for SVG/PDF direct mode)
  ///
  /// Deliberately does NOT bump content_version: this funnel serves both
  /// pixel commits (via render_passes) and pure state ops (save/restore,
  /// set_transform, clip through with_canvas_state), and the generation must
  /// only advance when an op can alter pixels -- otherwise a canvas source
  /// that merely calls save()/restore() between drawImage reads draws under
  /// a fresh dedup key each time and re-pays the raster charge.
  pub fn get_recording_canvas(&mut self) -> Option<&mut Canvas> {
    self.changed = true;
    self.pending_bytes += BYTES_PER_RECORDED_OP;
    self.current.get_recording_canvas()
  }

  /// The recording canvas's device clip bounds (None inside: an empty clip),
  /// read without counting an op. None: there is no recording canvas.
  pub(crate) fn device_clip_bounds(&mut self) -> Option<Option<[i32; 4]>> {
    self
      .current
      .get_recording_canvas()
      .map(|canvas| canvas.device_clip_bounds())
  }

  /// Bump the content generation for a recorded op that can alter pixels --
  /// the draw funnels (render_passes) call this once the op is committed.
  /// State-only records (save/restore/transform/clip) must not reach here.
  /// Direct surface writes use note_direct_mutation instead.
  pub(crate) fn note_paint_op(&mut self) {
    self.content_version += 1;
  }

  /// A recorded op that is not a plain source-over draw. See
  /// `needs_isolation`.
  pub(crate) fn note_non_source_over_op(&mut self) {
    self.needs_isolation = true;
  }

  /// Whether drawCanvas must replay this recording inside a layer.
  pub(crate) fn needs_isolation(&self) -> bool {
    self.needs_isolation
  }

  /// Charge recorded bytes that the per-op base estimate cannot see, e.g. a
  /// drawn path's point data or a nested picture's record.
  pub fn account_recorded_bytes(&mut self, bytes: usize) {
    self.pending_bytes += bytes;
  }

  /// Charge `count` more ops at the base estimate: the ones a draw records
  /// after the single `get_recording_canvas` call that charged its first.
  pub(crate) fn account_recorded_ops(&mut self, count: usize) {
    self.pending_bytes += count * BYTES_PER_RECORDED_OP;
  }

  /// Charge bytes that also retain payload a picture's approximateBytesUsed
  /// cannot see (pixels, typefaces). Those payloads cross to a drawCanvas
  /// destination intact, so they are tallied separately: a source's
  /// raster_bytes is charged to the destination on every drawCanvas.
  pub fn account_raster_bytes(&mut self, bytes: usize) {
    self.pending_bytes += bytes;
    self.raster_bytes += bytes;
  }

  /// Same charge, but once per resource identity per window: a recorded op
  /// holds a shared reference, so N draws of one source pin `bytes` once, not
  /// N times. Keys are valid only while the recorded layers pin them, which
  /// is why the set clears on consolidate/reset. Zero-byte resources are
  /// skipped: nothing is pinned, so there is nothing to dedup and no key to
  /// waste a slot on.
  pub fn account_raster_resource(&mut self, key: RasterKey, bytes: usize) {
    if bytes == 0 {
      return;
    }
    if self.retained_rasters.insert(key) {
      self.account_raster_bytes(bytes);
    }
  }

  /// Current content generation; bumps on every recorded mutation. Part of
  /// the drawImage dedup key for canvas sources -- see retained_rasters.
  pub fn content_version(&self) -> u64 {
    self.content_version
  }

  /// Bump the content generation for a mutation that bypassed the recording
  /// (a direct write to the surface, e.g. a Lottie frame or the
  /// `alpha: false` base fill). The written pixels COW the surface raster
  /// exactly like a recorded op does, so an unchanged generation would let a
  /// dest dedup key alias the new raster under the old charge.
  pub(crate) fn note_direct_mutation(&mut self) {
    self.content_version += 1;
  }

  /// Record that a direct surface write (lottie frame, alpha:false base
  /// fill) bypassed the recording. Only valid right after flush(), which
  /// already replayed every layer onto the surface: their content lives on
  /// in the pixels, so the stale layers are dropped WITHOUT a snapshot.
  /// With nothing retaining the surface raster, the next direct write
  /// proceeds in place instead of copy-on-writing the whole canvas per
  /// frame. Until a rebase snapshot materializes (Context::get_picture),
  /// `layers` hold only post-write content and get_picture() reports None.
  pub(crate) fn note_surface_write(&mut self) {
    self.layers.clear();
    self.depth = 0;
    self.cached_picture = None;
    self.layers_at_cache = 0;
    self.pending_bytes = 0;
    self.raster_bytes = 0;
    self.retained_rasters.clear();
    self.surface_dirty = true;
  }

  /// Whether an unrebased direct surface write leaves `layers` incomplete.
  /// See surface_dirty.
  pub(crate) fn surface_dirty(&self) -> bool {
    self.surface_dirty
  }

  /// Whether the pending recording has grown past the configured limit and
  /// should be flushed. See Context::flush_if_recording_limit_exceeded.
  pub fn recording_limit_exceeded(&self) -> bool {
    self.pending_bytes >= self.recording_limit
  }

  /// Override the byte cap that trips the recording flush. Test-only hook:
  /// a small limit exercises the flush path deterministically without
  /// accumulating 32 MiB of ops. `reset()` deliberately leaves it alone --
  /// a small limit is a property of the test, not of the recorded content
  /// reset() discards.
  #[cfg(test)]
  pub(crate) fn set_recording_limit(&mut self, bytes: usize) {
    self.recording_limit = bytes;
  }

  /// Estimated bytes charged to the pending recording since the last
  /// consolidation or reset. Test-only introspection.
  #[cfg(test)]
  pub(crate) fn pending_bytes(&self) -> usize {
    self.pending_bytes
  }

  /// Number of recorded layers awaiting consolidation. Test-only
  /// introspection.
  #[cfg(test)]
  pub(crate) fn layer_count(&self) -> usize {
    self.layers.len()
  }

  /// Distinct raster/payload identities charged in the current window.
  /// Test-only introspection.
  #[cfg(test)]
  pub(crate) fn retained_raster_count(&self) -> usize {
    self.retained_rasters.len()
  }

  /// Successful consolidations since construction. Test-only introspection.
  #[cfg(test)]
  pub(crate) fn consolidations(&self) -> u64 {
    self.consolidations
  }

  /// SkPicture::approximateBytesUsed of every layer, the pending recording
  /// finished into one first: what the charged ops really hold. Test-only
  /// introspection.
  #[cfg(test)]
  pub(crate) fn recorded_bytes(&mut self) -> usize {
    self.promote_layer();
    self.layers.iter().map(SkPicture::approx_bytes_used).sum()
  }

  /// Bytes of approx_bytes_used-invisible payload this recorder's pictures
  /// still retain: pinned pixel copies, recorded typeface refs, and the
  /// consolidated snapshot raster. drawCanvas charges the destination for it
  /// because SkPicture::approximateBytesUsed excludes referenced images
  /// (skia/include/core/SkPicture.h). Vector-record bytes are excluded on
  /// purpose -- the destination's drawPicture charge covers those.
  pub fn retained_raster_bytes(&self) -> usize {
    self.raster_bytes
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::sk::{ColorSpace, Surface};

  /// Opaque-white RGBA pixels for put_pixels draws.
  fn white_pixels(width: usize, height: usize) -> Vec<u8> {
    let mut pixels = vec![0u8; width * height * 4];
    for px in pixels.as_chunks_mut::<4>().0 {
      *px = [255, 255, 255, 255];
    }
    pixels
  }

  /// A raster surface snapshot for consolidate_with_snapshot.
  fn snapshot_of(width: u32, height: u32) -> SkImage {
    Surface::new_rgba_premultiplied(width, height, ColorSpace::default(), Default::default())
      .and_then(|surface| surface.make_image_snapshot())
      .expect("snapshot")
  }

  /// Record `count` state ops (canvas access only -- no pixels committed).
  fn record_state_ops(recorder: &mut PageRecorder, count: usize) {
    for _ in 0..count {
      let _ = recorder.get_recording_canvas().unwrap();
    }
  }

  // Every recorded op -- including state-only save/translate/clip -- pays the
  // base op charge through get_recording_canvas; only ops that can alter
  // pixels advance the content generation.
  #[test]
  fn recorded_ops_charge_base_bytes_but_only_paints_bump_version() {
    let mut recorder = PageRecorder::new(64.0, 64.0);
    record_state_ops(&mut recorder, 4);
    assert_eq!(recorder.pending_bytes(), 4 * BYTES_PER_RECORDED_OP);
    assert_eq!(recorder.content_version(), 0);
    recorder.note_paint_op();
    assert_eq!(recorder.content_version(), 1);
    recorder.note_direct_mutation();
    assert_eq!(recorder.content_version(), 2);
  }

  // put_pixels bumps the generation once, pins the pixel payload in
  // raster_bytes and promotes the pixel draw to a layer.
  #[test]
  fn put_pixels_bumps_version_and_pins_pixel_bytes() {
    let mut recorder = PageRecorder::new(8.0, 8.0);
    let pixels = white_pixels(8, 8);
    recorder.put_pixels(8 * 8 * 4, |canvas| {
      canvas.put_image_data(
        pixels.as_ptr(),
        8,
        8,
        0.0,
        0.0,
        0.0,
        0.0,
        8.0,
        8.0,
        ColorSpace::default(),
        true,
        false,
      );
    });
    assert_eq!(recorder.content_version(), 1);
    assert_eq!(recorder.layer_count(), 1);
    assert_eq!(recorder.retained_raster_bytes(), 8 * 8 * 4);
    assert_eq!(
      recorder.pending_bytes(),
      8 * 8 * 4 + BYTES_PER_PICTURE_LAYER
    );
  }

  // One retained key is charged once per recording window; a new generation
  // (source mutated), a different namespace (picture uid vs resource id) and
  // a fresh window (post-consolidate) each re-charge. Zero-byte resources are
  // skipped entirely.
  #[test]
  fn raster_resource_charges_once_per_key_per_window() {
    let mut recorder = PageRecorder::new(8.0, 8.0);
    let key = RasterKey::Resource {
      id: 1,
      generation: 0,
    };
    recorder.account_raster_resource(key, 100);
    recorder.account_raster_resource(key, 100);
    assert_eq!(recorder.retained_raster_count(), 1);
    assert_eq!(recorder.retained_raster_bytes(), 100);

    recorder.account_raster_resource(
      RasterKey::Resource {
        id: 1,
        generation: 1,
      },
      50,
    );
    recorder.account_raster_resource(RasterKey::Picture { uid: 1 }, 70);
    assert_eq!(recorder.retained_raster_count(), 3);
    assert_eq!(recorder.retained_raster_bytes(), 220);

    recorder.account_raster_resource(
      RasterKey::Resource {
        id: 2,
        generation: 0,
      },
      0,
    );
    assert_eq!(recorder.retained_raster_count(), 3);

    // Consolidation releases the layers that pinned the keys, so the same
    // identity re-charges in the next window.
    recorder.consolidate_with_snapshot(snapshot_of(8, 8));
    assert_eq!(recorder.retained_raster_count(), 0);
    recorder.account_raster_resource(key, 100);
    assert_eq!(recorder.retained_raster_count(), 1);
    assert_eq!(recorder.retained_raster_bytes(), 8 * 8 * 4 + 100);
  }

  // Consolidation replaces all layers with the snapshot picture, clears the
  // dedup set and leaves pending at zero with raster_bytes = w*h*4.
  #[test]
  fn consolidate_with_snapshot_collapses_the_recording() {
    let mut recorder = PageRecorder::new(16.0, 16.0);
    let pixels = white_pixels(16, 16);
    recorder.put_pixels(16 * 16 * 4, |canvas| {
      canvas.put_image_data(
        pixels.as_ptr(),
        16,
        16,
        0.0,
        0.0,
        0.0,
        0.0,
        16.0,
        16.0,
        ColorSpace::default(),
        true,
        false,
      );
    });
    // A second paint leaves pending record bytes promote_layer can finalize.
    let canvas = recorder.get_recording_canvas().unwrap();
    canvas.clear();
    recorder.note_paint_op();
    assert_eq!(recorder.layer_count(), 1);
    assert!(recorder.pending_bytes() > 0);

    recorder.consolidate_with_snapshot(snapshot_of(16, 16));
    assert_eq!(recorder.pending_bytes(), 0);
    assert_eq!(recorder.layer_count(), 1);
    assert_eq!(recorder.retained_raster_bytes(), 16 * 16 * 4);
    assert_eq!(recorder.retained_raster_count(), 0);
    assert!(!recorder.surface_dirty());
    assert_eq!(recorder.consolidations(), 1);
  }

  // A direct surface write drops the flushed layers without a snapshot and
  // marks the composite incomplete (get_picture -> None) until a rebase
  // consolidates the post-write surface raster back in.
  #[test]
  fn note_surface_write_marks_layers_stale_until_rebased() {
    let mut recorder = PageRecorder::new(16.0, 16.0);
    let pixels = white_pixels(16, 16);
    recorder.put_pixels(16 * 16 * 4, |canvas| {
      canvas.put_image_data(
        pixels.as_ptr(),
        16,
        16,
        0.0,
        0.0,
        0.0,
        0.0,
        16.0,
        16.0,
        ColorSpace::default(),
        true,
        false,
      );
    });
    assert!(recorder.layer_count() > 0);

    recorder.note_surface_write();
    assert!(recorder.surface_dirty());
    assert_eq!(recorder.layer_count(), 0);
    assert_eq!(recorder.pending_bytes(), 0);
    assert_eq!(recorder.retained_raster_bytes(), 0);
    assert_eq!(recorder.retained_raster_count(), 0);
    assert!(recorder.get_picture().is_none());

    // Context::get_picture performs this rebase itself; the recorder half is
    // that consolidation clears the dirty flag and re-pins the raster.
    recorder.consolidate_with_snapshot(snapshot_of(16, 16));
    assert!(!recorder.surface_dirty());
    assert_eq!(recorder.retained_raster_bytes(), 16 * 16 * 4);
  }

  // reset() zeroes every accounting counter and bumps the generation, but
  // deliberately keeps a shrunken recording_limit -- it is test
  // configuration, not recorded content.
  #[test]
  fn reset_zeroes_accounting_and_keeps_the_limit() {
    let mut recorder = PageRecorder::new(16.0, 16.0);
    recorder.set_recording_limit(300);
    let pixels = white_pixels(16, 16);
    recorder.put_pixels(16 * 16 * 4, |canvas| {
      canvas.put_image_data(
        pixels.as_ptr(),
        16,
        16,
        0.0,
        0.0,
        0.0,
        0.0,
        16.0,
        16.0,
        ColorSpace::default(),
        true,
        false,
      );
    });
    let version = recorder.content_version();
    assert!(recorder.pending_bytes() > 0);

    recorder.reset(16.0, 16.0);
    assert_eq!(recorder.pending_bytes(), 0);
    assert_eq!(recorder.layer_count(), 0);
    assert_eq!(recorder.retained_raster_bytes(), 0);
    assert_eq!(recorder.retained_raster_count(), 0);
    assert_eq!(recorder.content_version(), version + 1);

    // The shrunken limit survives reset.
    recorder.account_raster_bytes(400);
    assert!(recorder.recording_limit_exceeded());
  }

  // should_consolidate needs >1 layer, or one layer over the byte cap.
  #[test]
  fn should_consolidate_gates_on_layers_and_cap() {
    let mut recorder = PageRecorder::new(8.0, 8.0);
    assert!(!recorder.should_consolidate());
    recorder.put_pixels(4, |canvas| {
      canvas.clear();
    });
    assert!(!recorder.should_consolidate());
    recorder.put_pixels(4, |canvas| {
      canvas.clear();
    });
    assert!(recorder.should_consolidate());
  }
}
