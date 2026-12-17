//! A source map kept in structured form until it is actually emitted, so that rewriting or
//! embedding a map shares its ropes instead of copying its bytes. `sourcesContent` in
//! particular (the full original source text) would otherwise be copied for every chunking
//! context that rewrites the `sources` URLs and for every chunk source map that embeds the
//! module's map.
//!
//! Fields are stored as verbatim raw JSON snippets ([`Rope`]s) and only decoded when something
//! actually needs their values: `sources` is decoded lazily by
//! [`StructuredSourceMap::rewrite_sources`] when a rewrite changes an entry, and `sourcesContent`
//! of maps built from swc objects is a list of individually pre-escaped [`Rope`]s that are shared
//! into every map that embeds them.
//!
//! [`StructuredSourceMap::to_rope`] emits fields in the same order as `swc_sourcemap`'s
//! serializer, so maps built via [`StructuredSourceMap::from_swc_map`] serialize byte-for-byte
//! identically to what `swc_sourcemap::SourceMap::to_writer` would have produced (pinned by the
//! golden tests below).
//!
//! In the persistent cache, sharing ropes doesn't avoid copies: every persisted map stores its own
//! bytes. A module's map is therefore stored as a [`SplitSourceMap`], whose tail (everything after
//! `sources`) is a cell that the maps of the module's factories reference.

use std::{borrow::Cow, sync::LazyLock};

use anyhow::Result;
use bincode::{Decode, Encode};
use either::Either;
use rustc_hash::FxHashMap;
use serde::Deserialize;
use serde_json::value::RawValue;
use turbo_bincode::new_hash_encoder;
use turbo_tasks::{NonLocalValue, ResolvedVc};
use turbo_tasks_fs::rope::{Rope, RopeBuilder};
use turbo_tasks_hash::{DeterministicHash, DeterministicHasher};

use crate::code_builder::SectionMap;

/// A single source map in structured form. See the module documentation.
#[derive(Clone, Debug, Default, PartialEq, Eq, Encode, Decode, NonLocalValue)]
pub struct StructuredSourceMap {
    // Raw snippet fields hold the field's verbatim JSON value (e.g. `3`, `"..."`, `[...]`).
    // Declaration order mirrors `swc_sourcemap`'s `RawSourceMap`, which is the emission order.
    version: Option<Rope>,
    file: Option<Rope>,
    sources: Option<SourcesField>,
    source_root: Option<Rope>,
    sources_content: Option<SourcesContentField>,
    sections: Option<Rope>,
    names: Option<Rope>,
    scopes: Option<Rope>,
    range_mappings: Option<Rope>,
    mappings: Option<Rope>,
    ignore_list: Option<Rope>,
    x_facebook_offsets: Option<Rope>,
    x_metro_module_paths: Option<Rope>,
    x_facebook_sources: Option<Rope>,
    debug_id_old: Option<Rope>,
    debug_id: Option<Rope>,
}

/// The `sources` field. Kept verbatim until a rewrite actually changes an entry, so maps whose
/// `sources` cannot be decoded (or are never rewritten) round-trip byte-for-byte.
#[derive(Clone, Debug, PartialEq, Eq, Encode, Decode, NonLocalValue)]
enum SourcesField {
    /// The field's verbatim JSON value.
    Raw(Rope),
    /// Decoded form, produced only by [`StructuredSourceMap::rewrite_sources`] when an entry
    /// changed.
    Rewritten(Vec<Option<String>>),
}

/// The `sourcesContent` field.
#[derive(Clone, Debug, PartialEq, Eq, Encode, Decode, NonLocalValue)]
enum SourcesContentField {
    /// The field's verbatim JSON value (maps parsed from external bytes). Never decoded — this
    /// tolerates content JSON that does not decode into Rust strings, e.g. lone surrogate
    /// escapes.
    Raw(Rope),
    /// One entry per source: the pre-escaped JSON value of the source's content — a string
    /// literal (including quotes) or the literal `null`. Shared into every emitted map (maps
    /// built via [`StructuredSourceMap::from_swc_map`]).
    Escaped(Vec<Rope>),
}

/// Deserialization mirror of [`StructuredSourceMap`]. Unknown fields are dropped.
#[derive(Deserialize)]
struct RawFields {
    version: Option<Box<RawValue>>,
    file: Option<Box<RawValue>>,
    sources: Option<Box<RawValue>>,
    #[serde(rename = "sourceRoot")]
    source_root: Option<Box<RawValue>>,
    #[serde(rename = "sourcesContent")]
    sources_content: Option<Box<RawValue>>,
    sections: Option<Box<RawValue>>,
    names: Option<Box<RawValue>>,
    scopes: Option<Box<RawValue>>,
    #[serde(rename = "rangeMappings")]
    range_mappings: Option<Box<RawValue>>,
    mappings: Option<Box<RawValue>>,
    #[serde(rename = "ignoreList")]
    ignore_list: Option<Box<RawValue>>,
    x_facebook_offsets: Option<Box<RawValue>>,
    x_metro_module_paths: Option<Box<RawValue>>,
    x_facebook_sources: Option<Box<RawValue>>,
    #[serde(rename = "debug_id")]
    debug_id_old: Option<Box<RawValue>>,
    #[serde(rename = "debugId")]
    debug_id: Option<Box<RawValue>>,
}

fn into_rope(value: Option<Box<RawValue>>) -> Option<Rope> {
    value.map(|v| Rope::from(v.get().as_bytes().to_vec()))
}

