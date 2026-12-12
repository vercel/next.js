use std::{cmp::min, hash::Hasher};

/// A trait for keys that can be used for hashing.
pub trait KeyBase {
    /// Returns the length of the key in bytes.
    fn len(&self) -> usize;
    fn is_empty(&self) -> bool {
        self.len() == 0
    }
    /// Hashes the key. It should not include the structure of the key, only the data. E.g. `([1,
    /// 2], [3, 4])` should hash the same as `[1, 2, 3, 4]`.
    fn hash<H: Hasher>(&self, state: &mut H);

    /// If the key is exactly 4 bytes long, returns its value decoded as a little-endian `u32`.
    fn as_u32_le(&self) -> Option<u32> {
        if self.len() != 4 {
            return None;
        }
        let mut capture = U32Capture {
            bytes: [0; 4],
            len: 0,
        };
        self.hash(&mut capture);
        (capture.len == 4).then(|| u32::from_le_bytes(capture.bytes))
    }

    /// Returns the first 8 bytes of the key decoded as a little-endian `u64`. Keys shorter than 8
    /// bytes are zero-padded (the missing high-order bytes are 0), bytes past the 8th are ignored.
    ///
    /// Used by [`KeyHash::PrehashedLeU64`]. Implementations backed by a contiguous slice should
    /// override this with [`prefix_u64_le`] for an exactly-8-byte fast path.
    fn prefix_u64_le(&self) -> u64 {
        let mut capture = U64PrefixCapture {
            bytes: [0; 8],
            len: 0,
        };
        self.hash(&mut capture);
        u64::from_le_bytes(capture.bytes)
    }
}

/// [`KeyBase::prefix_u64_le`] for a contiguous byte slice.
#[inline]
pub fn prefix_u64_le(bytes: &[u8]) -> u64 {
    if let Ok(bytes) = <[u8; 8]>::try_from(bytes) {
        u64::from_le_bytes(bytes)
    } else {
        let mut buf = [0u8; 8];
        let len = min(bytes.len(), 8);
        buf[..len].copy_from_slice(&bytes[..len]);
        u64::from_le_bytes(buf)
    }
}

struct U64PrefixCapture {
    bytes: [u8; 8],
    len: usize,
}

impl Hasher for U64PrefixCapture {
    fn finish(&self) -> u64 {
        0
    }

    fn write(&mut self, bytes: &[u8]) {
        let remaining = self.bytes.len().saturating_sub(self.len);
        let to_copy = min(remaining, bytes.len());
        self.bytes[self.len..self.len + to_copy].copy_from_slice(&bytes[..to_copy]);
        self.len += to_copy;
    }
}

struct U32Capture {
    bytes: [u8; 4],
    len: usize,
}

impl Hasher for U32Capture {
    fn finish(&self) -> u64 {
        0
    }

    fn write(&mut self, bytes: &[u8]) {
        let remaining = self.bytes.len().saturating_sub(self.len);
        let to_copy = min(remaining, bytes.len());
        self.bytes[self.len..self.len + to_copy].copy_from_slice(&bytes[..to_copy]);
        self.len += bytes.len();
    }
}

impl KeyBase for &'_ [u8] {
    fn len(&self) -> usize {
        <[u8]>::len(self)
    }

    fn is_empty(&self) -> bool {
        <[u8]>::is_empty(self)
    }

    fn hash<H: Hasher>(&self, state: &mut H) {
        state.write(self);
    }

    #[inline]
    fn as_u32_le(&self) -> Option<u32> {
        <[u8; 4]>::try_from(*self).ok().map(u32::from_le_bytes)
    }

    #[inline]
    fn prefix_u64_le(&self) -> u64 {
        prefix_u64_le(self)
    }
}

impl<const N: usize> KeyBase for [u8; N] {
    fn len(&self) -> usize {
        N
    }

    fn is_empty(&self) -> bool {
        N > 0
    }

    fn hash<H: Hasher>(&self, state: &mut H) {
        state.write(self);
    }

    #[inline]
    fn as_u32_le(&self) -> Option<u32> {
        <[u8; 4]>::try_from(&self[..]).ok().map(u32::from_le_bytes)
    }

