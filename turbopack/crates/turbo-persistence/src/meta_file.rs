use std::{
    fmt::Display,
    mem::take,
    ops::Deref,
    path::{Path, PathBuf},
    sync::{Arc, OnceLock},
};

use anyhow::{Context, Result, bail, ensure};
use bitfield::bitfield;
use byteorder::{BE, ReadBytesExt};
#[cfg(feature = "mmap")]
use fs_err::File;
#[cfg(feature = "mmap")]
use memmap2::{Mmap, MmapOptions};
use zerocopy::{FromBytes, Immutable, IntoBytes, KnownLayout, Ref, big_endian as be};

#[cfg(feature = "mmap")]
use crate::mmap_helper::advise_mmap_for_persistence;
use crate::{
    AccessMode, Compression, FamilyConfig, KeyHash, QueryKey,
    db::BatchGetResolved,
    lookup_entry::LookupValue,
    shard::ShardBits,
    static_sorted_file::{BlockCache, SstLookupResult, StaticSortedFile, StaticSortedFileMetaData},
    unreadable::MarkUnreadable,
};

bitfield! {
    #[derive(Clone, Copy, Default)]
    pub struct MetaEntryFlags(u32);
    impl Debug;
    impl From<u32>;
    /// The SST file was compacted and none of the entries have been accessed recently.
    /// Only relevant for bottom files
    pub cold, set_cold: 0;
    /// The SST file was freshly written and has not been compacted yet.
    pub fresh, set_fresh: 1;
    /// The SST file is part of the bottom run of its shard.
    pub bottom, set_bottom: 2;
}

impl MetaEntryFlags {
    pub const FRESH: MetaEntryFlags = MetaEntryFlags(0b010);
    pub const COMPACTED: MetaEntryFlags = MetaEntryFlags(0b000);
    pub const COLD_BOTTOM: MetaEntryFlags = MetaEntryFlags(0b101);
    pub const HOT_BOTTOM: MetaEntryFlags = MetaEntryFlags(0b100);
}

impl Display for MetaEntryFlags {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        if self.fresh() {
            f.pad_integral(true, "", "fresh")
        } else if self.bottom() && self.cold() {
            f.pad_integral(true, "", "cold bottom")
        } else if self.bottom() {
            f.pad_integral(true, "", "hot bottom")
        } else {
            f.pad_integral(true, "", "compacted")
        }
    }
}

/// Magic number identifying a `.meta` file.
pub(crate) const META_FILE_MAGIC: u32 = 0xFE4ADA4A;

/// On-disk layout of a single entry header in the `.meta` file.
///
/// Fields are big-endian to match the existing wire format written by
/// [`MetaFileBuilder`](crate::meta_file_builder::MetaFileBuilder).
#[repr(C, packed)]
#[derive(FromBytes, IntoBytes, Immutable, KnownLayout, Clone, Copy)]
pub(crate) struct EntryHeader {
    sequence_number: be::U32,
    block_count: be::U16,
    min_hash: be::U64,
    max_hash: be::U64,
    size: be::U64,
    flags: be::U32,
    entry_count: be::U32,
    tombstone_count: be::U32,
    amqf_end_offset: be::U32,
}

impl EntryHeader {
    pub(crate) fn new(
        sequence_number: u32,
        block_count: u16,
        min_hash: u64,
        max_hash: u64,
        size: u64,
        flags: MetaEntryFlags,
        entry_count: u32,
        tombstone_count: u32,
        amqf_end_offset: u32,
    ) -> Self {
        Self {
            sequence_number: be::U32::new(sequence_number),
            block_count: be::U16::new(block_count),
            min_hash: be::U64::new(min_hash),
            max_hash: be::U64::new(max_hash),
            size: be::U64::new(size),
            flags: be::U32::new(flags.0),
            entry_count: be::U32::new(entry_count),
            tombstone_count: be::U32::new(tombstone_count),
            amqf_end_offset: be::U32::new(amqf_end_offset),
        }
    }
}

