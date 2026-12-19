use std::{
    hash::{Hash, Hasher},
    ops::Deref,
};

use anyhow::Result;
use either::Either;
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::Vc;
use turbo_tasks_hash::{DeterministicHasher, Xxh3Hash64Hasher};
use turbopack_core::chunk::{ChunkingContext, EmitOption, chunking_context::find_emit_option};

/// Options for the JavaScript minifier (SWC Next, see [`crate::minify`]).
///
/// This is the subset of the minifier's options that Turbopack sets, owned by Turbopack so that it
/// can be compared and hashed. Everything not listed here uses the minifier's defaults.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct MinifyOptions {
    /// Compression settings. `None` disables compression.
    pub compress: Option<CompressOptions>,
    /// Name mangling settings. `None` disables mangling.
    pub mangle: Option<MangleOptions>,
}

/// The compression target when none is set: ES5, the default of the SWC minifier that SWC Next
/// replaced. With it, minification does not raise the syntax level of the code. (SWC Next's own
/// default is ES2019.)
pub const DEFAULT_COMPRESS_TARGET: u16 = 5;

/// Compression settings of [`MinifyOptions`].
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct CompressOptions {
    /// The newest ECMAScript edition that compression may introduce syntax of: 5 or an edition
    /// year. Syntax that is already in the input is kept. Defaults to
    /// [`DEFAULT_COMPRESS_TARGET`].
    pub target: u16,
    /// Keep the names of classes, and keep anonymous classes in the bindings that name them.
    pub keep_class_names: bool,
    /// Keep the names of functions, and keep anonymous functions in the bindings that name them.
    pub keep_fn_names: bool,
}

impl Default for CompressOptions {
    fn default() -> Self {
        Self {
            target: DEFAULT_COMPRESS_TARGET,
            keep_class_names: false,
            keep_fn_names: false,
        }
    }
}

/// Name mangling settings of [`MinifyOptions`].
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct MangleOptions {
    /// Names that are never mangled and that mangled names never take.
    pub reserved: Vec<RcStr>,
    /// Order mangled names by the character frequency of the minified code. When `false`, names
    /// are generated in a fixed order (`a`, `b`, `c`, ...).
    pub char_freq: bool,
}

impl Default for MangleOptions {
    fn default() -> Self {
        Self {
            reserved: Vec::new(),
            char_freq: true,
        }
    }
}

/// Ecmascript-specific emit options for controlling minification, indentation,
/// and other code generation settings.
///
/// When no `EcmascriptEmitOptions` is present in the chunking context's emit options,
/// callers should use `EcmascriptEmitOptions::default()` (no minification, indent enabled,
/// merged module comments enabled).
///
/// Minification is configured separately for the two kinds of emitted code:
/// - `chunk_item_minify_options` minifies each chunk item (module factory) on its own before the
///   chunk is assembled. Per-item results are cached per chunk item.
/// - `standalone_minify_options` minifies generated assets that aren't made of chunk items (runtime
///   chunks, evaluate chunks, worker bootstrap code).
#[turbo_tasks::value(shared, serialization = "skip", eq = "manual")]
#[derive(Clone, PartialEq, Eq, Hash)]
pub struct EcmascriptEmitOptions {
    /// Minify options for each chunk item. `None` means chunk items aren't minified.
    #[turbo_tasks(unsafe_ignore)] // holds no `Vc`
    pub chunk_item_minify_options: Option<MinifyOptions>,
    /// Minify options for standalone assets that aren't made of chunk items. `None` means they
    /// aren't minified.
    #[turbo_tasks(unsafe_ignore)] // holds no `Vc`
    pub standalone_minify_options: Option<MinifyOptions>,
    /// Whether to indent JS output (pretty-print).
    pub indent: bool,
    /// Whether to emit `// MERGED MODULE: ...` comments in scope-hoisted output.
    pub merged_module_comments: bool,
}

/// The options used when a chunking context doesn't provide `EcmascriptEmitOptions`.
static DEFAULT: EcmascriptEmitOptions = EcmascriptEmitOptions {
    chunk_item_minify_options: None,
    standalone_minify_options: None,
    indent: true,
    merged_module_comments: true,
};

impl Default for EcmascriptEmitOptions {
    fn default() -> Self {
        DEFAULT.clone()
    }
}

#[turbo_tasks::value_impl]
impl EmitOption for EcmascriptEmitOptions {}

/// The chunk item minify options of an [`EcmascriptEmitOptions`], in a cell of their own.
///
/// Per-item minification tasks take this cell as input instead of the whole emit options, so
/// changing other emit options doesn't invalidate cached per-item results.
#[turbo_tasks::value(shared, serialization = "skip", eq = "manual")]
#[derive(Clone, PartialEq, Eq, Hash)]
pub struct ChunkItemMinifyOptions {
    #[turbo_tasks(unsafe_ignore)] // holds no `Vc`
    pub options: Option<MinifyOptions>,
}