    #[inline]
    fn prefix_u64_le(&self) -> u64 {
        prefix_u64_le(self)
    }
}

impl KeyBase for Vec<u8> {
    fn len(&self) -> usize {
        self.len()
    }

    fn is_empty(&self) -> bool {
        self.is_empty()
    }

    fn hash<H: Hasher>(&self, state: &mut H) {
        state.write(self);
    }

    #[inline]
    fn as_u32_le(&self) -> Option<u32> {
        <[u8; 4]>::try_from(self.as_slice())
            .ok()
            .map(u32::from_le_bytes)
    }

    #[inline]
    fn prefix_u64_le(&self) -> u64 {
        prefix_u64_le(self)
    }
}

impl KeyBase for Box<[u8]> {
    fn len(&self) -> usize {
        (**self).len()
    }

    fn is_empty(&self) -> bool {
        (**self).is_empty()
    }

    fn hash<H: Hasher>(&self, state: &mut H) {
        state.write(self);
    }

    #[inline]
    fn as_u32_le(&self) -> Option<u32> {
        <[u8; 4]>::try_from(&**self).ok().map(u32::from_le_bytes)
    }

    #[inline]
    fn prefix_u64_le(&self) -> u64 {
        prefix_u64_le(self)
    }
}

impl KeyBase for u8 {
    fn len(&self) -> usize {
        1
    }

    fn is_empty(&self) -> bool {
        false
    }

    fn hash<H: Hasher>(&self, state: &mut H) {
        state.write_u8(*self);
    }
}

impl<A: KeyBase, B: KeyBase> KeyBase for (A, B) {
    fn len(&self) -> usize {
        let (a, b) = self;
        a.len() + b.len()
    }

    fn is_empty(&self) -> bool {
        let (a, b) = self;
        a.is_empty() && b.is_empty()
    }

    fn hash<H: Hasher>(&self, state: &mut H) {
        let (a, b) = self;
        KeyBase::hash(a, state);
        KeyBase::hash(b, state);
    }
}

impl<T: KeyBase> KeyBase for &'_ T {
    fn len(&self) -> usize {
        (*self).len()
    }

    fn is_empty(&self) -> bool {
        (*self).is_empty()
    }

    fn hash<H: Hasher>(&self, state: &mut H) {
        (*self).hash(state)
    }

    #[inline]
    fn as_u32_le(&self) -> Option<u32> {
        (*self).as_u32_le()
    }

    #[inline]
    fn prefix_u64_le(&self) -> u64 {
        (*self).prefix_u64_le()
    }
}

/// A trait for keys that can be used to query the database. They need to allow hashing and
/// comparison with a byte slice (total order).
pub trait QueryKey: KeyBase {
    fn cmp(&self, key: &[u8]) -> std::cmp::Ordering;
    fn eq(&self, key: &[u8]) -> bool;
}

impl QueryKey for &'_ [u8] {
    fn cmp(&self, key: &[u8]) -> std::cmp::Ordering {
        Ord::cmp(self, &key)
    }

    fn eq(&self, key: &[u8]) -> bool {
        PartialEq::eq(*self, key)
    }
}

impl<const N: usize> QueryKey for [u8; N] {
    fn cmp(&self, key: &[u8]) -> std::cmp::Ordering {
        Ord::cmp(&self[..], key)
    }
    fn eq(&self, key: &[u8]) -> bool {
        PartialEq::eq(self, key)
    }
}

impl QueryKey for Vec<u8> {
    fn cmp(&self, key: &[u8]) -> std::cmp::Ordering {
        Ord::cmp(&**self, key)
    }
    fn eq(&self, key: &[u8]) -> bool {
        PartialEq::eq(self.as_slice(), key)
    }
}

impl QueryKey for Box<[u8]> {
    fn cmp(&self, key: &[u8]) -> std::cmp::Ordering {
        Ord::cmp(&**self, key)
    }
    fn eq(&self, key: &[u8]) -> bool {
        PartialEq::eq(&**self, key)
    }
}

impl QueryKey for u8 {
    fn cmp(&self, key: &[u8]) -> std::cmp::Ordering {
        Ord::cmp(&[*self][..], key)
    }
    fn eq(&self, key: &[u8]) -> bool {
        PartialEq::eq(&[*self][..], key)
    }
}

