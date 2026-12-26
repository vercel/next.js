use std::{fmt::Write, sync::LazyLock};

use anyhow::Result;
use bincode::{Decode, Encode};
use regex::Regex;
use turbo_rcstr::RcStr;
use turbo_tasks::{ReadRef, ResolvedVc, ValueToString, ValueToStringRef, Vc, turbofmt};
use turbo_tasks_fs::FileSystemPath;
use turbo_tasks_hash::{DeterministicHash, Xxh3Hash64Hasher, encode_base38, hash_xxh3_hash64};

use crate::resolve::ModulePart;

/// Returns `true` if applying the `rename_as` pattern to `path` would only append an extension the
/// path already has, e.g. `*.css` on `foo.css` or `foo.module.css`.
///
/// [`AssetIdent::rename_as`] replaces `*` with the full path, so without this check `*.css` would
/// rename `foo.module.css` to `foo.module.css.css`. The renamed path no longer ends in
/// `.module.css`, so the source would be processed as global CSS instead of as a CSS module.
/// Keeping the original ident makes such a rename behave like no rename.
pub fn is_redundant_rename(rename_as: &str, path: &str) -> bool {
    rename_as
        .strip_prefix('*')
        .is_some_and(|suffix| !suffix.is_empty() && !suffix.contains('*') && path.ends_with(suffix))
}

/// A layer identifies a distinct part of the module graph.
#[turbo_tasks::task_input]
#[derive(Clone, Hash, Debug, DeterministicHash, Eq, PartialEq, Encode, Decode)]
pub struct Layer {
    name: RcStr,
    user_friendly_name: Option<RcStr>,
}

impl Layer {
    pub fn new(name: RcStr) -> Self {
        debug_assert!(!name.is_empty());
        Self {
            name,
            user_friendly_name: None,
        }
    }
    pub fn new_with_user_friendly_name(name: RcStr, user_friendly_name: RcStr) -> Self {
        debug_assert!(!name.is_empty());
        debug_assert!(!user_friendly_name.is_empty());
        Self {
            name,
            user_friendly_name: Some(user_friendly_name),
        }
    }

    /// Returns a user friendly name for this layer
    pub fn user_friendly_name(&self) -> &RcStr {
        self.user_friendly_name.as_ref().unwrap_or(&self.name)
    }

    pub fn name(&self) -> &RcStr {
        &self.name
    }
}

#[turbo_tasks::value(task_input)]
#[derive(Clone, Debug, Hash)]
pub struct AssetIdent {
    /// The primary path of the asset
    pub path: FileSystemPath,
    /// The query string of the asset this is either the empty string or a query string that starts
    /// with a `?` (e.g. `?foo=bar`)
    pub query: RcStr,
    /// The fragment of the asset, this is either the empty string or a fragment string that starts
    /// with a `#` (e.g. `#foo`)
    pub fragment: RcStr,
    /// The assets that are nested in this asset
    pub assets: Vec<(RcStr, ResolvedVc<AssetIdent>)>,
    /// The modifiers of this asset (e.g. `client chunks`)
    pub modifiers: Vec<RcStr>,
    /// The parts of the asset that are (ECMAScript) modules
    pub parts: Vec<ModulePart>,
    /// The asset layer the asset was created from.
    pub layer: Option<Layer>,
    /// The MIME content type, if this asset was created from a data URL.
    pub content_type: Option<RcStr>,
}

impl AssetIdent {
    /// Creates an [AssetIdent] from a [FileSystemPath].
    ///
    /// Returns an owned value; call [`AssetIdent::into_vc`] at the end of the builder chain to
    /// turn it into a [`Vc<AssetIdent>`].
    pub fn from_path(path: FileSystemPath) -> Self {
        AssetIdent {
            path,
            query: RcStr::default(),
            fragment: RcStr::default(),
            assets: Vec::new(),
            modifiers: Vec::new(),
            parts: Vec::new(),
            layer: None,
            content_type: None,
        }
    }

    /// Finalizes the builder by turning the owned [`AssetIdent`] into a cached [`Vc<AssetIdent>`].
    pub fn into_vc(self) -> Vc<Self> {
        // This optimizes cache misses in cold builds by only storing one copy of the AssetIdent.
        AssetIdent::new_inner(ReadRef::new_owned(self))
    }

    pub fn with_query(mut self, query: RcStr) -> Self {
        self.query = query;
        self
    }

    pub fn with_fragment(mut self, fragment: RcStr) -> Self {
        self.fragment = fragment;
        self
    }

