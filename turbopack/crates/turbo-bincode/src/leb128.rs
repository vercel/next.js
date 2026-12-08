//! Unsigned [LEB128](https://en.wikipedia.org/wiki/LEB128) varints, the
//! [varint encoding of protobuf](https://protobuf.dev/programming-guides/encoding/#varints) (also
//! used by WebAssembly and DWARF): 7 bits per byte, low bits first, the high bit set on every byte
//! but the last.
//!
//! bincode's own varint spends one byte on values up to 250, then jumps to three bytes for a
//! `u16` and five for a `u32`. LEB128 grows one byte per 7 bits instead, which is smaller for the
//! gaps and ids of delta encoded sets: values below 2^14 take two bytes, below 2^21 three.
//!
//! The encoders write straight into a [`TurboBincodeEncoder`]'s buffer, which can't fail, so they
//! return nothing. Like protobuf's parsers, the decoders read a varint from a single peeked slice
//! of the input when enough of it remains, and fall back to reading byte by byte near its end.
//! Each width has its own functions, so a `u32` uses a 5 byte buffer and 32-bit math.

use bincode::{
    de::{Decoder, read::Reader},
    error::DecodeError,
};

use crate::TurboBincodeEncoder;

macro_rules! leb128_width {
    (
        $ty:ty,
        $encode:ident,
        $decode:ident,
        $max_len:ident,
        $last_byte_max:ident,
        $name:literal
    ) => {
        /// The longest encoding of the type: one byte per 7 bits, rounded up.
        const $max_len: usize = (<$ty>::BITS as usize).div_ceil(7);

        /// The largest value the last byte of a longest encoding can hold: the bits left over
        /// after the 7 per preceding byte.
        const $last_byte_max: u8 = (1 << (<$ty>::BITS as usize - 7 * ($max_len - 1))) - 1;

        #[doc = concat!("Writes a `", $name, "` as an unsigned LEB128 varint.")]
        #[inline]
        pub fn $encode(encoder: &mut TurboBincodeEncoder<'_>, value: $ty) {
            let buffer = &mut bincode::enc::Encoder::writer(encoder).buffer;
            // Most values are small: the gaps of sorted ids and the lengths of small sets.
            if value < 0x80 {
                buffer.push(value as u8);
                return;
            }
            let mut bytes = [0u8; $max_len];
            let mut value = value;
            let mut len = 0;
            while value >= 0x80 {
                bytes[len] = (value as u8) | 0x80;
                value >>= 7;
                len += 1;
            }
            bytes[len] = value as u8;
            buffer.extend_from_slice(&bytes[..=len]);
        }

        #[doc = concat!(
            "Reads a `", $name, "` written as an unsigned LEB128 varint. Rejects encodings that \
             are longer than the longest `", $name, "` or overflow it."
        )]
        #[inline]
        pub fn $decode<D: Decoder>(decoder: &mut D) -> Result<$ty, DecodeError> {
            const OVERFLOW: DecodeError =
                DecodeError::Other(concat!("LEB128 varint overflows a ", $name));
            const TOO_LONG: DecodeError =
                DecodeError::Other(concat!("LEB128 varint is too long for a ", $name));
            let reader = decoder.reader();
            // Most values are small: the gaps of sorted ids and the lengths of small sets.
            let first = reader.peek_read(1).and_then(|bytes| bytes.first().copied());
            if let Some(first) = first
                && first < 0x80
            {
                reader.consume(1);
                return Ok(first as $ty);
            }
            // Decode from a slice of the input when one long enough for any encoding remains, so
            // that the bytes are read without a call each and consumed at once.
            let from_slice = reader.peek_read($max_len).map(|bytes| {
                let mut value: $ty = 0;
                for (index, &byte) in bytes.iter().enumerate() {
                    if byte < 0x80 {
                        if index == $max_len - 1 && byte > $last_byte_max {
                            return Err(OVERFLOW);
                        }
                        return Ok((value | ((byte as $ty) << (7 * index)), index + 1));
                    }
                    value |= ((byte & 0x7f) as $ty) << (7 * index);
                }
                Err(TOO_LONG)
            });
            if let Some(result) = from_slice {
                let (value, len) = result?;
                reader.consume(len);
                return Ok(value);
            }
            // Near the end of the input: read byte by byte, so a short final varint still decodes.
            let mut value: $ty = 0;
            for index in 0..$max_len {
                let mut byte = [0u8];
                reader.read(&mut byte)?;
                let byte = byte[0];
                if byte < 0x80 {
                    if index == $max_len - 1 && byte > $last_byte_max {
                        return Err(OVERFLOW);
                    }
                    return Ok(value | ((byte as $ty) << (7 * index)));
                }
                value |= ((byte & 0x7f) as $ty) << (7 * index);
            }
            Err(TOO_LONG)
        }
    };
}

leb128_width!(
    u32,
    encode_u32,
    decode_u32,
    MAX_LEN_U32,
    LAST_BYTE_MAX_U32,
    "u32"
);
leb128_width!(
    u64,
    encode_u64,
    decode_u64,
    MAX_LEN_U64,
    LAST_BYTE_MAX_U64,
    "u64"
);

/// Writes a `usize` as an unsigned LEB128 varint.
#[inline]
pub fn encode_usize(encoder: &mut TurboBincodeEncoder<'_>, value: usize) {
    encode_u64(encoder, value as u64)
}

/// Reads a `usize` written by [`encode_usize`].
#[inline]
pub fn decode_usize<D: Decoder>(decoder: &mut D) -> Result<usize, DecodeError> {
    usize::try_from(decode_u64(decoder)?)
        .map_err(|_| DecodeError::Other("LEB128 varint overflows a usize"))
}

