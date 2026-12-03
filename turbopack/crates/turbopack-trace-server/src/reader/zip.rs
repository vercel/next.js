//! Minimal reader for the first file in a zip archive.
//!
//! Traces are often shared as zip files (e.g. CI artifacts or files compressed in a file
//! manager). Only the local file headers at the start of the archive are read, so the entry is
//! streamed like the other compressed formats and no zip library is needed. Supports the
//! `stored` and `deflate` methods, which cover the zip files written by common tools.

use std::{
    fs::File,
    io::{self, BufRead, BufReader, Read, Seek},
};

use flate2::bufread::DeflateDecoder;

/// Signature of a zip local file header.
pub const LOCAL_FILE_HEADER_SIGNATURE: [u8; 4] = *b"PK\x03\x04";
const DATA_DESCRIPTOR_SIGNATURE: [u8; 4] = *b"PK\x07\x08";

const FLAG_ENCRYPTED: u16 = 1 << 0;
/// The sizes are stored in a data descriptor after the data instead of in the header.
const FLAG_DATA_DESCRIPTOR: u16 = 1 << 3;

const METHOD_STORED: u16 = 0;
const METHOD_DEFLATE: u16 = 8;

const ZIP64_EXTRA_FIELD: u16 = 0x0001;

/// How the data of the entry is stored. The reader is positioned at the start of the data.
pub(super) enum Entry {
    /// Uncompressed data of the given size.
    Stored(u64),
    /// A raw deflate stream.
    Deflate,
}

/// Reads the data of the first file in a zip archive.
pub struct EntryReader {
    data: EntryData,
    /// The rest of the archive (e.g. the central directory) is never read, so the position in the
    /// file never reaches its end. Report the end of the file once the entry is fully read.
    finished: bool,
    archive_len: u64,
}

enum EntryData {
    Stored(io::Take<BufReader<File>>),
    Deflate(DeflateDecoder<BufReader<File>>),
}

impl EntryReader {
    pub fn open(mut file: BufReader<File>) -> io::Result<Self> {
        let archive_len = file.get_ref().metadata()?.len();
        let data = match open_first_file(&mut file)? {
            Entry::Stored(size) => EntryData::Stored(file.take(size)),
            Entry::Deflate => EntryData::Deflate(DeflateDecoder::new(file)),
        };
        Ok(Self {
            data,
            finished: false,
            archive_len,
        })
    }

    /// Position in the archive file.
    pub fn stream_position(&mut self) -> u64 {
        if self.finished {
            return self.archive_len;
        }
        match &mut self.data {
            EntryData::Stored(reader) => reader.get_mut().stream_position(),
            EntryData::Deflate(decoder) => decoder.get_mut().stream_position(),
        }
        .unwrap_or(0)
    }
}

impl Read for EntryReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let read = match &mut self.data {
            EntryData::Stored(reader) => reader.read(buf)?,
            EntryData::Deflate(decoder) => decoder.read(buf)?,
        };
        if read == 0 && !buf.is_empty() {
            self.finished = true;
        }
        Ok(read)
    }
}

fn invalid_data(message: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message.into())
}

fn u16_at(bytes: &[u8], offset: usize) -> u16 {
    u16::from_le_bytes([bytes[offset], bytes[offset + 1]])
}

fn u32_at(bytes: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes(bytes[offset..offset + 4].try_into().unwrap())
}

fn skip(reader: &mut impl Read, len: u64) -> io::Result<()> {
    let skipped = io::copy(&mut reader.take(len), &mut io::sink())?;
    if skipped < len {
        return Err(io::ErrorKind::UnexpectedEof.into());
    }
    Ok(())
}

/// Reads local file headers until the first entry that isn't a directory and returns how its
/// data is stored.
pub(super) fn open_first_file(reader: &mut impl BufRead) -> io::Result<Entry> {
    loop {
        let mut header = [0; 30];
        // Check the signature first, the record after the last entry can be shorter than a header.
        reader.read_exact(&mut header[..4])?;
        if header[..4] != LOCAL_FILE_HEADER_SIGNATURE {
            return Err(invalid_data("Zip archive contains no files"));
        }
        reader.read_exact(&mut header[4..])?;
        let flags = u16_at(&header, 6);
        let method = u16_at(&header, 8);
        let compressed_size = u32_at(&header, 18);
        let uncompressed_size = u32_at(&header, 22);
        let mut name = vec![0; u16_at(&header, 26) as usize];
        reader.read_exact(&mut name)?;
        let mut extra = vec![0; u16_at(&header, 28) as usize];
        reader.read_exact(&mut extra)?;
        let name = String::from_utf8_lossy(&name);

        if name.ends_with('/') {
            // Directories have no data, only a data descriptor if the flag is set.
            skip(reader, compressed_size as u64)?;
            if flags & FLAG_DATA_DESCRIPTOR != 0 {
                // crc32, compressed and uncompressed size, optionally after a signature
                let has_signature = reader.fill_buf()?.starts_with(&DATA_DESCRIPTOR_SIGNATURE);
                skip(reader, if has_signature { 16 } else { 12 })?;
            }
            continue;
        }

        if flags & FLAG_ENCRYPTED != 0 {
            return Err(invalid_data(format!("Zip entry {name:?} is encrypted")));
        }
        println!("Reading {name:?} from zip archive");
        return match method {
            METHOD_DEFLATE => Ok(Entry::Deflate),
            METHOD_STORED if flags & FLAG_DATA_DESCRIPTOR != 0 => Err(invalid_data(format!(
                "Zip entry {name:?} is stored without a size"
            ))),
            METHOD_STORED if compressed_size != u32::MAX => {
                Ok(Entry::Stored(compressed_size as u64))
            }
            METHOD_STORED => zip64_compressed_size(&extra, uncompressed_size)
                .map(Entry::Stored)
                .ok_or_else(|| invalid_data(format!("Zip entry {name:?} has an invalid size"))),
            _ => Err(invalid_data(format!(
                "Zip entry {name:?} uses unsupported compression method {method} (only stored and \
                 deflate are supported)"
            ))),
        };
    }
}

/// Reads the compressed size from the zip64 extra field. It follows the uncompressed size, which
/// is only present when the header doesn't contain it.
fn zip64_compressed_size(mut extra: &[u8], uncompressed_size: u32) -> Option<u64> {
    while extra.len() >= 4 {
        let id = u16_at(extra, 0);
        let len = u16_at(extra, 2) as usize;
        let data = extra.get(4..4 + len)?;
        if id == ZIP64_EXTRA_FIELD {
            let offset = if uncompressed_size == u32::MAX { 8 } else { 0 };
            return Some(u64::from_le_bytes(
                data.get(offset..offset + 8)?.try_into().ok()?,
            ));
        }
        extra = &extra[4 + len..];
    }
    None
}