    pub fn with_modifier(mut self, modifier: RcStr) -> Self {
        debug_assert!(!modifier.is_empty(), "modifiers cannot be empty.");
        self.modifiers.push(modifier);
        self
    }

    pub fn with_part(mut self, part: ModulePart) -> Self {
        self.parts.push(part);
        self
    }

    pub fn with_path(mut self, path: FileSystemPath) -> Self {
        self.path = path;
        self
    }

    pub fn with_layer(mut self, layer: Layer) -> Self {
        self.layer = Some(layer);
        self
    }

    pub fn with_content_type(mut self, content_type: RcStr) -> Self {
        self.content_type = Some(content_type);
        self
    }

    pub fn with_asset(mut self, key: RcStr, asset: ResolvedVc<AssetIdent>) -> Self {
        self.assets.push((key, asset));
        self
    }

    /// Replaces the path with `pattern`, where `*` stands for the current path. See
    /// [`is_redundant_rename`] for patterns that should keep the path as is.
    pub fn rename_as(mut self, pattern: &str) -> Self {
        self.path = FileSystemPath::new_normalized_unchecked(
            self.path.fs,
            pattern.replace('*', &self.path.path).into(),
        );
        self.content_type = None;
        self
    }
}

#[turbo_tasks::value_impl]
impl AssetIdent {
    #[turbo_tasks::function(skip_cell_serialization)]
    fn new_inner(ident: ReadRef<AssetIdent>) -> Vc<Self> {
        debug_assert!(
            ident.query.is_empty() || ident.query.starts_with("?"),
            "query should be empty or start with a `?`"
        );
        debug_assert!(
            ident.fragment.is_empty() || ident.fragment.starts_with("#"),
            "query should be empty or start with a `?`"
        );
        ReadRef::cell(ident)
    }