/// # Safety
///
/// `MetaEntry` stores a `FilterRef<'static>` with a transmuted lifetime that actually borrows
/// from the parent [`MetaFile`]'s stable backing bytes. This is safe as long as an entry never
/// outlives that backing: entries are only handed out by reference, and the one place that moves
/// them ([`MetaFile::retain_entries`]) keeps them inside the same `MetaFile`.
///
/// For this reason this type should not implement Clone or Copy — a copy could outlive the
/// `MetaFile` that owns the backing it points into.
pub struct MetaEntry {
    /// The metadata for the static sorted file.
    sst_data: StaticSortedFileMetaData,
    /// The size of the SST file in bytes.
    size: u64,
    /// The status flags for this entry.
    flags: MetaEntryFlags,
    /// The number of entries in the SST file.
    entry_count: u32,
    /// The number of tombstone entries in the SST file.
    tombstone_count: u32,
    /// Byte offset range of the raw AMQF data within the backing, used for carrying forward
    /// serialized bytes during compaction without re-serializing.
    amqf_data_offset: std::ops::Range<u32>,
    /// The AMQF filter for this file, eagerly deserialized as a zero-copy [`qfilter::FilterRef`]
    /// that borrows directly from the parent [`MetaFile`]'s memory-mapped file.
    ///
    /// The `'static` lifetime is transmuted — the actual borrow is from `MetaFile::backing`.
    amqf: qfilter::FilterRef<'static>,
    /// Compression recorded in this entry's meta file.
    compression: Compression,
    /// The static sorted file, opened eagerly in the background (see [`EagerSstOpen`]) or lazily
    /// by the first lookup that needs it, whichever comes first.
    ///
    /// Shared with the background open, which fills the slot even if this entry is dropped in the
    /// meantime.
    sst: Arc<OnceLock<StaticSortedFile>>,
}

// Safety: FilterRef is a read-only view into stable backing bytes which are Send+Sync.
unsafe impl Send for MetaEntry {}
unsafe impl Sync for MetaEntry {}

impl MetaEntry {
    pub fn sequence_number(&self) -> u32 {
        self.sst_data.sequence_number
    }

    pub fn size(&self) -> u64 {
        self.size
    }

    pub fn flags(&self) -> MetaEntryFlags {
        self.flags
    }

    /// The number of entries in the SST file.
    pub fn entry_count(&self) -> u32 {
        self.entry_count
    }

    /// The number of tombstone entries (`KeyDeleted` and `KeyValueDeleted`) in the SST file.
    pub fn tombstone_count(&self) -> u32 {
        self.tombstone_count
    }

    pub fn amqf_size(&self) -> u32 {
        self.amqf_data_offset.end - self.amqf_data_offset.start
    }

    pub fn amqf(&self) -> &qfilter::FilterRef<'static> {
        &self.amqf
    }

    /// Returns the raw serialized AMQF bytes from the stable backing.
    pub fn raw_amqf<'l>(&self, amqf_data: &'l [u8]) -> &'l [u8] {
        &amqf_data[self.amqf_data_offset.start as usize..self.amqf_data_offset.end as usize]
    }

    fn sst(&self, meta: &MetaFile) -> Result<&StaticSortedFile> {
        self.sst.get_or_try_init(|| {
            StaticSortedFile::open(
                &meta.db_path,
                self.sst_data,
                self.compression,
                meta.access_mode,
            )
            .with_context(|| {
                format!(
                    "Unable to open static sorted file referenced from {:08}.meta",
                    meta.sequence_number()
                )
            })
            .mark_unreadable(|| format!("{:08}.sst", self.sst_data.sequence_number))
        })
    }

    pub fn block_count(&self) -> u16 {
        self.sst_data.block_count
    }

    /// Returns the SST metadata needed to open the file independently.
    /// Used during compaction to avoid caching mmaps on the MetaEntry.
    pub fn sst_metadata(&self) -> StaticSortedFileMetaData {
        self.sst_data
    }
}

/// A pending background open of the SST file of a [`MetaEntry`], collected by
/// [`MetaFile::collect_eager_sst_opens`] and run on a blocking thread with [`EagerSstOpen::run`].
///
/// It holds a strong reference to the entry's SST slot, so every open runs to completion: an entry
/// dropped in the meantime (e.g. retired by compaction) keeps only its slot alive, and the opened
/// file is closed again when the open finishes.
pub(crate) struct EagerSstOpen {
    slot: Arc<OnceLock<StaticSortedFile>>,
    sst_data: StaticSortedFileMetaData,
    compression: Compression,
    access_mode: AccessMode,
}

