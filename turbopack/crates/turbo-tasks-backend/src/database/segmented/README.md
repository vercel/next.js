# Segmented Persistence (`database/segmented`)

## How the whole system works

`turbo-tasks-backend` only needs three things from disk:

1. `TaskMeta` by integer `TaskId`
2. `TaskData` by integer `TaskId`
3. `TaskCache`: `64-bit task_type_hash → TaskId` (plus `next_free_task_id` and `gc_roots`)

Instead of stuffing all three into a general-purpose LSM key-value store, `SegmentedDatabase` stores each one in the simplest purpose-built structure for its key type, tied together by one atomic manifest:

```text
cache_dir/
├── manifest                      # Atomic CRC32 root pointer (next_id, gc_roots, active generations)
├── seg-0000-00000001.meta        # Tasks 1..=262,144  (TaskMeta)
├── seg-0000-00000001.data        # Tasks 1..=262,144  (TaskData)
├── seg-0001-00000001.meta        # Tasks 262,145..=524,288
├── ...
├── ht-00-00000001.bin            # TaskCache hash shard 0x0 (top 4 bits of hash == 0)
├── ...                           # ...16 shards total (~2.5 MiB each)
└── delta-00000001.log            # Append-only log for recent incremental snapshots
```

### 1. Segments (`segment.rs`)

- Persistent `TaskId`s are divided into fixed ranges of **262,144 tasks** (`SEGMENT_TASKS = 8,192 blocks × 32 tasks/block`).
- Given any `TaskId`:
  - `seg_id = (id - 1) / 262,144`
  - `block_idx = ((id - 1) % 262,144) / 32`
  - `slot_in_block = (id - 1) % 32`
- **32-task blocks + `> 4 KiB` spill:** Small tasks (`<= 4 KiB`, ~98.8% of tasks) are packed together in 32-task Zstd blocks so they compress tightly. Any task `> 4 KiB` is compressed and stored as its own standalone blob in the same segment file, with a 16-byte `(offset, len, crc32)` pointer in the 32-task block—so reading a tiny task never decompresses a 500 KiB neighbor, and compaction copies untouched large blobs raw without recompressing.
- **Caching & I/O:** Reads use positional `pread` (`read_exact_at` / `seek_read`) into a byte-bounded `quick_cache` (`64 MiB` meta, `256 MiB` data) with zero `unsafe` code. Every block and large blob is CRC32-checked (failing as `CacheFileUnreadable`). Segment file handles open lazily on first read.

### 2. Sharded `TaskCache` hash table (`hash_table.rs`)

- 16 independent open-addressed hash table files selected by the top 4 bits of the 64-bit hash (`hash >> 60`).
- Each slot is a single `u64`: `(33-bit hash tag << 31) | (31-bit TaskId)` = **8 bytes/entry** (~39 MiB total for 4.1M live tasks, completely flat over 3 months because deleted IDs are stripped on rewrite).

### 3. Append-only delta log (`delta.rs`)

- Normal incremental builds compress dirty tasks inline in parallel and append one framed record (header + index + magic trailer checksummed with xxh3) to `delta-{gen}.log` (~5–80 ms, no segment rewrites).
- On startup, `DeltaState::open` uses `pread` to read only the record headers, compressed index, and trailers—never reading payload bytes until queried.

### 4. Selective compaction + atomic manifest (`mod.rs`)

- Once the delta log hits its size/dead-bytes/record threshold (`192 MiB` file, `96 MiB` dead, or `16` records), we compact **only segments that accumulated meaningful churn** (`>= 4 MiB`, `>= 12.5%` of segment size, `>= 4,096` dirty/deleted tasks, or new segments).
- Inside each compacted segment, untouched 32-task blocks and untouched `> 4 KiB` blobs are copied **raw via `pread` without decompressing**.
- Completely empty segments (all tasks GC'd) produce no file and are dropped from the manifest.
- Cold segments below the churn threshold aren't rewritten; their few delta entries are streamed raw into the fresh `delta-{gen+1}.log`.
- One atomic `rename(manifest.tmp, manifest)` commits the new generations, and obsolete files are unlinked automatically when the last reader drops the old `Arc<DbSnapshot>`.

## How the `TaskId` bitmap sparse index works

Each segment covers `8,192` blocks (each block = 32 consecutive `TaskId`s).

**The naive approach:** Store a flat array of `8,192` entries × 16 bytes `(u64 offset, u32 len_raw, u32 crc32)` = **128 KiB per segment**. Fast (`array[block_idx]`), but after 3 months of GC, when `next_id` reaches 26M (100 segments) and half of those segments only have ~10–100 surviving blocks left, you would still store 128 KiB of mostly zeroes per segment on disk and in RAM.

**The bitmap-ranked sparse index (`TSEG0002`):** Instead of storing zeroes for empty blocks, each segment stores:

1. **`bitmap: [u64; 128]`** (`128 × 64 = 8,192` bits = **1 KiB**): bit `block_idx` is `1` if that block has at least one live task, `0` if empty.
2. **`packed_index: [Entry; present_blocks]`**: only the non-empty blocks' 16-byte `(offset, len_raw, crc32)` entries, packed back-to-back with no gaps.
3. On open (in RAM only), we precompute **`bitmap_prefix: [u16; 128]`** (256 bytes): `bitmap_prefix[w]` = total number of `1` bits in `bitmap[0..w]`.

**O(1) lookup for `block_idx`:**

```text
word_idx = block_idx >> 6          // which u64 word in 0..128
bit      = block_idx & 63          // which bit in 0..64
word     = bitmap[word_idx]

if (word & (1 << bit)) == 0:
    return ABSENT                  // empty block, 0 disk I/O

// Count how many 1-bits appear strictly BEFORE `bit`:
rank = bitmap_prefix[word_idx] + popcnt(word & ((1 << bit) - 1))

// `rank` is the exact dense index into `packed_index`:
entry = packed_index[rank]
```

**Concrete example:** Suppose in a 3-month-old segment only blocks `3`, `70`, and `5000` still have live tasks (`present_blocks = 3`):

- `bitmap` has only 3 bits set (1 KiB).
- `packed_index` has only **3 entries = 48 bytes** (instead of 128 KiB).
- Looking up block `70` (`word_idx = 1`, `bit = 6`): `bitmap_prefix[1]` is `1` (because block `3` was set in word `0`), `popcnt(word[1] & ((1 << 6) - 1))` is `0`, so `rank = 1` → reads `packed_index[1]` directly in 3 CPU instructions.
- Looking up block `71` (`word_idx = 1`, `bit = 7`): bit 7 is `0` → returns `ABSENT` immediately without touching disk.
