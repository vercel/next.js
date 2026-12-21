use std::cell::RefCell;

pub(crate) const BLOCK_LZ4_FLAG: u32 = 0x8000_0000;
pub(crate) const BLOCK_ZSTD_FLAG: u32 = 0x4000_0000;
/// Set in a segment's block index `len_raw` when at least one slot in the 32-task block points to
/// a standalone `> 4 KiB` spilled blob in the same segment file.
pub(crate) const BLOCK_HAS_LARGE_FLAG: u32 = 0x2000_0000;
pub(crate) const BLOCK_LEN_MASK: u32 = 0x1FFF_FFFF;

fn zstd_level() -> i32 {
    static LEVEL: std::sync::LazyLock<i32> = std::sync::LazyLock::new(|| {
        std::env::var("TURBO_PERSISTENCE_SEGMENTED_ZSTD_LEVEL")
            .ok()
            .and_then(|s| s.parse::<i32>().ok())
            .filter(|&l| (1..=19).contains(&l))
            .unwrap_or(1)
    });
    *LEVEL
}

thread_local! {
    static ZSTD_COMPRESSOR: RefCell<Option<zstd::bulk::Compressor<'static>>> =
        const { RefCell::new(None) };
    static ZSTD_DECOMPRESSOR: RefCell<Option<zstd::bulk::Decompressor<'static>>> =
        const { RefCell::new(None) };
}

fn compress_zstd_prepend_size(raw: &[u8]) -> Option<Vec<u8>> {
    let level = zstd_level();
    let comp = ZSTD_COMPRESSOR.with(|cell| {
        let mut guard = cell.borrow_mut();
        let compressor = match guard.as_mut() {
            Some(c) => c,
            None => guard.insert(zstd::bulk::Compressor::new(level).ok()?),
        };
        compressor.compress(raw).ok()
    })?;
    if comp.len() + 4 >= raw.len() {
        return None;
    }
    let mut out = Vec::with_capacity(4 + comp.len());
    out.extend_from_slice(&(raw.len() as u32).to_le_bytes());
    out.extend_from_slice(&comp);
    Some(out)
}

fn decompress_zstd_prepended(buf: &[u8]) -> Option<Vec<u8>> {
    if buf.len() < 4 {
        return None;
    }
    let raw_len = u32::from_le_bytes([buf[0], buf[1], buf[2], buf[3]]) as usize;
    ZSTD_DECOMPRESSOR.with(|cell| {
        let mut guard = cell.borrow_mut();
        let decompressor = match guard.as_mut() {
            Some(d) => d,
            None => guard.insert(zstd::bulk::Decompressor::new().ok()?),
        };
        decompressor.decompress(&buf[4..], raw_len).ok()
    })
}

/// Fast LZ4 compression for index/meta blobs.
#[inline]
pub(crate) fn compress_lz4_blob(raw: &[u8]) -> (Vec<u8>, u32) {
    if raw.is_empty() {
        return (Vec::new(), 0);
    }
    if raw.len() >= 64 {
        let comp = lz4_flex::block::compress_prepend_size(raw);
        if comp.len() < raw.len() {
            assert!(
                comp.len() <= BLOCK_LEN_MASK as usize,
                "compressed blob exceeds 29-bit length limit ({} > {})",
                comp.len(),
                BLOCK_LEN_MASK
            );
            let lr = (comp.len() as u32) | BLOCK_LZ4_FLAG;
            return (comp, lr);
        }
    }
    assert!(
        raw.len() <= BLOCK_LEN_MASK as usize,
        "raw blob exceeds 29-bit length limit ({} > {})",
        raw.len(),
        BLOCK_LEN_MASK
    );
    (raw.to_vec(), raw.len() as u32)
}

/// Zstd compression for payloads >= 512 B, LZ4 for >= 64 B, raw below.
#[inline]
pub(crate) fn compress_zstd_blob(raw: &[u8]) -> (Vec<u8>, u32) {
    if raw.is_empty() {
        return (Vec::new(), 0);
    }
    if raw.len() >= 512
        && let Some(comp) = compress_zstd_prepend_size(raw)
    {
        assert!(
            comp.len() <= BLOCK_LEN_MASK as usize,
            "compressed blob exceeds 29-bit length limit ({} > {})",
            comp.len(),
            BLOCK_LEN_MASK
        );
        let lr = (comp.len() as u32) | BLOCK_ZSTD_FLAG;
        return (comp, lr);
    }
    compress_lz4_blob(raw)
}

#[inline]
pub(crate) fn decompress_blob(raw: &[u8], len_raw: u32) -> Option<Vec<u8>> {
    if (len_raw & BLOCK_ZSTD_FLAG) != 0 {
        decompress_zstd_prepended(raw)
    } else if (len_raw & BLOCK_LZ4_FLAG) != 0 {
        lz4_flex::block::decompress_size_prepended(raw).ok()
    } else {
        Some(raw.to_vec())
    }
}

#[inline]
pub(crate) fn crc32(bytes: &[u8]) -> u32 {
    crc32fast::hash(bytes)
}
