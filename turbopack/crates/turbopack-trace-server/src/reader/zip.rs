//! Minimal reader for the first file in a zip archive.
//!
//! Traces are often shared as zip files (e.g. CI artifacts or files compressed in a file
//! manager). Only the local file headers at the start of the archive are read, so the entry is
//! streamed like the other compressed formats and no zip library is needed. Supports the
//! `stored` and `deflate` methods, which cover the zip files written by common tools. The CRC32
//! and size of the entry are checked after its data.

use std::{
    fs::File,
    io::{self, BufRead, BufReader, Read, Seek},
};

use flate2::{Crc, bufread::DeflateDecoder};

/// Signature of a zip local file header.
pub const LOCAL_FILE_HEADER_SIGNATURE: [u8; 4] = *b"PK\x03\x04";
const DATA_DESCRIPTOR_SIGNATURE: [u8; 4] = *b"PK\x07\x08";

const FLAG_ENCRYPTED: u16 = 1 << 0;
/// The CRC32 and sizes are stored in a data descriptor after the data instead of in the header.
const FLAG_DATA_DESCRIPTOR: u16 = 1 << 3;

const METHOD_STORED: u16 = 0;
const METHOD_DEFLATE: u16 = 8;

const ZIP64_EXTRA_FIELD: u16 = 0x0001;

/// The parts of a local file header that are needed to read the entry.
pub(super) struct LocalHeader {
    pub name: String,
    flags: u16,
    method: u16,
    crc32: u32,
    compressed_size: u64,
    uncompressed_size: u64,
    /// Whether the header has a zip64 extra field, which also means that a data descriptor uses
    /// 8 byte sizes.
    zip64: bool,
}

impl LocalHeader {
    fn has_data_descriptor(&self) -> bool {
        self.flags & FLAG_DATA_DESCRIPTOR != 0
    }
}

/// Reads the data of the first file in a zip archive.
pub struct EntryReader {
    data: EntryData,
    header: LocalHeader,
    crc: Crc,
    /// Number of decompressed bytes. `Crc::amount` is only 32 bits.
    size: u64,
    /// Position of the entry data in the archive, to check the compressed size.
    data_start: u64,
    /// The rest of the archive (e.g. the central directory) is never read, so the position in the
    /// file never reaches its end. Report the end of the file once the entry is fully read.
    finished: bool,
    archive_len: u64,
}

enum EntryData {
    Stored(io::Take<BufReader<File>>),
    Deflate(DeflateDecoder<BufReader<File>>),
}

impl EntryData {
    fn archive(&mut self) -> &mut BufReader<File> {
        match self {
            Self::Stored(reader) => reader.get_mut(),
            Self::Deflate(decoder) => decoder.get_mut(),
        }
    }
}

impl EntryReader {
    pub fn open(mut file: BufReader<File>) -> io::Result<Self> {
        let archive_len = file.get_ref().metadata()?.len();
        let header = open_first_file(&mut file)?;
        println!("Reading {:?} from zip archive", header.name);
        let data_start = file.stream_position()?;
        let data = match header.method {
            METHOD_STORED => EntryData::Stored(file.take(header.compressed_size)),
            _ => EntryData::Deflate(DeflateDecoder::new(file)),
        };
        Ok(Self {
            data,
            header,
            crc: Crc::new(),
            size: 0,
            data_start,
            finished: false,
            archive_len,
        })
    }

    /// Position in the archive file.
    pub fn stream_position(&mut self) -> u64 {
        if self.finished {
            return self.archive_len;
        }
        self.data.archive().stream_position().unwrap_or(0)
    }

    /// Checks the entry once all of its data has been read.
    fn verify(&mut self) -> io::Result<()> {
        // The deflate decoder only consumes the compressed data from the archive reader.
        let compressed = self.data.archive().stream_position()? - self.data_start;
        let (crc32, compressed_size, size) = if self.header.has_data_descriptor() {
            read_data_descriptor(self.data.archive(), self.header.zip64)?
        } else {
            (
                self.header.crc32,
                self.header.compressed_size,
                self.header.uncompressed_size,
            )
        };
        let name = &self.header.name;
        if compressed != compressed_size {
            return Err(corrupt(format!(
                "Zip entry {name:?} has {compressed} compressed bytes, but the archive says \
                 {compressed_size} bytes"
            )));
        }
        if self.size != size {
            return Err(corrupt(format!(
                "Zip entry {name:?} is {} bytes, but the archive says {size} bytes",
                self.size
            )));
        }
        if self.crc.sum() != crc32 {
            return Err(corrupt(format!("Zip entry {name:?} has an invalid CRC32")));
        }
        Ok(())
    }
}

impl Read for EntryReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if self.finished {
            return Ok(0);
        }
        let read = match &mut self.data {
            EntryData::Stored(reader) => reader.read(buf)?,
            EntryData::Deflate(decoder) => decoder.read(buf)?,
        };
        self.crc.update(&buf[..read]);
        self.size += read as u64;
        if read == 0 && !buf.is_empty() {
            // Like the gzip decoder, report a checksum error once and then the end of the data.
            self.finished = true;
            self.verify()?;
        }
        Ok(read)
    }
}

fn invalid_data(message: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message.into())
}

/// An error in the data of the entry. It uses the same kind as a gzip checksum error, so the data
/// that was read before is kept.
fn corrupt(message: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, message.into())
}