    /// Computes a unique output asset name for the given asset identifier.
    /// TODO(alexkirsz) This is `turbopack-browser` specific, as
    /// `turbopack-nodejs` would use a content hash instead. But for now
    /// both are using the same name generation logic.
    #[turbo_tasks::function]
    pub async fn output_name(
        &self,
        context_path: FileSystemPath,
        prefix: Option<RcStr>,
        expected_extension: RcStr,
    ) -> Result<Vc<RcStr>> {
        debug_assert!(
            expected_extension.starts_with("."),
            "the extension should include the leading '.', got '{expected_extension}'"
        );
        // TODO(PACK-2140): restrict character set to A–Za–z0–9-_.~'()
        // to be compatible with all operating systems + URLs.

        // For clippy -- This explicit deref is necessary
        let path = &self.path;
        let mut name = if let Some(inner) = context_path.get_path_to(path) {
            escape_file_path(inner)
        } else {
            escape_file_path(&self.path.to_string_ref().await?)
        };
        let removed_extension = name.ends_with(&*expected_extension);
        if removed_extension {
            name.truncate(name.len() - expected_extension.len());
        }
        // This step ensures that leading dots are not preserved in file names. This is
        // important as some file servers do not serve files with leading dots (e.g.
        // Next.js).
        let mut name = clean_additional_extensions(&name);
        if let Some(prefix) = prefix {
            name = format!("{prefix}-{name}");
        }

        let default_modifier = match expected_extension.as_str() {
            ".js" => Some("ecmascript"),
            ".css" => Some("css"),
            _ => None,
        };

        let mut hasher = Xxh3Hash64Hasher::new();
        let mut has_hash = false;
        let AssetIdent {
            path: _,
            query,
            fragment,
            assets,
            modifiers,
            parts,
            layer,
            content_type,
        } = self;
        if !query.is_empty() {
            0_u8.deterministic_hash(&mut hasher);
            query.deterministic_hash(&mut hasher);
            has_hash = true;
        }
        if !fragment.is_empty() {
            1_u8.deterministic_hash(&mut hasher);
            fragment.deterministic_hash(&mut hasher);
            has_hash = true;
        }
        for (key, ident) in assets.iter() {
            2_u8.deterministic_hash(&mut hasher);
            key.deterministic_hash(&mut hasher);
            ident.to_string().await?.deterministic_hash(&mut hasher);
            has_hash = true;
        }
        for modifier in modifiers.iter() {
            if let Some(default_modifier) = default_modifier
                && *modifier == default_modifier
            {
                continue;
            }
            3_u8.deterministic_hash(&mut hasher);
            modifier.deterministic_hash(&mut hasher);
            has_hash = true;
        }
        for part in parts.iter() {
            4_u8.deterministic_hash(&mut hasher);
            match part {
                ModulePart::Evaluation => {
                    1_u8.deterministic_hash(&mut hasher);
                }
                ModulePart::Export(export) => {
                    2_u8.deterministic_hash(&mut hasher);
                    export.deterministic_hash(&mut hasher);
                }
                ModulePart::PartialExport { export, member } => {
                    3_u8.deterministic_hash(&mut hasher);
                    export.deterministic_hash(&mut hasher);
                    member.deterministic_hash(&mut hasher);
                }
                ModulePart::RenamedExport {
                    original_export,
                    export,
                } => {
                    4_u8.deterministic_hash(&mut hasher);
                    original_export.deterministic_hash(&mut hasher);
                    export.deterministic_hash(&mut hasher);
                }
                ModulePart::RenamedNamespace { export } => {
                    5_u8.deterministic_hash(&mut hasher);
                    export.deterministic_hash(&mut hasher);
                }
                ModulePart::RenamedPartialNamespace { export, member } => {
                    6_u8.deterministic_hash(&mut hasher);
                    export.deterministic_hash(&mut hasher);
                    member.deterministic_hash(&mut hasher);
                }
                ModulePart::Internal(id) => {
                    7_u8.deterministic_hash(&mut hasher);
                    id.deterministic_hash(&mut hasher);
                }
                ModulePart::Locals => {
                    8_u8.deterministic_hash(&mut hasher);
                }
                ModulePart::Exports => {
                    9_u8.deterministic_hash(&mut hasher);
                }
                ModulePart::Facade => {
                    10_u8.deterministic_hash(&mut hasher);
                }
            }

            has_hash = true;
        }
        if let Some(layer) = layer {
            5_u8.deterministic_hash(&mut hasher);
            layer.deterministic_hash(&mut hasher);
            has_hash = true;
        }
        if let Some(content_type) = content_type {
            6_u8.deterministic_hash(&mut hasher);
            content_type.deterministic_hash(&mut hasher);
            has_hash = true;
        }

        if has_hash {
            let hash = encode_base38(hasher.finish());
            // Use the complete fixed-width base38 encoding of the 64-bit hash.
            //
            // This suffix is what distinguishes idents that share a readable
            // name prefix, so truncating it makes distinct output paths collide
            // for large module graphs, failing the build with "Two or more
            // assets with different content were emitted to the same output
            // path". Keeping all 64 bits removes that failure mode, at the cost
            // of a slightly longer file name.
            write!(name, "_{hash}")?;
        }

        // Location in "path" where hashed and named parts are split.
        // Everything before i is hashed and after i named.
        let mut i = 0;
        static NODE_MODULES: &str = "_node_modules_";
        if let Some(j) = name.rfind(NODE_MODULES) {
            i = j + NODE_MODULES.len();
        }
        const MAX_FILENAME: usize = 80;
        if name.len() - i > MAX_FILENAME {
            i = name.len() - MAX_FILENAME;
            // Keep the suffix within the byte limit without splitting a UTF-8 character.
            while !name.is_char_boundary(i) {
                i += 1;
            }
            if let Some(j) = name[i..].find('_')
                && j < 20
            {
                i += j + 1;
            }
        }
        if i > 0 {
            let hash = encode_base38(hash_xxh3_hash64(&name.as_bytes()[..i]));
            // 4 base38 chars ≈ 21 bits — just a short disambiguator prefix
            let truncated_hash = &hash[..4];
            name = format!("{}_{}", truncated_hash, &name[i..]);
        }
        // We need to make sure that `.json` and `.json.js` doesn't end up with the same
        // name. So when we add an extra extension when want to mark that with a "._"
        // suffix.
        if !removed_extension {
            name += "._";
        }
        name += &expected_extension;
        Ok(Vc::cell(name.into()))
    }

    /// Like .to_string() but with `layer` overwritten to None.
    #[turbo_tasks::function]
    pub async fn to_string_without_layer(&self) -> Result<Vc<RcStr>> {
        let mut ident_without_layer = self.clone();
        ident_without_layer.layer = None;
        Ok(Vc::cell(ident_without_layer.to_string_ref().await?))
    }
}

#[turbo_tasks::value_impl]
impl ValueToString for AssetIdent {
    #[turbo_tasks::function]
    async fn to_string(&self) -> Result<Vc<RcStr>> {
        Ok(Vc::cell(self.to_string_ref().await?))
    }
}