/// JSON-escapes a source's content into the string-literal form stored in `sources_content`.
fn escape_content(content: Option<&str>) -> Rope {
    match content {
        Some(text) => {
            Rope::from(serde_json::to_vec(text).expect("string serialization is infallible"))
        }
        None => {
            static NULL: LazyLock<Rope> = LazyLock::new(|| Rope::from("null"));
            NULL.clone()
        }
    }
}

/// A serde [`Serializer`](serde::Serializer) that splits a struct into its top-level fields,
/// each serialized to its own JSON value. This lets [`StructuredSourceMap::from_serialize`]
/// capture a source map's fields directly from its `Serialize` implementation without
/// materializing — and then re-parsing — the whole serialized document.
struct FieldSplit;

#[derive(Debug)]
struct FieldSplitError(String);

impl std::fmt::Display for FieldSplitError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.0.fmt(f)
    }
}

impl std::error::Error for FieldSplitError {}

impl serde::ser::Error for FieldSplitError {
    fn custom<T: std::fmt::Display>(msg: T) -> Self {
        FieldSplitError(msg.to_string())
    }
}

struct FieldSplitStruct {
    fields: Vec<(&'static str, Vec<u8>)>,
}

impl serde::ser::SerializeStruct for FieldSplitStruct {
    type Ok = Vec<(&'static str, Vec<u8>)>;
    type Error = FieldSplitError;

    fn serialize_field<T: ?Sized + serde::Serialize>(
        &mut self,
        key: &'static str,
        value: &T,
    ) -> Result<(), FieldSplitError> {
        let bytes = serde_json::to_vec(value).map_err(serde::ser::Error::custom)?;
        self.fields.push((key, bytes));
        Ok(())
    }

    fn end(self) -> Result<Self::Ok, FieldSplitError> {
        Ok(self.fields)
    }
}

macro_rules! not_a_struct {
    ($($f:ident($($arg:ty),*) -> $ret:ty;)*) => {
        $(fn $f(self, $(_: $arg),*) -> Result<$ret, FieldSplitError> {
            Err(serde::ser::Error::custom("expected a struct"))
        })*
    };
}

impl serde::Serializer for FieldSplit {
    type Ok = Vec<(&'static str, Vec<u8>)>;
    type Error = FieldSplitError;
    type SerializeSeq = serde::ser::Impossible<Self::Ok, Self::Error>;
    type SerializeTuple = serde::ser::Impossible<Self::Ok, Self::Error>;
    type SerializeTupleStruct = serde::ser::Impossible<Self::Ok, Self::Error>;
    type SerializeTupleVariant = serde::ser::Impossible<Self::Ok, Self::Error>;
    type SerializeMap = serde::ser::Impossible<Self::Ok, Self::Error>;
    type SerializeStruct = FieldSplitStruct;
    type SerializeStructVariant = serde::ser::Impossible<Self::Ok, Self::Error>;

    fn serialize_struct(
        self,
        _name: &'static str,
        len: usize,
    ) -> Result<FieldSplitStruct, FieldSplitError> {
        Ok(FieldSplitStruct {
            fields: Vec::with_capacity(len),
        })
    }

    not_a_struct! {
        serialize_bool(bool) -> Self::Ok;
        serialize_i8(i8) -> Self::Ok;
        serialize_i16(i16) -> Self::Ok;
        serialize_i32(i32) -> Self::Ok;
        serialize_i64(i64) -> Self::Ok;
        serialize_u8(u8) -> Self::Ok;
        serialize_u16(u16) -> Self::Ok;
        serialize_u32(u32) -> Self::Ok;
        serialize_u64(u64) -> Self::Ok;
        serialize_f32(f32) -> Self::Ok;
        serialize_f64(f64) -> Self::Ok;
        serialize_char(char) -> Self::Ok;
        serialize_str(&str) -> Self::Ok;
        serialize_bytes(&[u8]) -> Self::Ok;
        serialize_none() -> Self::Ok;
        serialize_unit() -> Self::Ok;
        serialize_unit_struct(&'static str) -> Self::Ok;
        serialize_unit_variant(&'static str, u32, &'static str) -> Self::Ok;
        serialize_seq(Option<usize>) -> Self::SerializeSeq;
        serialize_tuple(usize) -> Self::SerializeTuple;
        serialize_tuple_struct(&'static str, usize) -> Self::SerializeTupleStruct;
        serialize_tuple_variant(&'static str, u32, &'static str, usize) -> Self::SerializeTupleVariant;
        serialize_map(Option<usize>) -> Self::SerializeMap;
        serialize_struct_variant(&'static str, u32, &'static str, usize) -> Self::SerializeStructVariant;
    }

    fn serialize_some<T: ?Sized + serde::Serialize>(
        self,
        _value: &T,
    ) -> Result<Self::Ok, FieldSplitError> {
        Err(serde::ser::Error::custom("expected a struct"))
    }

    fn serialize_newtype_struct<T: ?Sized + serde::Serialize>(
        self,
        _name: &'static str,
        value: &T,
    ) -> Result<Self::Ok, FieldSplitError> {
        value.serialize(self)
    }

    fn serialize_newtype_variant<T: ?Sized + serde::Serialize>(
        self,
        _name: &'static str,
        _variant_index: u32,
        _variant: &'static str,
        _value: &T,
    ) -> Result<Self::Ok, FieldSplitError> {
        Err(serde::ser::Error::custom("expected a struct"))
    }
}

impl StructuredSourceMap {
    /// Builds from a [`swc_sourcemap::SourceMap`], taking the `sourcesContent` entries out of
    /// the map before serializing the (now small) remainder. This is the cheap constructor for
    /// all internally generated maps: the source text is escaped exactly once and never
    /// round-trips through JSON parsing.
    pub fn from_swc_map(mut map: swc_sourcemap::SourceMap) -> Result<Self> {
        let contents: Vec<Rope> = map
            .source_contents()
            .map(|content| escape_content(content.map(|c| c.as_str())))
            .collect();
        let has_contents = contents.iter().any(|c| c.to_bytes().as_ref() != b"null");
        for idx in 0..map.get_source_count() {
            map.set_source_contents(idx, None);
        }
        let mut skeleton = Vec::new();
        map.to_writer(&mut skeleton)?;
        let mut result = Self::from_json_slice(&skeleton)?;
        result.sources_content = has_contents.then_some(SourcesContentField::Escaped(contents));
        Ok(result)
    }

    /// Parses an arbitrary serialized source map, e.g. one shipped alongside external code.
    pub fn from_json(map: &Rope) -> Result<Self> {
        Self::from_json_slice(&map.to_bytes())
    }

    /// Parses a serialized source map from a byte slice.
    pub fn from_json_slice(map: &[u8]) -> Result<Self> {
        let fields: RawFields = serde_json::from_slice(map)?;
        Ok(StructuredSourceMap {
            version: into_rope(fields.version),
            file: into_rope(fields.file),
            sources: into_rope(fields.sources).map(SourcesField::Raw),
            source_root: into_rope(fields.source_root),
            sources_content: into_rope(fields.sources_content).map(SourcesContentField::Raw),
            sections: into_rope(fields.sections),
            names: into_rope(fields.names),
            scopes: into_rope(fields.scopes),
            range_mappings: into_rope(fields.range_mappings),
            mappings: into_rope(fields.mappings),
            ignore_list: into_rope(fields.ignore_list),
            x_facebook_offsets: into_rope(fields.x_facebook_offsets),
            x_metro_module_paths: into_rope(fields.x_metro_module_paths),
            x_facebook_sources: into_rope(fields.x_facebook_sources),
            debug_id_old: into_rope(fields.debug_id_old),
            debug_id: into_rope(fields.debug_id),
        })
    }

    /// Builds directly from a value's [`serde::Serialize`] implementation (e.g.
    /// `swc_sourcemap::lazy::RawSourceMap`), capturing each top-level field's serialized JSON
    /// value without materializing — and then re-parsing — the whole document. The result is
    /// byte-equivalent to `Self::from_json_slice(&serde_json::to_vec(value)?)`.
    ///
    /// Errors if the value does not serialize as a struct or contains a field this type does
    /// not know about; callers should fall back to serializing and [`Self::from_json`] then.
    pub fn from_serialize<T: serde::Serialize>(value: &T) -> Result<Self> {
        let fields = value
            .serialize(FieldSplit)
            .map_err(|error| anyhow::anyhow!("failed to split source map fields: {error}"))?;
        let mut result = StructuredSourceMap::default();
        for (key, bytes) in fields {
            let rope = Rope::from(bytes);
            match key {
                "version" => result.version = Some(rope),
                "file" => result.file = Some(rope),
                "sources" => result.sources = Some(SourcesField::Raw(rope)),
                "sourceRoot" => result.source_root = Some(rope),
                "sourcesContent" => result.sources_content = Some(SourcesContentField::Raw(rope)),
                "sections" => result.sections = Some(rope),
                "names" => result.names = Some(rope),
                "scopes" => result.scopes = Some(rope),
                "rangeMappings" => result.range_mappings = Some(rope),
                "mappings" => result.mappings = Some(rope),
                "ignoreList" => result.ignore_list = Some(rope),
                "x_facebook_offsets" => result.x_facebook_offsets = Some(rope),
                "x_metro_module_paths" => result.x_metro_module_paths = Some(rope),
                "x_facebook_sources" => result.x_facebook_sources = Some(rope),
                "debug_id" => result.debug_id_old = Some(rope),
                "debugId" => result.debug_id = Some(rope),
                other => anyhow::bail!("unknown source map field `{other}`"),
            }
        }
        Ok(result)
    }

    /// Returns whether any `sources` entry satisfies `predicate`. Returns `false` if there are no
    /// `sources` or they cannot be decoded (the same cases in which [`Self::rewrite_sources`]
    /// leaves the map unchanged).
    pub fn any_source(&self, mut predicate: impl FnMut(&str) -> bool) -> bool {
        self.parsed_sources()
            .is_some_and(|sources| sources.iter().flatten().any(|source| predicate(source)))
    }

    /// Decodes the `sources` field, or returns `None` if it is missing or cannot be decoded (e.g.
    /// non-string entries in an external map).
    fn parsed_sources(&self) -> Option<Cow<'_, [Option<String>]>> {
        match self.sources.as_ref()? {
            SourcesField::Rewritten(sources) => Some(Cow::Borrowed(sources)),
            SourcesField::Raw(raw) => {
                serde_json::from_slice::<Vec<Option<String>>>(&raw.to_bytes())
                    .ok()
                    .map(Cow::Owned)
            }
        }
    }

    /// Rewrites each `sources` entry, keeping every other field (including the shared
    /// `sourcesContent` ropes) intact. `rewrite` returns `None` to leave an entry unchanged.
    ///
    /// `sources` is only re-encoded if a rewrite actually changes an entry; if it cannot be decoded
    /// (e.g. non-string entries in an external map) the map is returned unchanged.
    pub fn rewrite_sources(
        &self,
        mut rewrite: impl FnMut(&str) -> Result<Option<String>>,
    ) -> Result<Self> {
        let mut result = self.clone();
        let Some(sources) = self.parsed_sources() else {
            return Ok(result);
        };
        let mut sources = sources.into_owned();
        let mut changed = false;
        for source in sources.iter_mut().flatten() {
            if let Some(new_source) = rewrite(source)? {
                *source = new_source;
                changed = true;
            }
        }
        if changed {
            result.sources = Some(SourcesField::Rewritten(sources));
        }
        Ok(result)
    }

    /// Replaces `sourcesContent` entries with the byte-identical entries that `donors` hold for
    /// the same source, so that a map composed from other maps (e.g. the map of minified code,
    /// composed with the map of the code before minification) shares their source text instead
    /// of holding its own copy.
    ///
    /// Only entries whose escaped JSON value is byte-identical to a donor's are replaced, so the
    /// serialized map keeps the same JSON values (only insignificant whitespace between the
    /// entries of a raw `sourcesContent` array can change). Donors whose `sourcesContent` is not
    /// held as individual entries are ignored.
    pub fn share_sources_content_from<'a>(
        &mut self,
        donors: impl IntoIterator<Item = &'a StructuredSourceMap>,
    ) {
        if let Some(shared) = self.shared_sources_content(donors) {
            self.sources_content = Some(SourcesContentField::Escaped(shared));
        }
    }

    /// The `sourcesContent` entries for [`Self::share_sources_content_from`], or `None` if no
    /// entry can be shared.
    fn shared_sources_content<'a>(
        &self,
        donors: impl IntoIterator<Item = &'a StructuredSourceMap>,
    ) -> Option<Vec<Rope>> {
        let sources_content = self.sources_content.as_ref()?;
        let sources = self.parsed_sources()?;

        // This map's entries, as escaped JSON values.
        let raw_bytes;
        let entries = match sources_content {
            SourcesContentField::Escaped(contents) => Either::Left(contents.as_slice()),
            SourcesContentField::Raw(raw) => {
                raw_bytes = raw.to_bytes();
                Either::Right(serde_json::from_slice::<Vec<&RawValue>>(&raw_bytes).ok()?)
            }
        };
        let entry_count = entries.as_ref().either(|entries| entries.len(), Vec::len);
        let entry = |index: usize| match &entries {
            Either::Left(contents) => contents[index].to_bytes(),
            Either::Right(entries) => Cow::Borrowed(entries[index].get().as_bytes()),
        };

        // The entry of each source. A source listed twice only gets its first entry shared.
        let mut index_of_source: FxHashMap<&str, usize> = FxHashMap::default();
        for (index, source) in sources.iter().enumerate().take(entry_count) {
            if let Some(source) = source {
                index_of_source.entry(source.as_str()).or_insert(index);
            }
        }

        let mut shared: Vec<Option<Rope>> = vec![None; entry_count];
        let mut shared_any = false;
        for donor in donors {
            let Some(SourcesContentField::Escaped(contents)) = &donor.sources_content else {
                continue;
            };
            let Some(donor_sources) = donor.parsed_sources() else {
                continue;
            };
            for (source, content) in donor_sources.iter().zip(contents) {
                let Some(&index) = source
                    .as_deref()
                    .and_then(|source| index_of_source.get(source))
                else {
                    continue;
                };
                if shared[index].is_none()
                    && content.len() == entry(index).len()
                    && content.to_bytes() == entry(index)
                {
                    // This is what saves the memory: the donor's rope is a reference-counted
                    // handle to bytes that the donor keeps alive anyway, so holding it instead of
                    // this map's own copy lets that copy be freed with the replaced
                    // `sourcesContent`.
                    shared[index] = Some(content.clone());
                    shared_any = true;
                }
            }
        }
        if !shared_any {
            return None;
        }

        Some(
            shared
                .into_iter()
                .enumerate()
                .map(|(index, shared)| {
                    shared.unwrap_or_else(|| match &entries {
                        Either::Left(contents) => contents[index].clone(),
                        Either::Right(_) => Rope::from(entry(index).into_owned()),
                    })
                })
                .collect(),
        )
    }