impl<A: QueryKey, B: QueryKey> QueryKey for (A, B) {
    fn cmp(&self, key: &[u8]) -> std::cmp::Ordering {
        let (a, b) = self;
        let len = a.len();
        let key_len = key.len();
        let (key_part, value_part) = key.split_at(min(key_len, len));
        a.cmp(key_part).then_with(|| b.cmp(value_part))
    }
    fn eq(&self, key: &[u8]) -> bool {
        let (a, b) = self;
        let len = a.len();
        let key_len = key.len();
        let (key_part, value_part) = &key.split_at(min(key_len, len));
        a.eq(key_part) && b.eq(value_part)
    }
}

impl<T: QueryKey> QueryKey for &'_ T {
    fn cmp(&self, key: &[u8]) -> std::cmp::Ordering {
        (*self).cmp(key)
    }
    fn eq(&self, key: &[u8]) -> bool {
        (*self).eq(key)
    }
}

/// A trait for keys that can be stored in the database. They need to allow hashing and comparison.
pub trait StoreKey: KeyBase + Ord {
    /// The key's bytes.
    fn as_slice(&self) -> &[u8];

    fn write_to(&self, buf: &mut Vec<u8>) {
        buf.extend_from_slice(self.as_slice());
    }
}

impl<const N: usize> StoreKey for [u8; N] {
    fn as_slice(&self) -> &[u8] {
        &self[..]
    }
}

impl StoreKey for Vec<u8> {
    fn as_slice(&self) -> &[u8] {
        self
    }
}

impl StoreKey for Box<[u8]> {
    fn as_slice(&self) -> &[u8] {
        self
    }
}

impl StoreKey for &'_ [u8] {
    fn as_slice(&self) -> &[u8] {
        self
    }
}

impl<T: StoreKey> StoreKey for &'_ T {
    fn as_slice(&self) -> &[u8] {
        (*self).as_slice()
    }
}