/// Maps an `i32` to a `u32` so that small magnitudes stay small: 0, -1, 1, -2, ... become 0, 1, 2,
/// 3, ... (protobuf's [`sint32` encoding](https://protobuf.dev/programming-guides/encoding/#signed-ints)).
#[inline]
pub fn zigzag_i32(value: i32) -> u32 {
    ((value << 1) ^ (value >> 31)) as u32
}

/// The inverse of [`zigzag_i32`].
#[inline]
pub fn unzigzag_i32(value: u32) -> i32 {
    ((value >> 1) as i32) ^ -((value & 1) as i32)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{new_turbo_bincode_decoder, new_turbo_bincode_encoder};

    /// Round trips `value` with each decode path: from a peeked slice (trailing padding), and
    /// byte by byte (the varint at the very end of the input). Returns the encoded length.
    fn roundtrip_u64(value: u64) -> usize {
        let mut buf = Vec::new();
        encode_u64(&mut new_turbo_bincode_encoder(&mut buf), value);
        let len = buf.len();
        let mut decoder = new_turbo_bincode_decoder(&buf);
        assert_eq!(decode_u64(&mut decoder).unwrap(), value);
        assert!(
            decoder.reader().buffer.is_empty(),
            "trailing bytes for {value}"
        );
        buf.extend_from_slice(&[0xaa; MAX_LEN_U64]);
        let mut decoder = new_turbo_bincode_decoder(&buf);
        assert_eq!(decode_u64(&mut decoder).unwrap(), value);
        assert_eq!(decoder.reader().buffer.len(), MAX_LEN_U64);
        len
    }

    fn roundtrip_u32(value: u32) -> usize {
        let mut buf = Vec::new();
        encode_u32(&mut new_turbo_bincode_encoder(&mut buf), value);
        let len = buf.len();
        let mut decoder = new_turbo_bincode_decoder(&buf);
        assert_eq!(decode_u32(&mut decoder).unwrap(), value);
        assert!(
            decoder.reader().buffer.is_empty(),
            "trailing bytes for {value}"
        );
        buf.extend_from_slice(&[0xaa; MAX_LEN_U32]);
        let mut decoder = new_turbo_bincode_decoder(&buf);
        assert_eq!(decode_u32(&mut decoder).unwrap(), value);
        assert_eq!(decoder.reader().buffer.len(), MAX_LEN_U32);
        // The same bytes as the `u64` encoding.
        assert_eq!(roundtrip_u64(value as u64), len);
        len
    }

    #[test]
    fn roundtrips_with_expected_lengths() {
        assert_eq!(MAX_LEN_U32, 5);
        assert_eq!(MAX_LEN_U64, 10);
        assert_eq!(roundtrip_u32(0), 1);
        assert_eq!(roundtrip_u32(127), 1);
        assert_eq!(roundtrip_u32(128), 2);
        assert_eq!(roundtrip_u32((1 << 14) - 1), 2);
        assert_eq!(roundtrip_u32(1 << 14), 3);
        assert_eq!(roundtrip_u32(u32::MAX), 5);
        assert_eq!(roundtrip_u64(u32::MAX as u64 + 1), 5);
        assert_eq!(roundtrip_u64(u64::MAX), 10);
    }

    /// Decodes `bytes` with each path: from the slice as is (byte by byte when it's short), and
    /// with padding after it (from a peeked slice).
    fn decode_both<T>(bytes: &[u8], decode: impl Fn(&[u8]) -> Result<T, DecodeError>) -> [bool; 2] {
        let mut padded = bytes.to_vec();
        padded.extend_from_slice(&[0; MAX_LEN_U64]);
        [decode(bytes).is_err(), decode(&padded).is_err()]
    }

    #[test]
    fn rejects_overlong_and_overflowing_input() {
        let u64_err =
            |bytes: &[u8]| decode_both(bytes, |b| decode_u64(&mut new_turbo_bincode_decoder(b)));
        let u32_err =
            |bytes: &[u8]| decode_both(bytes, |b| decode_u32(&mut new_turbo_bincode_decoder(b)));
        // More continuation bytes than the longest encoding.
        assert_eq!(u64_err(&[0x80; 11]), [true, true]);
        assert_eq!(u32_err(&[0x80, 0x80, 0x80, 0x80, 0x80, 0x00]), [true, true]);
        // A last byte carrying more bits than remain.
        let mut overflow = [0xffu8; MAX_LEN_U64];
        overflow[MAX_LEN_U64 - 1] = 0x02;
        assert_eq!(u64_err(&overflow), [true, true]);
        assert_eq!(u32_err(&[0xff, 0xff, 0xff, 0xff, 0x10]), [true, true]);
        assert_eq!(u32_err(&[0xff, 0xff, 0xff, 0xff, 0x0f]), [false, false]);
        // A truncated varint.
        assert!(decode_u64(&mut new_turbo_bincode_decoder(&[0x80])).is_err());
        assert!(decode_u32(&mut new_turbo_bincode_decoder(&[])).is_err());
    }

    #[test]
    fn zigzag_roundtrips() {
        for value in [0, 1, -1, 2, -2, i32::MAX, i32::MIN] {
            assert_eq!(unzigzag_i32(zigzag_i32(value)), value);
        }
        assert_eq!(zigzag_i32(0), 0);
        assert_eq!(zigzag_i32(-1), 1);
        assert_eq!(zigzag_i32(1), 2);
        assert_eq!(zigzag_i32(i32::MAX), u32::MAX - 1);
        assert_eq!(zigzag_i32(i32::MIN), u32::MAX);
    }
}