    /// Omits source text from analyzer maps without copying their mappings.
    pub fn without_sources_content(mut self) -> Self {
        self.sources_content = None;
        self
    }

    /// Serializes the map. Field order matches `swc_sourcemap`'s serializer; `sourcesContent`
    /// and `mappings` ropes are shared, not copied, into the result.
    pub fn to_rope(&self) -> Rope {
        let mut builder = RopeBuilder::default();
        let mut first = true;
        builder += "{";
        self.write_head(&mut builder, &mut first);
        self.write_tail(&mut builder, &mut first);
        builder += "}";
        builder.build()
    }

    /// Whether the map has any of the head fields, see [`StructuredSourceMap::split`].
    fn has_head(&self) -> bool {
        self.version.is_some() || self.file.is_some() || self.sources.is_some()
    }

    /// Splits the map into its head (`version`, `file` and `sources`, the fields that come
    /// first in the serialized form) and the serialized bytes of everything after them (the
    /// tail, through the closing `}`).
    ///
    /// `head.head_to_rope()` followed by the tail is exactly `self.to_rope()`. Rewriting the
    /// head's `sources` (see [`StructuredSourceMap::rewrite_sources`]) doesn't change which head
    /// fields are present, so the tail also completes a rewritten head: maps that only differ in
    /// `sources` (e.g. one module's map rewritten for several chunking contexts) can share it.
    pub fn split(self) -> (StructuredSourceMap, Rope) {
        let mut builder = RopeBuilder::default();
        let mut first = !self.has_head();
        self.write_tail(&mut builder, &mut first);
        builder += "}";
        let head = StructuredSourceMap {
            version: self.version,
            file: self.file,
            sources: self.sources,
            ..Default::default()
        };
        (head, builder.build())
    }