#[turbo_tasks::value_impl]
impl EcmascriptEmitOptions {
    /// Projects the chunk item minify options into their own cell. See
    /// [`ChunkItemMinifyOptions`].
    #[turbo_tasks::function]
    pub fn chunk_item_minify(&self) -> Vc<ChunkItemMinifyOptions> {
        ChunkItemMinifyOptions {
            options: self.chunk_item_minify_options.clone(),
        }
        .cell()
    }
}

/// Builder for `EcmascriptEmitOptions`.
pub struct EcmascriptEmitOptionsBuilder {
    options: EcmascriptEmitOptions,
}

impl EcmascriptEmitOptions {
    pub fn builder() -> EcmascriptEmitOptionsBuilder {
        EcmascriptEmitOptionsBuilder {
            options: EcmascriptEmitOptions::default(),
        }
    }

    /// A reference to the default options (no minification, indent enabled, comments enabled).
    pub fn default_ref() -> &'static EcmascriptEmitOptions {
        &DEFAULT
    }

    /// Look up `EcmascriptEmitOptions` from a chunking context's emit options,
    /// falling back to a static default (no minification, indent enabled, comments enabled).
    ///
    /// Returns an `impl Deref<Target = EcmascriptEmitOptions>` — either a `ReadRef` from the
    /// chunking context or a reference to the static default, without allocating.
    pub async fn get_or_default(
        chunking_context: Vc<Box<dyn ChunkingContext>>,
    ) -> Result<impl Deref<Target = EcmascriptEmitOptions>> {
        let opts =
            find_emit_option::<EcmascriptEmitOptions>(chunking_context.emit_options()).await?;
        Ok(match opts {
            Some(vc) => Either::Left(vc.await?),
            None => Either::Right(&DEFAULT),
        })
    }

    /// Like [`Self::get_or_default`], but returns a cell. Used when the options need to be passed
    /// to another turbo-tasks function.
    pub async fn get_vc_or_default(
        chunking_context: Vc<Box<dyn ChunkingContext>>,
    ) -> Result<Vc<EcmascriptEmitOptions>> {
        Ok(
            find_emit_option::<EcmascriptEmitOptions>(chunking_context.emit_options())
                .await?
                .unwrap_or_else(|| EcmascriptEmitOptions::default().cell()),
        )
    }

    /// A hash of all options, stable across runs and platforms.
    ///
    /// Used to make chunk versions depend on the emit options, since they change the emitted
    /// bytes without changing any module's own hash.
    pub fn deterministic_hash(&self) -> u64 {
        let mut hasher = Xxh3StdHasher(Xxh3Hash64Hasher::new());
        self.hash(&mut hasher);
        hasher.finish()
    }
}

/// Adapts [`Xxh3Hash64Hasher`] to [`std::hash::Hasher`] so that types implementing
/// [`std::hash::Hash`] (such as [`MinifyOptions`]) get a stable hash.
///
/// Integer writes are normalized to fixed-width little-endian bytes, because the default
/// [`Hasher`] methods use native endianness and `usize` width.
struct Xxh3StdHasher(Xxh3Hash64Hasher);

impl Hasher for Xxh3StdHasher {
    fn write(&mut self, bytes: &[u8]) {
        self.0.write_bytes(bytes);
    }

    fn write_u8(&mut self, i: u8) {
        self.write(&[i]);
    }

    fn write_u16(&mut self, i: u16) {
        self.write(&i.to_le_bytes());
    }

    fn write_u32(&mut self, i: u32) {
        self.write(&i.to_le_bytes());
    }

    fn write_u64(&mut self, i: u64) {
        self.write(&i.to_le_bytes());
    }

    fn write_u128(&mut self, i: u128) {
        self.write(&i.to_le_bytes());
    }

    fn write_usize(&mut self, i: usize) {
        self.write_u64(i as u64);
    }

    fn write_i8(&mut self, i: i8) {
        self.write_u8(i as u8);
    }

    fn write_i16(&mut self, i: i16) {
        self.write_u16(i as u16);
    }

    fn write_i32(&mut self, i: i32) {
        self.write_u32(i as u32);
    }

    fn write_i64(&mut self, i: i64) {
        self.write_u64(i as u64);
    }

    fn write_i128(&mut self, i: i128) {
        self.write_u128(i as u128);
    }

    fn write_isize(&mut self, i: isize) {
        self.write_i64(i as i64);
    }