fn u16_at(bytes: &[u8], offset: usize) -> u16 {
    u16::from_le_bytes([bytes[offset], bytes[offset + 1]])
}

fn u32_at(bytes: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes(bytes[offset..offset + 4].try_into().unwrap())
}

fn u64_at(bytes: &[u8], offset: usize) -> u64 {
    u64::from_le_bytes(bytes[offset..offset + 8].try_into().unwrap())
}

fn skip(reader: &mut impl Read, len: u64) -> io::Result<()> {
    let skipped = io::copy(&mut reader.take(len), &mut io::sink())?;
    if skipped < len {
        return Err(io::ErrorKind::UnexpectedEof.into());
    }
    Ok(())
}

/// Reads a data descriptor: CRC32, compressed and uncompressed size.
pub(super) fn read_data_descriptor(
    reader: &mut impl Read,
    zip64: bool,
) -> io::Result<(u32, u64, u64)> {
    let mut descriptor = [0; 20];
    // The signature is optional, otherwise these are the bytes of the CRC32.
    reader.read_exact(&mut descriptor[..4])?;
    if descriptor[..4] == DATA_DESCRIPTOR_SIGNATURE {
        reader.read_exact(&mut descriptor[..4])?;
    }
    if zip64 {
        reader.read_exact(&mut descriptor[4..])?;
        Ok((
            u32_at(&descriptor, 0),
            u64_at(&descriptor, 4),
            u64_at(&descriptor, 12),
        ))
    } else {
        reader.read_exact(&mut descriptor[4..12])?;
        Ok((
            u32_at(&descriptor, 0),
            u32_at(&descriptor, 4) as u64,
            u32_at(&descriptor, 8) as u64,
        ))
    }
}

/// Reads a local file header.
fn read_local_header(reader: &mut impl BufRead) -> io::Result<LocalHeader> {
    let mut header = [0; 30];
    // Check the signature first, the record after the last entry can be shorter than a header.
    reader.read_exact(&mut header[..4])?;
    if header[..4] != LOCAL_FILE_HEADER_SIGNATURE {
        return Err(invalid_data("Zip archive contains no files"));
    }
    reader.read_exact(&mut header[4..])?;
    let mut name = vec![0; u16_at(&header, 26) as usize];
    reader.read_exact(&mut name)?;
    let mut extra = vec![0; u16_at(&header, 28) as usize];
    reader.read_exact(&mut extra)?;
    let name = String::from_utf8_lossy(&name).into_owned();
    let mut compressed_size = u32_at(&header, 18) as u64;
    let mut uncompressed_size = u32_at(&header, 22) as u64;
    let zip64 = match find_extra_field(&extra, ZIP64_EXTRA_FIELD) {
        Some(mut field) => {
            // Each size is only in the field when the header doesn't contain it, uncompressed
            // first.
            for size in [&mut uncompressed_size, &mut compressed_size] {
                if *size == u32::MAX as u64 {
                    let value = field.get(..8).ok_or_else(|| {
                        invalid_data(format!("Zip entry {name:?} has an invalid zip64 field"))
                    })?;
                    *size = u64_at(value, 0);
                    field = &field[8..];
                }
            }
            true
        }
        None => false,
    };
    Ok(LocalHeader {
        name,
        flags: u16_at(&header, 6),
        method: u16_at(&header, 8),
        crc32: u32_at(&header, 14),
        compressed_size,
        uncompressed_size,
        zip64,
    })
}

fn find_extra_field(mut extra: &[u8], id: u16) -> Option<&[u8]> {
    while extra.len() >= 4 {
        let len = u16_at(extra, 2) as usize;
        let data = extra.get(4..4 + len)?;
        if u16_at(extra, 0) == id {
            return Some(data);
        }
        extra = &extra[4 + len..];
    }
    None
}

/// Reads local file headers until the first entry that isn't a directory, and checks that its
/// data can be read. The reader is positioned at the start of the data.
pub(super) fn open_first_file(reader: &mut impl BufRead) -> io::Result<LocalHeader> {
    loop {
        let header = read_local_header(reader)?;
        let name = &header.name;
        if name.ends_with('/') {
            // Directories have no data, but can have a data descriptor. A deflated directory
            // still has an (empty) deflate stream, whose size is only known from the descriptor.
            // Only one byte is decompressed, so a directory with data can't make this
            // decompress a large amount of data.
            if header.method == METHOD_DEFLATE && header.has_data_descriptor() {
                if DeflateDecoder::new(&mut *reader).read(&mut [0])? != 0 {
                    return Err(invalid_data(format!("Zip directory {name:?} is not empty")));
                }
            } else {
                skip(reader, header.compressed_size)?;
            }
            if header.has_data_descriptor() {
                read_data_descriptor(reader, header.zip64)?;
            }
            continue;
        }
        if header.flags & FLAG_ENCRYPTED != 0 {
            return Err(invalid_data(format!("Zip entry {name:?} is encrypted")));
        }
        return match header.method {
            METHOD_DEFLATE => Ok(header),
            METHOD_STORED if header.has_data_descriptor() => Err(invalid_data(format!(
                "Zip entry {name:?} is stored without a size"
            ))),
            METHOD_STORED => Ok(header),
            method => Err(invalid_data(format!(
                "Zip entry {name:?} uses unsupported compression method {method} (only stored and \
                 deflate are supported)"
            ))),
        };
    }
}