    /// Serializes the head of a map split by [`StructuredSourceMap::split`]: the opening `{` and
    /// the head fields, to be followed by the tail.
    pub fn head_to_rope(&self) -> Rope {
        debug_assert!(
            !self.has_tail(),
            "head_to_rope is only meant for a split head"
        );
        let mut builder = RopeBuilder::default();
        let mut first = true;
        builder += "{";
        self.write_head(&mut builder, &mut first);
        builder.build()
    }

    /// Whether the map has any of the fields that [`StructuredSourceMap::split`] moves to the
    /// tail.
    fn has_tail(&self) -> bool {
        let mut builder = RopeBuilder::default();
        let mut first = true;
        self.write_tail(&mut builder, &mut first);
        !first
    }

    /// Writes the head fields (`version`, `file`, `sources`), see [`StructuredSourceMap::split`].
    fn write_head(&self, builder: &mut RopeBuilder, first: &mut bool) {
        write_field(builder, first, "version", self.version.as_ref());
        write_field(builder, first, "file", self.file.as_ref());
        match &self.sources {
            None => {}
            Some(SourcesField::Raw(raw)) => {
                write_field(builder, first, "sources", Some(raw));
            }
            Some(SourcesField::Rewritten(sources)) => {
                if !*first {
                    *builder += ",";
                }
                *first = false;
                *builder += "\"sources\":";
                *builder += &Rope::from(
                    serde_json::to_vec(sources).expect("string serialization is infallible"),
                );
            }
        }
    }