impl EagerSstOpen {
    /// Opens the SST file into its entry's slot, unless a lookup opened it already.
    ///
    /// Opening is best-effort: on failure the slot stays empty, so the next lookup that needs the
    /// file opens it lazily and reports the error itself. A lookup that needs the file while it is
    /// being opened here waits for this open instead of starting a second one.
    pub(crate) fn run(self, db_path: &Path) {
        let _ = self.slot.get_or_try_init(|| {
            StaticSortedFile::open(db_path, self.sst_data, self.compression, self.access_mode)
        });
    }
}

/// The result of a lookup operation.
pub enum MetaLookupResult {
    /// The key was not found because it is out of the range of this SST file. But it was the
    /// correct key family.
    RangeMiss,
    /// The key was not found because it was not in the AMQF filter. But it was in the range.
    QuickFilterMiss,
    /// The key was looked up in the SST file. It was in the AMQF filter.
    SstLookup(SstLookupResult),
}

/// The result of a batch lookup operation.
#[derive(Default)]
pub struct MetaBatchLookupResult {
    /// The key was not found because it is out of the range of this SST file. But it was the
    /// correct key family.
    #[cfg(feature = "stats")]
    pub range_misses: usize,
    /// The key was not found because it was not in the AMQF filter. But it was in the range.
    #[cfg(feature = "stats")]
    pub quick_filter_misses: usize,
    /// The key was unsuccessfully looked up in the SST file. It was in the AMQF filter.
    #[cfg(feature = "stats")]
    pub sst_misses: usize,
    /// The key was found in the SST file.
    #[cfg(feature = "stats")]
    pub hits: usize,
}

/// The key family and hash range of an SST file.
#[derive(Clone, Copy)]
pub struct StaticSortedFileRange {
    pub min_hash: u64,
    pub max_hash: u64,
}

impl StaticSortedFileRange {
    /// Whether `hash` falls within this file's span. A lookup can skip the file entirely if not.
    #[inline(always)]
    pub fn contains(&self, hash: u64) -> bool {
        hash >= self.min_hash && hash <= self.max_hash
    }
}

enum MetaFileBacking {
    #[cfg(feature = "mmap")]
    Mmap(Mmap),
    /// Heap bytes for [`AccessMode::File`].
    ///
    /// This is an `Arc<[u8]>` rather than a `Box<[u8]>` so that moving the backing into
    /// [`MetaFile`] does not reborrow the bytes: a `Box` is a unique pointer, so the move
    /// invalidates the `FilterRef`s that already borrow from it, which Miri reports as undefined
    /// behavior under Stacked Borrows. An `Arc` moves its handle without retagging the allocation.
    Bytes(Arc<[u8]>),
}

impl Deref for MetaFileBacking {
    type Target = [u8];

    fn deref(&self) -> &Self::Target {
        match self {
            #[cfg(feature = "mmap")]
            MetaFileBacking::Mmap(mmap) => mmap,
            MetaFileBacking::Bytes(bytes) => bytes,
        }
    }
}

/// # Safety
///
/// `entries` must be declared before `backing` so every borrowed `FilterRef` is dropped before
/// its stable mmap or heap storage.
pub struct MetaFile {
    /// The database path
    db_path: PathBuf,
    /// The sequence number of this file.
    sequence_number: u32,
    /// The key family of the SST files in this meta file.
    family: u32,
    /// Compression recorded for this family.
    compression: Compression,
    /// Key hashing strategy recorded for this family.
    key_hash: KeyHash,
    /// Stored separately from [`MetaEntry`] so that lookups can operate over a denser data
    /// structure that's hotter in cache.
    hash_ranges: Box<[StaticSortedFileRange]>,
    /// The entries of the file. Dropped before `backing` (field declaration order).
    entries: Box<[MetaEntry]>,
    /// The entries that have been marked as obsolete.
    obsolete_entries: Vec<u32>,
    /// The obsolete SST files.
    obsolete_sst_files: Vec<u32>,
    /// Byte offset within the backing where the AMQF data region starts.
    /// Entry AMQF offsets and used-keys offsets are relative to this position.
    amqf_data_start: u32,
    /// The shards the SST files of this meta file were split with.
    shard_bits: ShardBits,
    /// The offset of the start of the "used keys" AMQF data relative to the AMQF data region.
    start_of_used_keys_amqf_data_offset: u32,
    /// The offset of the end of the "used keys" AMQF data relative to the AMQF data region.
    end_of_used_keys_amqf_data_offset: u32,
    /// The access mode inherited by referenced SST files.
    access_mode: AccessMode,
    /// Stable bytes backing the parsed filters. Must be declared after `entries`.
    backing: MetaFileBacking,
}