/// Fast 64-bit SplitMix64 finalizer for chunked integer key hashing and AMQF fingerprints.
#[inline]
pub(crate) fn mix64(mut x: u64) -> u64 {
    x = (x ^ (x >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
    x = (x ^ (x >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
    x ^ (x >> 31)
}

/// Number of low bits preserved verbatim by [`KeyHash::ChunkedLeU32`].
///
/// Groups of 1,024 consecutive integer keys stay adjacent in SST sort order and land in the same
/// small value blocks, while the upper 54 bits are uniformly mixed to keep hash shards balanced.
const CHUNKED_U32_LOCALITY_BITS: u32 = 10;
const CHUNKED_U32_LOCALITY_MASK: u64 = (1 << CHUNKED_U32_LOCALITY_BITS) - 1;

/// How keys in a family are mapped to their 64-bit sort and shard hash.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
#[repr(u8)]
pub enum KeyHash {
    /// Standard `xxh3` hash of the key bytes.
    #[default]
    Xxh3 = 0,
    /// Locality-preserving hash for 4-byte little-endian `u32` keys.
    ///
    /// Maps `key >> 10` through a 64-bit mixer into the upper 54 bits (preserving uniform shard
    /// balance) while keeping the low 10 bits (`0..1024`) intact at the bottom so consecutive
    /// keys stay adjacent inside SST blocks. Falls back to `Xxh3` for non-4-byte keys.
    ChunkedLeU32 = 1,
    /// For keys that already are uniformly distributed 64-bit hashes, stored little-endian.
    ///
    /// Uses the key bytes directly instead of hashing them again: the first 8 bytes decoded as a
    /// little-endian `u64`. Shorter keys are zero-padded (the missing high-order bytes are 0) and
    /// bytes past the 8th are ignored. Optimized for keys of exactly 8 bytes.
    PrehashedLeU64 = 2,
}

impl KeyHash {
    pub(crate) fn from_u8(value: u8) -> Option<Self> {
        match value {
            v if v == Self::Xxh3 as u8 => Some(Self::Xxh3),
            v if v == Self::ChunkedLeU32 as u8 => Some(Self::ChunkedLeU32),
            v if v == Self::PrehashedLeU64 as u8 => Some(Self::PrehashedLeU64),
            _ => None,
        }
    }

    /// Computes the 64-bit sort/shard hash for `key` under this strategy.
    #[inline]
    pub fn hash_key(self, key: &impl KeyBase) -> u64 {
        match self {
            KeyHash::Xxh3 => hash_key(key),
            KeyHash::ChunkedLeU32 => {
                if let Some(value) = key.as_u32_le() {
                    let block = (value >> CHUNKED_U32_LOCALITY_BITS) as u64;
                    let offset = (value as u64) & CHUNKED_U32_LOCALITY_MASK;
                    (mix64(block) & !CHUNKED_U32_LOCALITY_MASK) | offset
                } else {
                    hash_key(key)
                }
            }
            KeyHash::PrehashedLeU64 => key.prefix_u64_le(),
        }
    }

    /// Derives a uniformly distributed fingerprint for AMQF (quotient filter) insertion/lookup.
    ///
    /// For [`KeyHash::ChunkedLeU32`], consecutive keys share identical upper bits and sequential
    /// low bits, which would cluster into long quotient-filter runs if used directly. Mixing the
    /// sort hash restores uniform bucket distribution in ~1 ns. [`KeyHash::Xxh3`] and
    /// [`KeyHash::PrehashedLeU64`] hashes are already uniform and are used as is.
    #[inline]
    pub(crate) fn amqf_fingerprint(self, key_hash: u64) -> u64 {
        match self {
            KeyHash::Xxh3 | KeyHash::PrehashedLeU64 => key_hash,
            KeyHash::ChunkedLeU32 => mix64(key_hash),
        }
    }
}

/// Hashes a key with a fast, deterministic hash function.
pub fn hash_key(key: &impl KeyBase) -> u64 {
    let mut hasher = xxhash_rust::xxh3::Xxh3Default::new();
    key.hash(&mut hasher);
    hasher.finish()
}

#[cfg(test)]
mod tests {
    use std::cmp::Ordering;

    use crate::{
        QueryKey,
        key::{CHUNKED_U32_LOCALITY_MASK, KeyBase, KeyHash, hash_key, prefix_u64_le},
    };

    #[test]
    fn tuple() {
        let key = (&[1, 2], &[3, 4]);
        assert_eq!(QueryKey::cmp(&key, &[1, 2, 3, 4]), Ordering::Equal);
        assert_eq!(QueryKey::cmp(&key, &[1, 2, 3, 3]), Ordering::Greater);
        assert_eq!(QueryKey::cmp(&key, &[1, 2, 3, 5]), Ordering::Less);
        assert_eq!(QueryKey::cmp(&key, &[0, 2, 3, 4]), Ordering::Greater);
        assert_eq!(QueryKey::cmp(&key, &[2, 2, 3, 4]), Ordering::Less);
        assert_eq!(QueryKey::cmp(&key, &[1, 2, 3, 4, 5]), Ordering::Less);
        assert_eq!(QueryKey::cmp(&key, &[1, 2, 3]), Ordering::Greater);
        assert_eq!(QueryKey::cmp(&key, &[1, 2]), Ordering::Greater);
        assert_eq!(QueryKey::cmp(&key, &[1]), Ordering::Greater);
        assert_eq!(QueryKey::cmp(&key, &[]), Ordering::Greater);
    }

    #[test]
    fn hash() {
        let h1 = hash_key(&[1, 2, 3, 4]);
        let h2 = hash_key(&(&[1, 2], &[3, 4]));
        let h3 = hash_key(&(vec![1, 2, 3], 4u8));
        assert_eq!(h2, h1);
        assert_eq!(h3, h1);
    }

    #[test]
    fn chunked_le_u32_preserves_locality_and_falls_back() {
        // Consecutive keys within the same 1,024-key chunk produce strictly adjacent sort hashes.
        let base = 2048u32;
        let first = KeyHash::ChunkedLeU32.hash_key(&base.to_le_bytes());
        for offset in 1..1024u32 {
            let h = KeyHash::ChunkedLeU32.hash_key(&(base + offset).to_le_bytes());
            assert_eq!(h, first + offset as u64);
        }

        // Keys in a different chunk get a distinct mixed upper prefix.
        let next_chunk = KeyHash::ChunkedLeU32.hash_key(&(base + 1024).to_le_bytes());
        assert_ne!(
            next_chunk & !CHUNKED_U32_LOCALITY_MASK,
            first & !CHUNKED_U32_LOCALITY_MASK
        );

        // Non-4-byte keys fall back to standard xxh3.
        let short_key: &[u8] = &[1, 2, 3];
        let long_key: &[u8] = &[1, 2, 3, 4, 5];
        assert_eq!(
            KeyHash::ChunkedLeU32.hash_key(&short_key),
            hash_key(&short_key)
        );
        assert_eq!(
            KeyHash::ChunkedLeU32.hash_key(&long_key),
            hash_key(&long_key)
        );

        // Default KeyBase::as_u32_le on composite keys matches the slice fast path.
        let composite_4 = (&[1u8, 2][..], &[3u8, 4][..]);
        let flat_4: &[u8] = &[1, 2, 3, 4];
        assert_eq!(composite_4.as_u32_le(), flat_4.as_u32_le());
        assert_eq!(
            KeyHash::ChunkedLeU32.hash_key(&composite_4),
            KeyHash::ChunkedLeU32.hash_key(&flat_4)
        );
        let composite_3 = (&[1u8, 2][..], 3u8);
        assert_eq!(composite_3.as_u32_le(), None);

        // AMQF fingerprint is identity for Xxh3 and mixed for ChunkedLeU32.
        assert_eq!(KeyHash::PrehashedLeU64.amqf_fingerprint(first), first);
        assert_eq!(KeyHash::Xxh3.amqf_fingerprint(first), first);
        assert_ne!(
            KeyHash::ChunkedLeU32.amqf_fingerprint(first + 1),
            KeyHash::ChunkedLeU32
                .amqf_fingerprint(first)
                .wrapping_add(1)
        );
    }

    #[test]
    fn prehashed_le_u64_uses_key_bytes() {
        let value = 0x0123_4567_89ab_cdefu64;
        let bytes = value.to_le_bytes();
        assert_eq!(KeyHash::PrehashedLeU64.hash_key(&bytes), value);
        assert_eq!(KeyHash::PrehashedLeU64.hash_key(&&bytes[..]), value);
        assert_eq!(KeyHash::PrehashedLeU64.hash_key(&bytes.to_vec()), value);
        assert_eq!(
            KeyHash::PrehashedLeU64.hash_key(&Box::<[u8]>::from(&bytes[..])),
            value
        );
        assert_eq!(KeyHash::PrehashedLeU64.hash_key(&&&bytes[..]), value);
        assert_eq!(prefix_u64_le(&bytes), value);

        // Shorter keys are zero-padded in the high-order bytes.
        let short: &[u8] = &[1, 2, 3];
        assert_eq!(KeyHash::PrehashedLeU64.hash_key(&short), 0x03_02_01);
        let empty: &[u8] = &[];
        assert_eq!(KeyHash::PrehashedLeU64.hash_key(&empty), 0);

        // Bytes past the 8th are ignored.
        let long: &[u8] = &[1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
        assert_eq!(
            KeyHash::PrehashedLeU64.hash_key(&long),
            u64::from_le_bytes([1, 2, 3, 4, 5, 6, 7, 8])
        );

        // Composite keys go through the generic path and match their flat equivalent.
        let composite = (&bytes[..4], &bytes[4..]);
        assert_eq!(KeyHash::PrehashedLeU64.hash_key(&composite), value);
        let composite_short = (&[1u8, 2][..], 3u8);
        assert_eq!(
            KeyHash::PrehashedLeU64.hash_key(&composite_short),
            0x03_02_01
        );
        let composite_long = (&long[..6], &long[6..]);
        assert_eq!(
            KeyHash::PrehashedLeU64.hash_key(&composite_long),
            KeyHash::PrehashedLeU64.hash_key(&long)
        );

        assert_eq!(
            KeyHash::from_u8(KeyHash::PrehashedLeU64 as u8),
            Some(KeyHash::PrehashedLeU64)
        );
        assert_eq!(KeyHash::PrehashedLeU64 as u8, 2);
        assert_eq!(KeyHash::PrehashedLeU64.amqf_fingerprint(value), value);
    }
}
