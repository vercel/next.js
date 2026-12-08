//! Unsigned LEB128 varints: 7 bits per byte, low bits first, the high bit set on every byte but
//! the last.
//!
//! bincode's own varint spends one byte on values up to 250, then jumps to three bytes for a
//! `u16` and five for a `u32`. LEB128 grows one byte per 7 bits instead, which is smaller for the
//! gaps and ids of delta encoded sets: values below 2^14 take two bytes, below 2^21 three.

use bincode::{
    de::{Decoder, read::Reader},
    enc::{Encoder, write::Writer},
    error::{DecodeError, EncodeError},
};

/// The longest encoding of a `u64`.
const MAX_LEN: usize = 10;

/// Writes `value` as an unsigned LEB128 varint.
#[inline]
pub fn encode<E: Encoder>(encoder: &mut E, mut value: u64) -> Result<(), EncodeError> {
    let mut bytes = [0u8; MAX_LEN];
    let mut len = 0;
    loop {
        let byte = (value & 0x7f) as u8;
        value >>= 7;
        if value == 0 {
            bytes[len] = byte;
            len += 1;
            break;
        }
        bytes[len] = byte | 0x80;
        len += 1;
    }
    encoder.writer().write(&bytes[..len])
}

/// Reads an unsigned LEB128 varint written by [`encode`].
#[inline]
pub fn decode<D: Decoder>(decoder: &mut D) -> Result<u64, DecodeError> {
    let mut value = 0u64;
    let mut shift = 0;
    loop {
        let mut byte = [0u8];
        decoder.reader().read(&mut byte)?;
        let byte = byte[0];
        let bits = (byte & 0x7f) as u64;
        // The tenth byte may only carry the single remaining bit of a `u64`.
        if shift == 63 && bits > 1 {
            return Err(DecodeError::Other("LEB128 varint overflows a u64"));
        }
        value |= bits << shift;
        if byte & 0x80 == 0 {
            return Ok(value);
        }
        shift += 7;
        if shift > 63 {
            return Err(DecodeError::Other("LEB128 varint is too long"));
        }
    }
}

/// Reads an unsigned LEB128 varint that must fit a `u32`.
#[inline]
pub fn decode_u32<D: Decoder>(decoder: &mut D) -> Result<u32, DecodeError> {
    u32::try_from(decode(decoder)?).map_err(|_| DecodeError::Other("LEB128 varint overflows a u32"))
}

/// Reads an unsigned LEB128 varint that must fit a `usize`.
#[inline]
pub fn decode_usize<D: Decoder>(decoder: &mut D) -> Result<usize, DecodeError> {
    usize::try_from(decode(decoder)?)
        .map_err(|_| DecodeError::Other("LEB128 varint overflows a usize"))
}

/// Maps a signed value to an unsigned one so that small magnitudes stay small: 0, -1, 1, -2, ...
/// become 0, 1, 2, 3, ...
#[inline]
pub fn zigzag(value: i64) -> u64 {
    ((value << 1) ^ (value >> 63)) as u64
}

/// The inverse of [`zigzag`].
#[inline]
pub fn unzigzag(value: u64) -> i64 {
    ((value >> 1) as i64) ^ -((value & 1) as i64)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{new_turbo_bincode_decoder, new_turbo_bincode_encoder};

    fn roundtrip(value: u64) -> usize {
        let mut buf = Vec::new();
        encode(&mut new_turbo_bincode_encoder(&mut buf), value).unwrap();
        let mut decoder = new_turbo_bincode_decoder(&buf);
        assert_eq!(decode(&mut decoder).unwrap(), value);
        assert!(
            decoder.reader().buffer.is_empty(),
            "trailing bytes for {value}"
        );
        buf.len()
    }

    #[test]
    fn roundtrips_with_expected_lengths() {
        assert_eq!(roundtrip(0), 1);
        assert_eq!(roundtrip(127), 1);
        assert_eq!(roundtrip(128), 2);
        assert_eq!(roundtrip((1 << 14) - 1), 2);
        assert_eq!(roundtrip(1 << 14), 3);
        assert_eq!(roundtrip(u32::MAX as u64), 5);
        assert_eq!(roundtrip(u64::MAX), MAX_LEN);
    }

    #[test]
    fn rejects_overlong_and_overflowing_input() {
        // Eleven continuation bytes.
        let too_long = [0x80u8; 11];
        assert!(decode(&mut new_turbo_bincode_decoder(&too_long)).is_err());
        // A tenth byte carrying more than the one remaining bit.
        let mut overflow = [0xffu8; MAX_LEN];
        overflow[MAX_LEN - 1] = 0x02;
        assert!(decode(&mut new_turbo_bincode_decoder(&overflow)).is_err());
        // A truncated varint.
        assert!(decode(&mut new_turbo_bincode_decoder(&[0x80])).is_err());
        // Too large for a u32.
        let mut buf = Vec::new();
        encode(
            &mut new_turbo_bincode_encoder(&mut buf),
            u32::MAX as u64 + 1,
        )
        .unwrap();
        assert!(decode_u32(&mut new_turbo_bincode_decoder(&buf)).is_err());
    }

    #[test]
    fn zigzag_roundtrips() {
        for value in [
            0,
            1,
            -1,
            2,
            -2,
            i32::MAX as i64,
            i32::MIN as i64,
            i64::MAX,
            i64::MIN,
        ] {
            assert_eq!(unzigzag(zigzag(value)), value);
        }
        assert_eq!(zigzag(-1), 1);
        assert_eq!(zigzag(1), 2);
    }
}