impl MetaFile {
    /// Opens a meta file using mmap or stable heap bytes according to `access_mode`.
    pub fn open(
        db_path: &Path,
        sequence_number: u32,
        family_configs: Option<&[FamilyConfig]>,
        access_mode: AccessMode,
    ) -> Result<Self> {
        let filename = format!("{sequence_number:08}.meta");
        let path = db_path.join(&filename);
        Self::open_internal(
            db_path.to_path_buf(),
            sequence_number,
            &path,
            family_configs,
            access_mode,
        )
        .with_context(|| format!("Unable to open meta file {filename}"))
    }

    fn open_internal(
        db_path: PathBuf,
        sequence_number: u32,
        path: &Path,
        family_configs: Option<&[FamilyConfig]>,
        access_mode: AccessMode,
    ) -> Result<Self> {
        let backing = match access_mode {
            #[cfg(feature = "mmap")]
            AccessMode::Mmap => {
                let file = File::open(path)?;
                let mmap = unsafe { MmapOptions::new().map(file.file()) }
                    .context("Failed to mmap meta file")?;
                #[cfg(unix)]
                {
                    static RANDOM_ADVICE_ENABLED: std::sync::LazyLock<bool> =
                        std::sync::LazyLock::new(|| {
                            std::env::var_os("TURBO_PERSISTENCE_META_MMAP_RANDOM")
                                .is_none_or(|value| value != "0")
                        });
                    if *RANDOM_ADVICE_ENABLED {
                        mmap.advise(memmap2::Advice::Random)
                            .context("Failed to advise mmap")?;
                    }
                }
                advise_mmap_for_persistence(&mmap)?;
                MetaFileBacking::Mmap(mmap)
            }
            AccessMode::File => MetaFileBacking::Bytes(fs_err::read(path)?.into()),
        };
        // Parse the header from stable backing bytes via ReadBytesExt on &[u8].
        let mut reader: &[u8] = &backing;
        let magic = reader.read_u32::<BE>()?;
        if magic != META_FILE_MAGIC {
            bail!("Invalid magic number");
        }
        let family = reader.read_u32::<BE>()?;
        let compression = match reader.read_u8()? {
            value if value == Compression::Lz4 as u8 => Compression::Lz4,
            value if value == Compression::Zstd3 as u8 => Compression::Zstd3,
            value => bail!("Invalid compression algorithm {value}"),
        };
        let key_hash = reader.read_u8()?;
        let key_hash = KeyHash::from_u8(key_hash)
            .with_context(|| format!("Invalid key hash strategy {key_hash}"))?;
        let shard_bits = reader.read_u8()?;
        let shard_bits = ShardBits::try_new(shard_bits)
            .with_context(|| format!("Invalid shard bits {shard_bits}"))?;
        if let Some(configs) = family_configs {
            let configured = configs
                .get(family as usize)
                .with_context(|| format!("No configuration for family {family}"))?;
            ensure!(
                compression == configured.compression,
                "Compression configuration mismatch for family {family}: meta file uses \
                 {compression:?}, runtime config uses {:?}",
                configured.compression
            );
            ensure!(
                key_hash == configured.key_hash,
                "KeyHash configuration mismatch for family {family}: meta file uses {key_hash:?}, \
                 runtime config uses {:?}",
                configured.key_hash
            );
        }
        let obsolete_count = reader.read_u32::<BE>()?;
        let mut obsolete_sst_files = Vec::with_capacity(obsolete_count as usize);
        for _ in 0..obsolete_count {
            obsolete_sst_files.push(reader.read_u32::<BE>()?);
        }

        let count = reader.read_u32::<BE>()?;

        // Compute where the AMQF data region starts so we can deserialize filters inline.
        // Remaining header: count * ENTRY_HEADER_SIZE + used_keys_end_offset.
        let header_so_far = (backing.len() - reader.len()) as u32;
        let amqf_data_start =
            header_so_far + count * (size_of::<EntryHeader>() as u32) + size_of::<u32>() as u32;
        let amqf_data = &backing[amqf_data_start as usize..];

        // Parse entries and eagerly deserialize AMQF filters as zero-copy FilterRefs.
        let mut entries = Vec::with_capacity(count as usize);
        let mut hash_ranges = Vec::with_capacity(count as usize);
        let mut start_of_amqf_data_offset: u32 = 0;
        for _ in 0..count {
            let (header, rest): (Ref<&[u8], EntryHeader>, _) = Ref::from_prefix(reader)
                .ok()
                .context("Entry header out of bounds")?;
            reader = rest;
            let sst_data = StaticSortedFileMetaData {
                sequence_number: header.sequence_number.get(),
                block_count: header.block_count.get(),
            };
            let min_hash = header.min_hash.get();
            let max_hash = header.max_hash.get();
            let size = header.size.get();
            let flags = MetaEntryFlags(header.flags.get());
            let entry_count = header.entry_count.get();
            let tombstone_count = header.tombstone_count.get();
            let end_of_amqf_data_offset = header.amqf_end_offset.get();

            let amqf_bytes = amqf_data
                .get(start_of_amqf_data_offset as usize..end_of_amqf_data_offset as usize)
                .context("AMQF data out of bounds")?;
            // Deserialize the filter borrowing from the stable backing, then erase the lifetime.
            let amqf: qfilter::FilterRef<'_> =
                postcard::from_bytes(amqf_bytes).with_context(|| {
                    format!(
                        "Failed to deserialize AMQF from {:08}.meta for {:08}.sst",
                        sequence_number, sst_data.sequence_number
                    )
                })?;
            // Safety: the backing is kept alive by MetaFile and is dropped after entries (field
            // declaration order), so the borrow remains valid for the lifetime of the MetaEntry.
            let amqf: qfilter::FilterRef<'static> = unsafe { std::mem::transmute(amqf) };

            hash_ranges.push(StaticSortedFileRange { min_hash, max_hash });
            entries.push(MetaEntry {
                sst_data,
                size,
                flags,
                entry_count,
                tombstone_count,
                amqf_data_offset: start_of_amqf_data_offset..end_of_amqf_data_offset,
                amqf,
                compression,
                sst: Default::default(),
            });
            start_of_amqf_data_offset = end_of_amqf_data_offset;
        }

        let start_of_used_keys_amqf_data_offset = start_of_amqf_data_offset;
        let end_of_used_keys_amqf_data_offset = reader.read_u32::<BE>()?;

        Ok(Self {
            db_path,
            sequence_number,
            family,
            compression,
            key_hash,
            hash_ranges: hash_ranges.into_boxed_slice(),
            entries: entries.into_boxed_slice(),
            obsolete_entries: Vec::new(),
            obsolete_sst_files,
            amqf_data_start,
            shard_bits,
            start_of_used_keys_amqf_data_offset,
            end_of_used_keys_amqf_data_offset,
            access_mode,
            backing,
        })
    }

