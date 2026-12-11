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
}

impl KeyHash {
    pub(crate) fn from_u8(value: u8) -> Option<Self> {
        match value {
            v if v == Self::Xxh3 as u8 => Some(Self::Xxh3),
            v if v == Self::ChunkedLeU32 as u8 => Some(Self::ChunkedLeU32),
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
        }
    }

    /// Derives a uniformly distributed fingerprint for AMQF (quotient filter) insertion/lookup.
    ///
    /// For [`KeyHash::ChunkedLeU32`], consecutive keys share identical upper bits and sequential
    /// low bits, which would cluster into long quotient-filter runs if used directly. Mixing the
    /// sort hash restores uniform bucket distribution in ~1 ns.
    #[inline]
    pub(crate) fn amqf_fingerprint(self, key_hash: u64) -> u64 {
        match self {
            KeyHash::Xxh3 => key_hash,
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

    use crate::{QueryKey, key::hash_key};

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
}