    fn finish(&self) -> u64 {
        self.0.finish()
    }
}

/// Adapts minify options for use on a single chunk item.
///
/// Char-frequency mangling orders mangled names by the character frequency of the code being
/// minified. Per item, that order differs from factory to factory, which hurts gzip across the
/// chunk. A fixed order keeps names consistent between factories. (Char-frequency mangling was
/// also seen to break React's generated stack traces.)
fn for_chunk_items(mut options: MinifyOptions) -> MinifyOptions {
    if let Some(mangle) = &mut options.mangle {
        mangle.char_freq = false;
    }
    options
}

impl EcmascriptEmitOptionsBuilder {
    /// Applies a minification preset: `options` for standalone assets, the same options adapted
    /// for chunk items (see [`for_chunk_items`]), and the settings shared by all presets.
    fn apply_minify_preset(&mut self, options: MinifyOptions) {
        self.options.chunk_item_minify_options = Some(for_chunk_items(options.clone()));
        self.options.standalone_minify_options = Some(options);
        self.options.indent = false;
        self.options.merged_module_comments = false;
    }

    /// Set the minify options for each chunk item, used as given.
    pub fn chunk_item_minify_options(mut self, opts: Option<MinifyOptions>) -> Self {
        self.options.chunk_item_minify_options = opts;
        self
    }

    /// Set the minify options for standalone assets (runtime, evaluate and worker code).
    pub fn standalone_minify_options(mut self, opts: Option<MinifyOptions>) -> Self {
        self.options.standalone_minify_options = opts;
        self
    }

    /// Preset: minify with optimal-size mangling (char-freq enabled for standalone assets).
    /// Disables indent and merged module comments.
    pub fn preset_minify_optimal_size(mut self) -> Self {
        self.apply_minify_preset(MinifyOptions {
            compress: Some(CompressOptions::default()),
            mangle: Some(MangleOptions {
                reserved: vec![rcstr!("AbortSignal")],
                char_freq: true,
            }),
        });
        self
    }

    /// Preset: minify with deterministic mangling (no char-freq ordering).
    /// For React SSR contexts that need stable function names across renders.
    /// Disables indent and merged module comments.
    pub fn preset_minify_deterministic(mut self) -> Self {
        self.apply_minify_preset(MinifyOptions {
            compress: Some(CompressOptions::default()),
            mangle: Some(MangleOptions {
                reserved: vec![rcstr!("AbortSignal")],
                char_freq: false,
            }),
        });
        self
    }

    /// Preset: compress only, no mangling.
    /// Keeps class names and function names.
    /// Disables indent and merged module comments.
    pub fn preset_minify_no_mangle(mut self) -> Self {
        self.apply_minify_preset(MinifyOptions {
            compress: Some(CompressOptions {
                keep_class_names: true,
                keep_fn_names: true,
                ..Default::default()
            }),
            mangle: None,
        });
        self
    }

    /// Set the compression target (see [`CompressOptions::target`]) of the chunk item and the
    /// standalone minify options. Call it after a preset. It has no effect where compression is
    /// off.
    pub fn compress_target(mut self, target: u16) -> Self {
        for options in [
            &mut self.options.chunk_item_minify_options,
            &mut self.options.standalone_minify_options,
        ]
        .into_iter()
        .flatten()
        {
            if let Some(compress) = &mut options.compress {
                compress.target = target;
            }
        }
        self
    }

    pub fn indent(mut self, indent: bool) -> Self {
        self.options.indent = indent;
        self
    }

    pub fn merged_module_comments(mut self, comments: bool) -> Self {
        self.options.merged_module_comments = comments;
        self
    }

    pub fn build(self) -> EcmascriptEmitOptions {
        self.options
    }
}

#[cfg(test)]
mod tests {
    use super::EcmascriptEmitOptions;

    #[test]
    fn deterministic_hash_distinguishes_minify_presets() {
        let hashes = [
            EcmascriptEmitOptions::default().deterministic_hash(),
            EcmascriptEmitOptions::builder()
                .preset_minify_optimal_size()
                .build()
                .deterministic_hash(),
            EcmascriptEmitOptions::builder()
                .preset_minify_deterministic()
                .build()
                .deterministic_hash(),
            EcmascriptEmitOptions::builder()
                .preset_minify_no_mangle()
                .build()
                .deterministic_hash(),
        ];

        for (i, a) in hashes.iter().enumerate() {
            for b in &hashes[i + 1..] {
                assert_ne!(a, b);
            }
        }
        assert_eq!(
            hashes[1],
            EcmascriptEmitOptions::builder()
                .preset_minify_optimal_size()
                .build()
                .deterministic_hash()
        );
    }
}