    pub fn clear_cache(&mut self) {
        for entry in self.entries.iter_mut() {
            // Replace the slot instead of taking its value: a background open that is still
            // pending holds the old slot, so it can't re-populate the cleared cache.
            entry.sst = Default::default();
        }
    }

    /// Appends an [`EagerSstOpen`] for every entry whose SST file isn't open yet.
    pub(crate) fn collect_eager_sst_opens(&self, opens: &mut Vec<EagerSstOpen>) {
        opens.extend(
            self.entries
                .iter()
                .filter(|entry| entry.sst.get().is_none())
                .map(|entry| EagerSstOpen {
                    slot: entry.sst.clone(),
                    sst_data: entry.sst_data,
                    compression: entry.compression,
                    access_mode: self.access_mode,
                }),
        );
    }

    pub fn sequence_number(&self) -> u32 {
        self.sequence_number
    }

    /// The shards the SST files of this meta file were split with.
    pub fn shard_bits(&self) -> ShardBits {
        self.shard_bits
    }

    pub fn family(&self) -> u32 {
        self.family
    }

    pub fn compression(&self) -> Compression {
        self.compression
    }

    pub fn key_hash(&self) -> KeyHash {
        self.key_hash
    }

    /// The on-disk size of this meta file in bytes (the length of its memory map).
    pub fn byte_size(&self) -> u64 {
        self.backing.len() as u64
    }