    /// Writes every field after the head fields, without the closing `}`.
    fn write_tail(&self, builder: &mut RopeBuilder, first: &mut bool) {
        write_field(builder, first, "sourceRoot", self.source_root.as_ref());
        match &self.sources_content {
            None => {}
            Some(SourcesContentField::Raw(raw)) => {
                write_field(builder, first, "sourcesContent", Some(raw));
            }
            Some(SourcesContentField::Escaped(contents)) => {
                if !*first {
                    *builder += ",";
                }
                *first = false;
                *builder += "\"sourcesContent\":[";
                for (i, content) in contents.iter().enumerate() {
                    if i > 0 {
                        *builder += ",";
                    }
                    *builder += content;
                }
                *builder += "]";
            }
        }
        write_field(builder, first, "sections", self.sections.as_ref());
        write_field(builder, first, "names", self.names.as_ref());
        write_field(builder, first, "scopes", self.scopes.as_ref());
        write_field(
            builder,
            first,
            "rangeMappings",
            self.range_mappings.as_ref(),
        );
        write_field(builder, first, "mappings", self.mappings.as_ref());
        write_field(builder, first, "ignoreList", self.ignore_list.as_ref());
        write_field(
            builder,
            first,
            "x_facebook_offsets",
            self.x_facebook_offsets.as_ref(),
        );
        write_field(
            builder,
            first,
            "x_metro_module_paths",
            self.x_metro_module_paths.as_ref(),
        );
        write_field(
            builder,
            first,
            "x_facebook_sources",
            self.x_facebook_sources.as_ref(),
        );
        write_field(builder, first, "debug_id", self.debug_id_old.as_ref());
        write_field(builder, first, "debugId", self.debug_id.as_ref());
    }
}

/// Writes `"key":value` (preceded by a comma unless it's the first field), if there is a value.
///
/// `key` is a literal identifier and `raw_json` holds a complete, valid JSON value (parsed as
/// `RawValue` or produced by `serde_json` serialization), so neither needs escaping here.
fn write_field(
    builder: &mut RopeBuilder,
    first: &mut bool,
    key: &'static str,
    raw_json: Option<&Rope>,
) {
    if let Some(value) = raw_json {
        if !*first {
            *builder += ",";
        }
        *first = false;
        *builder += "\"";
        *builder += key;
        *builder += "\":";
        *builder += value;
    }
}

impl DeterministicHash for StructuredSourceMap {
    fn deterministic_hash<H: DeterministicHasher>(&self, state: &mut H) {
        // Hashing the serialized form covers every field.
        self.to_rope().deterministic_hash(state);
    }
}

/// A [`StructuredSourceMap`] split by [`StructuredSourceMap::split`]: its head, and a [`Rope`]
/// cell holding the serialized tail, owned by the task that created it.
///
/// A module's map is stored like this so that the maps derived from it, which only rewrite
/// `sources` (one per chunking context the module's factory is generated for), can reference
/// the tail instead of each persisting a copy of it (see [`SectionMap::Split`]). The tail is most
/// of a map's bytes: `sourcesContent`, `names` and `mappings`.
#[derive(Clone, Debug, PartialEq, Eq, Encode, Decode, NonLocalValue)]
pub struct SplitSourceMap {
    head: StructuredSourceMap,
    tail: ResolvedVc<Rope>,
}

impl SplitSourceMap {
    /// Splits `map`, storing its tail in a new cell of the current task.
    pub fn new(map: StructuredSourceMap) -> Self {
        let (head, tail) = map.split();
        SplitSourceMap {
            head,
            tail: tail.resolved_cell(),
        }
    }

    /// The head fields (`version`, `file` and `sources`).
    pub fn head(&self) -> &StructuredSourceMap {
        &self.head
    }

    /// The cell holding the serialized tail.
    pub fn tail(&self) -> ResolvedVc<Rope> {
        self.tail
    }