impl ValueToStringRef for AssetIdent {
    async fn to_string_ref(&self) -> Result<RcStr> {
        // The query string/fragment is either empty or non-empty starting with
        // `?` so we can just concat
        let mut s = turbofmt!("{}{}{}", self.path, self.query, self.fragment)
            .await?
            .into_owned();

        if !self.assets.is_empty() {
            s.push_str(" {");

            for (i, (key, asset)) in self.assets.iter().enumerate() {
                if i > 0 {
                    s.push(',');
                }

                let asset_str = asset.to_string().await?;
                write!(s, " {key} => {asset_str:?}")?;
            }

            s.push_str(" }");
        }

        if let Some(layer) = &self.layer {
            write!(s, " [{}]", layer.name)?;
        }

        if !self.modifiers.is_empty() {
            s.push_str(" (");

            for (i, modifier) in self.modifiers.iter().enumerate() {
                if i > 0 {
                    s.push_str(", ");
                }

                s.push_str(modifier);
            }

            s.push(')');
        }

        if let Some(content_type) = &self.content_type {
            write!(s, " <{content_type}>")?;
        }

        if !self.parts.is_empty() {
            for part in self.parts.iter() {
                if !matches!(part, ModulePart::Facade) {
                    // facade is not included in ident as switching between facade and non-facade
                    // shouldn't change the ident
                    write!(s, " <{part}>")?;
                }
            }
        }

        Ok(s.into())
    }
}

fn escape_file_path(s: &str) -> String {
    static SEPARATOR_REGEX: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[/#?:]").unwrap());
    SEPARATOR_REGEX.replace_all(s, "_").to_string()
}

fn clean_additional_extensions(s: &str) -> String {
    s.replace('.', "_")
}

#[cfg(test)]
pub mod tests {
    use turbo_rcstr::{RcStr, rcstr};
    use turbo_tasks::Vc;
    use turbo_tasks_backend::{BackendOptions, TurboTasksBackend, noop_backing_storage};
    use turbo_tasks_fs::{FileSystem, VirtualFileSystem};

    use crate::ident::AssetIdent;

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_output_name_escaping() {
        let tt = turbo_tasks::TurboTasks::new(TurboTasksBackend::new(
            BackendOptions::default(),
            noop_backing_storage(),
        ));
        tt.run_once(async move {
            #[turbo_tasks::function(operation, root)]
            async fn output_name_operation() -> anyhow::Result<Vc<RcStr>> {
                let fs = VirtualFileSystem::new_with_name(rcstr!("test"));
                let root = fs.root().owned().await?;

                let asset_ident = AssetIdent::from_path(root.join("a:b?c#d.js")?).into_vc();
                let output_name = asset_ident
                    .output_name(root, Some(rcstr!("prefix")), rcstr!(".js"))
                    .await?;
                Ok(Vc::cell((*output_name).clone()))
            }

            let output_name = output_name_operation().read_strongly_consistent().await?;
            assert_eq!(&*output_name, "prefix-a_b_c_d.js");

            Ok(())
        })
        .await
        .unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_output_name_truncation_utf8() {
        let tt = turbo_tasks::TurboTasks::new(TurboTasksBackend::new(
            BackendOptions::default(),
            noop_backing_storage(),
        ));
        tt.run_once(async move {
            #[turbo_tasks::function(operation, root)]
            async fn output_name_operation(filename: RcStr) -> anyhow::Result<Vc<RcStr>> {
                let fs = VirtualFileSystem::new_with_name(rcstr!("test"));
                let root = fs.root().owned().await?;
                let ident = AssetIdent::from_path(root.join(&filename)?).into_vc();
                let output = ident.output_name(root, None, rcstr!(".css")).await?;
                Ok(Vc::cell((*output).clone()))
            }

            for character in ['å', '界', '🦀'] {
                let width = character.len_utf8();
                for offset in 1..width {
                    // Position the 80-byte suffix boundary inside the character.
                    let tail = "z".repeat(80 - width + offset);
                    let filename = format!("{}{character}{tail}.css", "a".repeat(16));
                    let output = output_name_operation(filename.into())
                        .read_strongly_consistent()
                        .await?;

                    // Advancing to the next boundary removes the entire character.
                    assert!(output.ends_with(&format!("_{tail}.css")));
                    // Four hash characters, separator, at most 80 bytes, extension.
                    assert!(output.len() <= 4 + 1 + 80 + 4);
                }
            }

            let output = output_name_operation(rcstr!("short.css"))
                .read_strongly_consistent()
                .await?;
            assert_eq!(&*output, "short.css");

            Ok(())
        })
        .await
        .unwrap();
    }
}