    pub fn entries(&self) -> &[MetaEntry] {
        &self.entries
    }

    /// The hash ranges of this file's entries, in the same order as [`Self::entries`].
    pub fn hash_ranges(&self) -> &[StaticSortedFileRange] {
        &self.hash_ranges
    }

    /// The hash range of the entry at `index`.
    pub fn hash_range(&self, index: u32) -> StaticSortedFileRange {
        self.hash_ranges[index as usize]
    }

    /// The key family and hash range of the entry at `index`.
    pub fn range(&self, index: u32) -> StaticSortedFileRange {
        self.hash_range(index)
    }

    pub fn entry(&self, index: u32) -> &MetaEntry {
        let index = index as usize;
        &self.entries[index]
    }

    pub fn amqf_data(&self) -> &[u8] {
        &self.backing[self.amqf_data_start as usize..]
    }

    /// The hashes of the keys that were read in the session that wrote this meta file, if it was
    /// written by a commit.
    pub fn deserialize_used_key_hashes_amqf(&self) -> Result<Option<qfilter::FilterRef<'_>>> {
        if self.start_of_used_keys_amqf_data_offset == self.end_of_used_keys_amqf_data_offset {
            return Ok(None);
        }
        let amqf = &self.amqf_data()[self.start_of_used_keys_amqf_data_offset as usize
            ..self.end_of_used_keys_amqf_data_offset as usize];
        Ok(Some(postcard::from_bytes(amqf).with_context(|| {
            format!(
                "Failed to deserialize used key hashes AMQF from {:08}.meta",
                self.sequence_number
            )
        })?))
    }

    pub fn retain_entries(&mut self, mut predicate: impl FnMut(u32) -> bool) -> bool {
        debug_assert_eq!(
            self.entries.len(),
            self.hash_ranges.len(),
            "hash_ranges must stay parallel to entries"
        );
        let old_len = self.entries.len();
        // Filter the two vectors as pairs so they cannot drift apart. Retaining them separately
        // would leave a lookup indexing one by a position that means something else in the other.
        //
        // This rebuilds both vectors rather than compacting in place, which is the more expensive
        // shape but a fine trade here: the callers are commit and compaction, never a lookup.
        //
        // Entries move between slots but never leave this `MetaFile`, so the `FilterRef`s they
        // hold keep borrowing a mmap that is neither touched nor dropped.
        let obsolete = &mut self.obsolete_entries;
        let (entries, hash_ranges): (Vec<_>, Vec<_>) = take(&mut self.entries)
            .into_iter()
            .zip(take(&mut self.hash_ranges))
            .filter(|(entry, _)| {
                let retain = predicate(entry.sst_data.sequence_number);
                if !retain {
                    obsolete.push(entry.sst_data.sequence_number);
                }
                retain
            })
            .unzip();
        self.entries = entries.into_boxed_slice();
        self.hash_ranges = hash_ranges.into_boxed_slice();
        old_len != self.entries.len()
    }

    pub fn obsolete_entries(&self) -> &[u32] {
        &self.obsolete_entries
    }

    pub fn obsolete_sst_files(&self) -> &[u32] {
        &self.obsolete_sst_files
    }

    /// Looks up a key in the SST file of the entry `entry_index`. The caller checks the hash range,
    /// e.g. with [`crate::shard::ShardIndex`].
    ///
    /// If `FIND_ALL` is false, returns after finding the first match.
    /// If `FIND_ALL` is true, returns all entries with the same key in the SST file
    /// (useful for keyspaces where keys are hashes and collisions are possible).
    pub(crate) fn lookup_entry<K: QueryKey, const FIND_ALL: bool>(
        &self,
        entry_index: u32,
        key_hash: u64,
        key: &K,
        key_block_cache: &BlockCache,
        value_block_cache: &BlockCache,
    ) -> Result<MetaLookupResult> {
        let entry = &self.entries[entry_index as usize];
        if !entry
            .amqf
            .contains_fingerprint(self.key_hash.amqf_fingerprint(key_hash))
        {
            return Ok(MetaLookupResult::QuickFilterMiss);
        }
        Ok(MetaLookupResult::SstLookup(
            entry.sst(self)?.lookup::<K, FIND_ALL>(
                key_hash,
                key,
                key_block_cache,
                value_block_cache,
            )?,
        ))
    }

    /// Looks up the keys of `cells` in the SST file of the entry `entry_index`, whose hash range is
    /// `range`. `cells` holds `(key hash, key index)` pairs and must be sorted by key hash. Only
    /// cells whose position is not in `resolved` yet are looked up. When a key is found, its
    /// position is added to `resolved`, `resolved_count` is incremented and `on_found` is called
    /// with the position of the cell and the value. `resolved_count` must be the number of
    /// positions in `resolved`.
    ///
    /// `is_last` must be set for the last (oldest) SST file that can contain the keys. Then
    /// `on_miss` is called with the position of every cell that is still unresolved after this
    /// file: cells outside `range` are reported without a lookup. Otherwise `on_miss` is never
    /// called, since an older file may still contain the key.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn batch_lookup_entry<K: QueryKey>(
        &self,
        entry_index: u32,
        range: &StaticSortedFileRange,
        is_last: bool,
        keys: &[K],
        cells: &[(u64, u32)],
        resolved: &mut BatchGetResolved,
        resolved_count: &mut usize,
        key_block_cache: &BlockCache,
        value_block_cache: &BlockCache,
        mut on_found: impl FnMut(usize, LookupValue) -> Result<()>,
        mut on_miss: impl FnMut(usize) -> Result<()>,
    ) -> Result<MetaBatchLookupResult> {
        debug_assert!(
            cells.is_sorted_by_key(|(hash, _)| *hash),
            "Cells must be sorted by key hash"
        );
        #[allow(unused_mut, reason = "It's used when stats are enabled")]
        let mut lookup_result = MetaBatchLookupResult::default();
        let start_index = cells.partition_point(|&(hash, _)| hash < range.min_hash);
        if !is_last && start_index >= cells.len() {
            // Every key hash is below the range: skip computing `end_index`. The last file can't
            // return early, since it still has to report the misses.
            #[cfg(feature = "stats")]
            {
                lookup_result.range_misses += 1;
            }
            return Ok(lookup_result);
        }
        let end_index = cells.partition_point(|&(hash, _)| hash <= range.max_hash);
        if start_index >= end_index {
            #[cfg(feature = "stats")]
            {
                lookup_result.range_misses += 1;
            }
            if !is_last {
                return Ok(lookup_result);
            }
        }
        // The last file reports every unresolved cell, so it walks all of them; other files only
        // walk the cells in their range.
        let (walk_start, walk_end) = if is_last {
            (0, cells.len())
        } else {
            (start_index, end_index)
        };
        let entry = &self.entries[entry_index as usize];
        for (position, &(hash, index)) in cells.iter().enumerate().take(walk_end).skip(walk_start) {
            // `batch_get` has at most `u32::MAX` keys, so positions fit in a `u32`.
            let bit = position as u32;
            if resolved.contains(bit) {
                continue;
            }
            if position < start_index || position >= end_index {
                // Only reachable for the last file: the key is outside its range.
                debug_assert!(is_last && !range.contains(hash));
                on_miss(position)?;
                continue;
            }
            debug_assert!(range.contains(hash), "Key hash out of range");
            if !entry
                .amqf
                .contains_fingerprint(self.key_hash.amqf_fingerprint(hash))
            {
                #[cfg(feature = "stats")]
                {
                    lookup_result.quick_filter_misses += 1;
                }
                if is_last {
                    on_miss(position)?;
                }
                continue;
            }
            let sst_result = entry.sst(self)?.lookup::<_, false>(
                hash,
                &keys[index as usize],
                key_block_cache,
                value_block_cache,
            )?;
            if let SstLookupResult::Found(mut values) = sst_result {
                // find_all=false guarantees exactly one result
                debug_assert!(values.len() == 1);
                let Some(value) = values.pop() else {
                    unreachable!()
                };
                let inserted = resolved.insert(bit);
                debug_assert!(inserted);
                *resolved_count += 1;
                #[cfg(feature = "stats")]
                {
                    lookup_result.hits += 1;
                }
                on_found(position, value)?;
                if *resolved_count == cells.len() {
                    return Ok(lookup_result);
                }
            } else {
                #[cfg(feature = "stats")]
                {
                    lookup_result.sst_misses += 1;
                }
                if is_last {
                    on_miss(position)?;
                }
            }
        }
        Ok(lookup_result)
    }
}