    /// A section map with `head` (this map's head, possibly with rewritten `sources`) followed
    /// by this map's tail. Reads the tail.
    pub async fn to_section_map(&self, head: StructuredSourceMap) -> Result<SectionMap> {
        debug_assert_eq!(head.has_head(), self.head.has_head());
        Ok(SectionMap::Split {
            head: Box::new(head),
            tail: self.tail,
            tail_bytes: self.tail.owned().await?,
        })
    }
}

impl DeterministicHash for SplitSourceMap {
    fn deterministic_hash<H: DeterministicHasher>(&self, state: &mut H) {
        self.head.deterministic_hash(state);
        // The tail is identified by its cell, as `PartialEq` compares it: whoever reads the tail
        // depends on that cell, so changes to its bytes reach them through the cell.
        Encode::encode(&self.tail, &mut new_hash_encoder(state))
            .expect("encoding a cell reference to a hasher should not fail");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Asserts that `map`'s split head and tail reassemble into `map.to_rope()`, and that the
    /// tail also completes the head with rewritten `sources`.
    fn assert_split_reassembles(map: StructuredSourceMap) -> Result<()> {
        let expected = map.to_rope().to_bytes().to_vec();
        let rewritten = map.rewrite_sources(|source| Ok(Some(format!("rewritten/{source}"))))?;
        let rewritten_expected = rewritten.to_rope().to_bytes().to_vec();

        let (head, tail) = map.split();
        let mut joined = head.head_to_rope().to_bytes().to_vec();
        joined.extend_from_slice(&tail.to_bytes());
        assert_eq!(joined, expected);

        let rewritten_head =
            head.rewrite_sources(|source| Ok(Some(format!("rewritten/{source}"))))?;
        let mut joined = rewritten_head.head_to_rope().to_bytes().to_vec();
        joined.extend_from_slice(&tail.to_bytes());
        assert_eq!(joined, rewritten_expected);
        Ok(())
    }

    #[test]
    fn split_reassembles_swc_maps() -> Result<()> {
        let mut builder = swc_sourcemap::SourceMapBuilder::new(Some("out.js".into()));
        let src_a = builder.add_source("turbopack:///[project]/a.js".into());
        let src_b = builder.add_source("turbopack:///[project]/dir/b\u{2028}c\"d\\e.js".into());
        builder.set_source_contents(
            src_a,
            Some("let a = 1;\r\nconsole.log(\"hi\\n\", '\u{1F980}', `\u{2028}\u{0000}`);".into()),
        );
        builder.set_source_contents(src_b, None);
        let name = builder.add_name("console".into());
        builder.add_raw(0, 0, 0, 0, Some(src_a), Some(name), false);
        builder.add_raw(0, 10, 1, 0, Some(src_b), None, false);
        assert_split_reassembles(StructuredSourceMap::from_swc_map(builder.into_sourcemap())?)?;

        // Without any source contents.
        let mut builder = swc_sourcemap::SourceMapBuilder::new(None);
        let src = builder.add_source("turbopack:///[project]/a.js".into());
        builder.add_raw(0, 0, 0, 0, Some(src), None, false);
        assert_split_reassembles(StructuredSourceMap::from_swc_map(builder.into_sourcemap())?)
    }

    #[test]
    fn split_reassembles_external_maps() -> Result<()> {
        for input in [
            // Verbatim `sources` and `sourcesContent`, including a lone surrogate escape.
            r#"{"version":3,"sources":["a.js"],"sourcesContent":["x\ud800y"],"names":[],"mappings":"AAAA","ignoreList":[0]}"#,
            // Undecodable `sources` (kept verbatim by a rewrite).
            r#"{"version":3,"sources":["\ud800"],"names":[],"mappings":"AAAA"}"#,
            // No `sources`.
            r#"{"version":3,"file":"out.js","names":[],"mappings":""}"#,
            // No head field at all: the tail starts the object.
            r#"{"mappings":"AAAA","names":[]}"#,
            // Only head fields: the tail is just the closing brace.
            r#"{"version":3,"sources":["a.js"]}"#,
            // An index map.
            r#"{"version":3,"sections":[{"offset":{"line":0,"column":0},"map":{"version":3,"sources":["a.js"],"names":[],"mappings":"AAAA"}}]}"#,
        ] {
            assert_split_reassembles(StructuredSourceMap::from_json(&Rope::from(input))?)?;
        }
        Ok(())
    }

    /// `to_rope(from_swc_map(m))` must be byte-identical to `m.to_writer()` — this pins the
    /// emitter to `swc_sourcemap`'s format so emitted maps (and snapshot fixtures) don't change.
    #[test]
    fn golden_matches_swc_serializer() -> Result<()> {
        let mut builder = swc_sourcemap::SourceMapBuilder::new(None);
        let src_a = builder.add_source("turbopack:///[project]/a.js".into());
        let src_b = builder.add_source("turbopack:///[project]/dir/b\u{2028}c\"d\\e.js".into());
        builder.set_source_contents(
            src_a,
            Some("let a = 1;\nconsole.log(\"hi\\n\", '\u{1F980}', `\u{2028}\u{0000}`);".into()),
        );
        builder.set_source_contents(src_b, None);
        let name = builder.add_name("console".into());
        builder.add_raw(0, 0, 0, 0, Some(src_a), Some(name), false);
        builder.add_raw(0, 10, 1, 0, Some(src_b), None, false);
        let map = builder.into_sourcemap();

        let mut expected = Vec::new();
        map.clone().to_writer(&mut expected)?;

        let structured = StructuredSourceMap::from_swc_map(map)?;
        assert_eq!(structured.to_rope().to_bytes().as_ref(), &expected[..]);
        Ok(())
    }

    #[test]
    fn content_free_sections_preserve_sources_when_flattened() -> Result<()> {
        let input = r#"{"version":3,"sources":["a.js","b.js"],"sourcesContent":["let a = 1","let b = 2"],"names":[],"mappings":"AAAA,KCAA"}"#;
        let original = StructuredSourceMap::from_json_slice(input.as_bytes())?;
        let map = original.clone().without_sources_content();
        let map: serde_json::Value = serde_json::from_slice(&map.to_rope().to_bytes())?;
        assert!(map.get("sourcesContent").is_none());
        assert_eq!(original.to_rope().to_str()?.as_ref(), input);
        let index = serde_json::to_vec(&serde_json::json!({
            "version": 3,
            "sources": [],
            "names": [],
            "sections": [{"offset": {"line": 0, "column": 0}, "map": map}],
        }))?;
        let flattened = swc_sourcemap::lazy::decode(&index)?
            .into_source_map()?
            .into_raw_sourcemap();
        let flattened = serde_json::to_value(flattened)?;
        assert_eq!(flattened["sources"], map["sources"]);
        assert_eq!(flattened["mappings"], map["mappings"]);
        Ok(())
    }

    /// Same, for a map without any source contents.
    #[test]
    fn golden_matches_swc_serializer_no_contents() -> Result<()> {
        let mut builder = swc_sourcemap::SourceMapBuilder::new(None);
        let src = builder.add_source("turbopack:///[project]/a.js".into());
        builder.add_raw(0, 0, 0, 0, Some(src), None, false);
        let map = builder.into_sourcemap();

        let mut expected = Vec::new();
        map.clone().to_writer(&mut expected)?;

        let structured = StructuredSourceMap::from_swc_map(map)?;
        assert_eq!(structured.to_rope().to_bytes().as_ref(), &expected[..]);
        Ok(())
    }

    /// `from_json` → `to_rope` round-trips maps produced by serde-style serializers.
    #[test]
    fn roundtrips_serialized_map() -> Result<()> {
        let input = r#"{"version":3,"sources":["a.js",null],"sourcesContent":["let a = \"x\";\n",null],"names":["a"],"mappings":"AAAA"}"#;
        let structured = StructuredSourceMap::from_json(&Rope::from(input))?;
        assert_eq!(structured.to_rope().to_bytes().as_ref(), input.as_bytes());
        Ok(())
    }

    /// External maps may contain JSON that does not decode into Rust strings — lone surrogate
    /// escapes (produced by transpilers slicing source text mid-code-point) or non-string
    /// entries. These passed through the pre-structured pipeline verbatim and must not become
    /// parse errors or be rewritten.
    #[test]
    fn tolerates_undecodable_sources_and_contents() -> Result<()> {
        let input = r#"{"version":3,"sources":["a.js",7],"sourcesContent":["x\ud800y",42,null],"mappings":"AAAA"}"#;
        let structured = StructuredSourceMap::from_json(&Rope::from(input))?;
        assert_eq!(structured.to_rope().to_bytes().as_ref(), input.as_bytes());
        Ok(())
    }

    /// Non-canonical (but valid) escaping in external maps must round-trip byte-for-byte.
    #[test]
    fn preserves_noncanonical_escaping() -> Result<()> {
        let input =
            r#"{"version":3,"sources":["a\/b.js"],"sourcesContent":["c\/dé"],"mappings":"AAAA"}"#;
        let structured = StructuredSourceMap::from_json(&Rope::from(input))?;
        assert_eq!(structured.to_rope().to_bytes().as_ref(), input.as_bytes());
        Ok(())
    }

    /// A rewrite over a map whose `sources` cannot be decoded leaves the map untouched instead
    /// of failing, matching the previous rewriters which silently skipped unparsable maps.
    #[test]
    fn rewrite_leaves_undecodable_sources_untouched() -> Result<()> {
        let input =
            r#"{"version":3,"sources":[{"weird":1}],"sourcesContent":["text"],"mappings":"AAAA"}"#;
        let structured = StructuredSourceMap::from_json(&Rope::from(input))?;
        let rewritten = structured.rewrite_sources(|_| Ok(Some("nope".to_string())))?;
        assert_eq!(rewritten.to_rope().to_bytes().as_ref(), input.as_bytes());
        Ok(())
    }

    /// A rewrite that changes nothing must keep the map byte-identical (the verbatim `sources`
    /// bytes are retained rather than re-serialized).
    #[test]
    fn noop_rewrite_is_byte_identical() -> Result<()> {
        let input =
            r#"{"version":3,"sources":["a\/b.js"],"sourcesContent":["text"],"mappings":"AAAA"}"#;
        let structured = StructuredSourceMap::from_json(&Rope::from(input))?;
        let rewritten = structured.rewrite_sources(|_| Ok(None))?;
        assert_eq!(rewritten.to_rope().to_bytes().as_ref(), input.as_bytes());
        Ok(())
    }

    /// `from_serialize` must produce exactly what serializing the value and parsing it back
    /// would — including undecodable raw values that swc's lazy decoder passes through.
    #[test]
    fn from_serialize_matches_serialized_roundtrip() -> Result<()> {
        let cases: &[&str] = &[
            r#"{"version":3,"sources":["a.js",7],"sourcesContent":["x\ud800y",42,null],"names":["n"],"mappings":"AAAA"}"#,
            r#"{"version":3,"sources":[],"mappings":""}"#,
            r#"{"version":3,"file":"out.js","sources":["a\/b.js"],"sourceRoot":"","sourcesContent":["c\/d"],"names":[],"mappings":"AAAA;;AACA","ignoreList":[0]}"#,
        ];
        for case in cases {
            let lazy = swc_sourcemap::lazy::decode(case.as_bytes())?.into_source_map()?;
            let raw = lazy.into_raw_sourcemap();
            let expected = serde_json::to_vec(&raw)?;
            let split = StructuredSourceMap::from_serialize(&raw)?;
            assert_eq!(
                split.to_rope().to_bytes().as_ref(),
                &expected[..],
                "case: {case}"
            );
            let reparsed = StructuredSourceMap::from_json_slice(&expected)?;
            assert_eq!(split, reparsed, "field-level equality, case: {case}");
        }
        Ok(())
    }

    #[test]
    fn any_source() -> Result<()> {
        let map = |json: &'static str| StructuredSourceMap::from_json(&Rope::from(json));
        let is_a = |source: &str| source == "a.js";
        assert!(map(r#"{"version":3,"sources":[null,"a.js"],"mappings":""}"#)?.any_source(is_a));
        assert!(!map(r#"{"version":3,"sources":["b.js"],"mappings":""}"#)?.any_source(is_a));
        assert!(!map(r#"{"version":3,"mappings":""}"#)?.any_source(is_a));
        // Undecodable `sources` are treated like missing ones.
        assert!(!map(r#"{"version":3,"sources":[1,"a.js"],"mappings":""}"#)?.any_source(is_a));
        Ok(())
    }

    #[test]
    fn rewrite_sources_keeps_contents_shared() -> Result<()> {
        let input = r#"{"version":3,"sources":["turbopack:///[project]/a.js"],"sourcesContent":["text"],"mappings":"AAAA"}"#;
        let structured = StructuredSourceMap::from_json(&Rope::from(input))?;
        let rewritten = structured.rewrite_sources(|source| {
            Ok(source
                .strip_prefix("turbopack:///[project]/")
                .map(|rest| format!("file:///root/{rest}")))
        })?;
        let json: serde_json::Value = serde_json::from_slice(&rewritten.to_rope().to_bytes())?;
        assert_eq!(json["sources"][0], "file:///root/a.js");
        assert_eq!(json["sourcesContent"][0], "text");
        Ok(())
    }
    /// A map with two sources whose content (escaped, `a.js` with characters that need
    /// escaping) is held as individual entries, like the maps of generated module code.
    fn donor(b_content: &'static str) -> Result<StructuredSourceMap> {
        let mut builder = swc_sourcemap::SourceMapBuilder::new(None);
        let src_a = builder.add_source("turbopack:///[project]/a.js".into());
        let src_b = builder.add_source("turbopack:///[project]/b.js".into());
        let src_c = builder.add_source("turbopack:///[project]/c.js".into());
        builder.set_source_contents(src_a, Some("let a = \"\u{1F980}\\n\";".into()));
        builder.set_source_contents(src_b, Some(b_content.into()));
        builder.set_source_contents(src_c, None);
        builder.add_raw(0, 0, 0, 0, Some(src_a), None, false);
        builder.add_raw(1, 0, 0, 0, Some(src_b), None, false);
        builder.add_raw(2, 0, 0, 0, Some(src_c), None, false);
        StructuredSourceMap::from_swc_map(builder.into_sourcemap())
    }

    /// Composes `original` with a map that moves every line up by one, the way the map of
    /// minified code is composed with the map of the code before minification: the result holds
    /// a fresh copy of `original`'s `sourcesContent`.
    fn composed(original: &StructuredSourceMap) -> Result<StructuredSourceMap> {
        let bytes = original.to_rope().to_bytes().into_owned();
        let mut map = swc_sourcemap::lazy::decode(&bytes)?.into_source_map()?;
        let mut adjustment = swc_sourcemap::SourceMapBuilder::new(None);
        for line in 0..3 {
            adjustment.add_raw(line, 0, line + 1, 0, None, None, false);
        }
        map.adjust_mappings(adjustment.into_sourcemap());
        StructuredSourceMap::from_serialize(&map.into_raw_sourcemap())
    }

    fn contents(map: &StructuredSourceMap) -> &[Rope] {
        match &map.sources_content {
            Some(SourcesContentField::Escaped(contents)) => contents,
            other => panic!("expected individual entries, got {other:?}"),
        }
    }

    /// Whether two single-chunk ropes share their bytes.
    fn same_bytes(a: &Rope, b: &Rope) -> bool {
        a.to_bytes().as_ptr() == b.to_bytes().as_ptr()
    }

    #[test]
    fn share_sources_content_from_donor() -> Result<()> {
        let original = donor("let b = 2;")?;
        let mut map = composed(&original)?;
        let expected = map.to_rope();

        map.share_sources_content_from([&original]);

        assert_eq!(map.to_rope(), expected);
        let shared = contents(&map);
        let original_contents = contents(&original);
        assert_eq!(shared.len(), 3);
        for (shared, original) in shared.iter().zip(original_contents) {
            assert!(same_bytes(shared, original));
        }
        Ok(())
    }

    #[test]
    fn share_sources_content_keeps_entries_that_differ() -> Result<()> {
        let original = donor("let b = 2;")?;
        let other = donor("let b = 3;")?;
        let mut map = composed(&original)?;
        let expected = map.to_rope();

        map.share_sources_content_from([&other]);

        assert_eq!(map.to_rope(), expected);
        let shared = contents(&map);
        let other_contents = contents(&other);
        // `a.js` and the `null` content of `c.js` are the same in `other`, `b.js` is not.
        assert!(same_bytes(&shared[0], &other_contents[0]));
        assert!(!same_bytes(&shared[1], &other_contents[1]));
        assert_eq!(shared[1].to_bytes().as_ref(), br#""let b = 2;""#);
        Ok(())
    }

    #[test]
    fn share_sources_content_without_match_leaves_map_unchanged() -> Result<()> {
        let original = donor("let b = 2;")?;
        let mut map = composed(&original)?;
        let before = map.clone();

        map.share_sources_content_from([]);
        assert_eq!(map, before);

        // A donor whose contents are a raw JSON value is not split into entries.
        let raw_donor = StructuredSourceMap::from_json(&original.to_rope())?;
        map.share_sources_content_from([&raw_donor]);
        assert_eq!(map, before);
        Ok(())
    }
}
