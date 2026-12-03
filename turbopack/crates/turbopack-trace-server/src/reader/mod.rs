mod heaptrack;
mod nextjs;
mod threaded;
pub(crate) mod turbopack;
mod zip;

use std::{
    any::Any,
    env,
    fs::{self, File, Metadata},
    io::{self, BufReader, Read, Seek, SeekFrom, Write},
    ops::ControlFlow,
    path::{Path, PathBuf},
    sync::Arc,
    thread::{self, JoinHandle},
    time::{Duration, Instant, SystemTime},
};

use anyhow::Result;
use flate2::bufread::GzDecoder;
use lzma_rust2::XzReader;
use turbopack_trace_utils::tracing::{TRACE_HEADER, TRACE_HEADER_PREFIX, check_trace_header};

use crate::{
    reader::{heaptrack::HeaptrackFormat, nextjs::NextJsFormat, turbopack::TurbopackFormat},
    store_container::StoreContainer,
};

/// How much data is handed to the trace format at once. The format does some work per batch
/// (e.g. invalidating cached span data), so batches shouldn't be tiny, but large batches parse
/// noticeably slower (1 MB batches loaded traces ~1.3-1.6x faster than 64 MB batches).
const BATCH_SIZE: usize = 1024 * 1024;

const MIN_INITIAL_REPORT_SIZE: u64 = 100 * 1024 * 1024;

#[derive(Debug, PartialEq, Eq)]
enum FormatKind {
    Turbopack,
    NextJs,
    Heaptrack,
}

const NEXT_JS_PREFIX: &[u8] = b"[{\"name\"";
const HEAPTRACK_PREFIX: &[u8] = b"v ";

/// Detects the format of a trace file from its (decompressed) start. Returns `None` when more
/// data is needed to decide.
fn detect_format(buffer: &[u8]) -> Result<Option<FormatKind>> {
    let could_be = |prefix: &[u8]| {
        let len = buffer.len().min(prefix.len());
        buffer[..len] == prefix[..len]
    };
    if could_be(TRACE_HEADER_PREFIX) {
        if buffer.len() < TRACE_HEADER.len() {
            return Ok(None);
        }
        check_trace_header(buffer)?;
        return Ok(Some(FormatKind::Turbopack));
    }
    if could_be(NEXT_JS_PREFIX) {
        return Ok((buffer.len() >= NEXT_JS_PREFIX.len()).then_some(FormatKind::NextJs));
    }
    if could_be(HEAPTRACK_PREFIX) {
        return Ok((buffer.len() >= HEAPTRACK_PREFIX.len()).then_some(FormatKind::Heaptrack));
    }
    anyhow::bail!(
        "Unknown trace file format (expected a {} header, a Next.js trace or a heaptrack file)",
        String::from_utf8_lossy(TRACE_HEADER)
    );
}

pub(crate) trait TraceFormat {
    type Reused: Default;
    /// Create the initial reused buffer. Override to pre-allocate capacity.
    fn create_reused() -> Self::Reused {
        Self::Reused::default()
    }
    fn read(&mut self, buffer: &[u8], reuse: &mut Self::Reused) -> Result<usize>;
    fn stats(&self) -> String {
        String::new()
    }
}

type ErasedReused = Box<dyn Any>;

struct ErasedTraceFormat(Box<dyn ObjectSafeTraceFormat>);

trait ObjectSafeTraceFormat {
    fn create_reused(&self) -> ErasedReused;
    fn read(&mut self, buffer: &[u8], reuse: &mut ErasedReused) -> Result<usize>;
    fn stats(&self) -> String;
}

impl<T: TraceFormat> ObjectSafeTraceFormat for T
where
    T::Reused: 'static,
{
    fn create_reused(&self) -> ErasedReused {
        Box::new(T::create_reused())
    }

    fn read(&mut self, buffer: &[u8], reuse: &mut ErasedReused) -> Result<usize> {
        let reuse = reuse.downcast_mut().expect("Type of reuse is invalid");
        TraceFormat::read(self, buffer, reuse)
    }

    fn stats(&self) -> String {
        TraceFormat::stats(self)
    }
}

impl ObjectSafeTraceFormat for ErasedTraceFormat {
    fn create_reused(&self) -> ErasedReused {
        self.0.create_reused()
    }

    fn read(&mut self, buffer: &[u8], reuse: &mut ErasedReused) -> Result<usize> {
        self.0.read(buffer, reuse)
    }

    fn stats(&self) -> String {
        self.0.stats()
    }
}

#[derive(Default)]
enum TraceFile {
    Raw(BufReader<File>),
    /// A zstd, gzip, xz or zip compressed file, decompressed on a background thread.
    Compressed {
        decoder: threaded::ThreadedDecoder,
        /// Handle to the compressed file, used for size queries.
        file: File,
    },
    #[default]
    Unloaded,
}

impl TraceFile {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        match self {
            Self::Raw(file) => file.read(buffer),
            Self::Compressed { decoder, .. } => decoder.read(buffer),
            Self::Unloaded => unreachable!(),
        }
    }

    /// Position in the file on disk. For compressed files this is the position in the compressed
    /// data, which can be slightly ahead of the data returned by `read`.
    fn stream_position(&mut self) -> io::Result<u64> {
        match self {
            Self::Raw(file) => file.stream_position(),
            Self::Compressed { decoder, .. } => Ok(decoder.stream_position()),
            Self::Unloaded => unreachable!(),
        }
    }

    /// Metadata of the opened file on disk.
    fn metadata(&self) -> io::Result<Metadata> {
        match self {
            Self::Raw(file) => file.get_ref().metadata(),
            Self::Compressed { file, .. } => file.metadata(),
            Self::Unloaded => unreachable!(),
        }
    }

    /// Size of the opened file on disk.
    fn size(&mut self) -> io::Result<u64> {
        match self {
            Self::Raw(file) => file.get_ref().metadata().map(|m| m.len()),
            Self::Compressed { file, .. } => file.metadata().map(|m| m.len()),
            Self::Unloaded => unreachable!(),
        }
    }
}

/// Identifies one version of the trace file on disk, to notice when it is written to, truncated or
/// replaced. Only uses metadata, so a rewrite that keeps all of these the same isn't noticed.
#[derive(Debug, PartialEq, Eq)]
struct FileVersion {
    len: u64,
    modified: Option<SystemTime>,
    created: Option<SystemTime>,
    /// Device and inode, which identify the file itself on unix.
    #[cfg(unix)]
    file_id: (u64, u64),
}

impl FileVersion {
    fn from_metadata(metadata: &Metadata) -> Self {
        Self {
            len: metadata.len(),
            modified: metadata.modified().ok(),
            created: metadata.created().ok(),
            #[cfg(unix)]
            file_id: {
                use std::os::unix::fs::MetadataExt;
                (metadata.dev(), metadata.ino())
            },
        }
    }

    fn of_path(path: &Path) -> Option<Self> {
        fs::metadata(path)
            .ok()
            .map(|metadata| Self::from_metadata(&metadata))
    }
}

pub struct TraceReader {
    store: Arc<StoreContainer>,
    path: PathBuf,
}

impl TraceReader {
    pub fn spawn(store: Arc<StoreContainer>, path: PathBuf) -> JoinHandle<()> {
        let mut reader = Self { store, path };
        std::thread::spawn(move || reader.run())
    }

    pub fn run(&mut self) {
        // Failures are retried every 500ms, so only report when the error changes
        let mut last_open_error = None;
        let mut last_read_error = None;
        loop {
            match File::open(&self.path) {
                Ok(file) => {
                    last_open_error = None;
                    match self.try_read(file) {
                        Ok(()) => last_read_error = None,
                        Err(err) => {
                            if last_read_error != Some(err.kind()) {
                                println!(
                                    "Unable to read trace file at {:?}: {err}, waiting...",
                                    self.path
                                );
                                last_read_error = Some(err.kind());
                            }
                        }
                    }
                }
                Err(err) => {
                    if last_open_error != Some(err.kind()) {
                        println!(
                            "Unable to open trace file at {:?}: {err}, waiting...",
                            self.path
                        );
                        last_open_error = Some(err.kind());
                    }
                }
            }
            thread::sleep(Duration::from_millis(500));
        }
    }

    fn trace_file_from_file(&self, file: File) -> io::Result<TraceFile> {
        let path = &self.path.to_string_lossy();
        let mut file = BufReader::with_capacity(
            // zstd max block size (1 << 17) + block header (3) + magic bytes (4)
            (1 << 17) + 7,
            file,
        );
        let magic_bytes = file.peek(6)?;
        let is_zstd = path.ends_with(".zst") || magic_bytes.starts_with(&[0x28, 0xb5, 0x2f, 0xfd]);
        let is_gz = path.ends_with(".gz") || magic_bytes.starts_with(&[0x1f, 0x8b]);
        let is_xz = path.ends_with(".xz") || magic_bytes == [0xfd, b'7', b'z', b'X', b'Z', 0x00];
        let is_zip =
            path.ends_with(".zip") || magic_bytes.starts_with(&zip::LOCAL_FILE_HEADER_SIGNATURE);
        if !is_zstd && !is_gz && !is_xz && !is_zip {
            return Ok(TraceFile::Raw(file));
        }
        // Keep a handle to the compressed file for size queries, since the decoder (and the
        // file it reads from) moves to the decompression thread.
        let size_handle = file.get_ref().try_clone()?;
        let decoder = if is_zip {
            threaded::ThreadedDecoder::new(
                zip::EntryReader::open(file)?,
                BATCH_SIZE,
                zip::EntryReader::stream_position,
            )
        } else if is_zstd {
            threaded::ThreadedDecoder::new(
                zstd::Decoder::with_buffer(file)?,
                BATCH_SIZE,
                |decoder: &mut zstd::Decoder<'static, BufReader<File>>| {
                    decoder.get_mut().stream_position().unwrap_or(0)
                },
            )
        } else if is_xz {
            threaded::ThreadedDecoder::new(
                // Allow concatenated streams, e.g. as written by parallel compressors.
                XzReader::new(file, true),
                BATCH_SIZE,
                |decoder: &mut XzReader<BufReader<File>>| {
                    decoder.inner_mut().stream_position().unwrap_or(0)
                },
            )
        } else {
            threaded::ThreadedDecoder::new(
                GzDecoder::new(file),
                BATCH_SIZE,
                |decoder: &mut GzDecoder<BufReader<File>>| {
                    decoder.get_mut().stream_position().unwrap_or(0)
                },
            )
        };
        Ok(TraceFile::Compressed {
            decoder,
            file: size_handle,
        })
    }

    /// Reads the trace file until it is replaced or removed. Returns an error if the file couldn't
    /// be read.
    fn try_read(&mut self, mut file: File) -> io::Result<()> {
        println!("Trace file opened");
        let stop_at = env::var("STOP_AT")
            .unwrap_or_default()
            .parse()
            .map_or(u64::MAX, |v: u64| v * 1024 * 1024);
        if stop_at != u64::MAX {
            println!("Will stop reading file at {} MB", stop_at / 1024 / 1024)
        }

        {
            let mut store = self.store.write();
            store.reset();
        }

        let mut format: Option<(ErasedTraceFormat, ErasedReused)> = None;

        let mut current_read = 0;
        let mut initial_read = file
            .seek(SeekFrom::End(0))
            .ok()
            .map(|total| (total, Instant::now()));
        file.seek(SeekFrom::Start(0))?;
        let mut file = self.trace_file_from_file(file)?;

        let mut buffer = Vec::new();
        let mut index = 0;

        let mut chunk = vec![0; BATCH_SIZE];
        loop {
            match file.read(&mut chunk) {
                Ok(bytes_read) => {
                    if bytes_read == 0 {
                        self.store.write().optimize();
                        if self
                            .wait_for_more_data(
                                &mut file,
                                &mut initial_read,
                                format.as_ref().map(|(f, _)| f),
                            )
                            .is_break()
                        {
                            return Ok(());
                        }
                    } else {
                        // If we have partially consumed some data, and we are at buffer capacity,
                        // remove the consumed data to make more space.
                        if index > 0 && buffer.len() + bytes_read > buffer.capacity() {
                            buffer.splice(..index, std::iter::empty());
                            index = 0;
                        }
                        buffer.extend_from_slice(&chunk[..bytes_read]);
                        if format.is_none() {
                            let kind = match detect_format(&buffer) {
                                Ok(Some(kind)) => kind,
                                // Not enough data yet
                                Ok(None) => continue,
                                Err(err) => {
                                    println!("Trace file error: {err:?}");
                                    self.wait_for_file_change(&file);
                                    return Ok(());
                                }
                            };
                            let erased_format = match kind {
                                FormatKind::Turbopack => {
                                    index = TRACE_HEADER.len();
                                    ErasedTraceFormat(Box::new(TurbopackFormat::new(
                                        self.store.clone(),
                                    )))
                                }
                                FormatKind::NextJs => ErasedTraceFormat(Box::new(
                                    NextJsFormat::new(self.store.clone()),
                                )),
                                FormatKind::Heaptrack => ErasedTraceFormat(Box::new(
                                    HeaptrackFormat::new(self.store.clone()),
                                )),
                            };
                            let reuse = erased_format.create_reused();
                            format = Some((erased_format, reuse));
                        }
                        if let Some((format, reuse)) = &mut format {
                            match format.read(&buffer[index..], reuse) {
                                Ok(bytes_read) => {
                                    index += bytes_read;
                                }
                                Err(err) => {
                                    println!("Trace file error: {err:?}");
                                    self.wait_for_file_change(&file);
                                    return Ok(());
                                }
                            }
                            if self.store.want_to_read() {
                                thread::yield_now();
                            }
                            current_read += bytes_read as u64;
                            if let Some((total, start)) = &mut initial_read {
                                let pos = file.stream_position().unwrap_or(current_read);
                                if pos > *total {
                                    *total = file.size().unwrap_or(pos);
                                }
                                *total = (*total).max(pos);
                                let total_bytes = *total;
                                let percentage = pos * 100 / total_bytes;
                                let read = pos / (1024 * 1024);
                                let uncompressed = current_read / (1024 * 1024);
                                let total = total_bytes / (1024 * 1024);
                                let elapsed_ms = start.elapsed().as_millis() as u64;
                                let stats = format.stats();
                                let rate_mbs = read * 1000 / (elapsed_ms + 1);
                                let mut line = format!(
                                    "{percentage}% read ({read}/{total} MB, {rate_mbs} MB/s)"
                                );
                                // Estimate remaining time by linearly extrapolating the
                                // elapsed time over the bytes still to be read.
                                if pos > 0 && pos < total_bytes {
                                    let eta_s = elapsed_ms * (total_bytes - pos) / pos / 1000;
                                    line += &format!(", ETA {eta_s}s");
                                }
                                if uncompressed != read {
                                    line += &format!(" ({uncompressed} MB uncompressed)");
                                }
                                if !stats.is_empty() {
                                    line += &format!(" - {stats}");
                                }

                                // `\r` returns to the start of the line and `\x1b[2K` erases
                                // it, so a shorter update doesn't leave behind characters from
                                // a longer previous one.
                                print!("\r\x1b[2K{line}");
                                let _ = io::stdout().flush();
                            }
                            if current_read >= stop_at {
                                println!(
                                    "Stopped reading file as requested by STOP_AT env var. \
                                     Waiting for new file..."
                                );
                                self.wait_for_new_file(&mut file);
                                return Ok(());
                            }
                        }
                    }
                }
                Err(err) => {
                    if err.kind() == io::ErrorKind::UnexpectedEof
                        || err.kind() == io::ErrorKind::InvalidInput
                    {
                        // Corrupt compressed data, e.g. a checksum error. Keep the data that was
                        // read before it.
                        if err.kind() == io::ErrorKind::InvalidInput {
                            println!("\nTrace file error: {err}");
                        }
                        self.store.write().optimize();
                        if self
                            .wait_for_more_data(
                                &mut file,
                                &mut initial_read,
                                format.as_ref().map(|(f, _)| f),
                            )
                            .is_break()
                        {
                            return Ok(());
                        }
                    } else {
                        // Error reading file, maybe it was removed
                        return Err(err);
                    }
                }
            }
        }
    }

    /// Waits until the file has more data ([`ControlFlow::Continue`]) or was replaced or removed
    /// ([`ControlFlow::Break`]).
    fn wait_for_more_data(
        &mut self,
        file: &mut TraceFile,
        initial_read: &mut Option<(u64, Instant)>,
        format: Option<&ErasedTraceFormat>,
    ) -> ControlFlow<()> {
        let Ok(pos) = file.stream_position() else {
            return ControlFlow::Break(());
        };
        if let Some((total, start)) = initial_read.take() {
            // Erase the in-place progress line (printed with a leading `\r` and
            // no newline); it's no longer useful once the read is complete.
            print!("\r\x1b[2K");
            let stats = format.map(|format| format.stats()).unwrap_or_default();
            if total > MIN_INITIAL_REPORT_SIZE {
                let elapsed = (start.elapsed().as_millis() / 100) as f32 / 10.0;
                print!(
                    "Initial read completed ({} MB, {elapsed}s)",
                    total / (1024 * 1024),
                );
                if !stats.is_empty() {
                    print!(" - {stats}");
                }
                println!();
            } else if !stats.is_empty() {
                println!("{stats}");
            }
        }
        loop {
            // No more data to read, sleep for a while to wait for more data
            thread::sleep(Duration::from_millis(100));
            let Ok(mut real_file) = File::open(&self.path) else {
                return ControlFlow::Break(());
            };
            let Ok(end) = real_file.seek(SeekFrom::End(0)) else {
                return ControlFlow::Break(());
            };
            if end < pos {
                // new file
                return ControlFlow::Break(());
            } else if end != pos {
                // file has more data
                return ControlFlow::Continue(());
            }
        }
    }

    /// Waits until the file at the trace path differs from `file`, which was rejected with a
    /// format error, so the same error isn't reported again and again. Only checks metadata, at
    /// most once per second. Also returns when the file is removed.
    fn wait_for_file_change(&self, file: &TraceFile) {
        println!("Waiting for the trace file to change...");
        let version = file
            .metadata()
            .ok()
            .map(|metadata| FileVersion::from_metadata(&metadata));
        wait_for_file_version_change(&self.path, version.as_ref(), Duration::from_secs(1));
    }

    fn wait_for_new_file(&self, file: &mut TraceFile) {
        let Ok(pos) = file.stream_position() else {
            return;
        };
        loop {
            thread::sleep(Duration::from_millis(1000));
            let Ok(end) = file.size() else {
                return;
            };
            if end < pos {
                return;
            }
        }
    }
}

/// Polls the metadata of `path` every `interval` until it no longer matches `version`, or the file
/// is removed.
fn wait_for_file_version_change(path: &Path, version: Option<&FileVersion>, interval: Duration) {
    loop {
        thread::sleep(interval);
        match FileVersion::of_path(path) {
            Some(current) if Some(&current) == version => {}
            _ => return,
        }
    }
}

#[cfg(test)]
mod tests {
    use std::{borrow::Cow, io::Write, time::Duration};

    use turbopack_trace_utils::tracing::{TimestampEncoder, TraceRow};

    use super::*;

    const TIMEOUT: Duration = Duration::from_secs(30);

    /// Serialized rows for `count` child spans of a root span, plus the root span itself. Like a
    /// buffer of the trace writer, the timestamps are delta encoded after a
    /// [`TraceRow::TimestampBase`].
    fn span_rows(first_id: u64, count: u64) -> Vec<u8> {
        let mut bytes = Vec::new();
        let mut encoder = TimestampEncoder::default();
        let mut push = |row: TraceRow<'_, u64>| {
            let (base, row) = encoder.encode_row(row);
            if let Some(base) = base {
                bytes.extend(postcard::to_stdvec(&base).unwrap());
            }
            bytes.extend(postcard::to_stdvec(&row).unwrap());
        };
        for id in first_id..first_id + count {
            let ts = id;
            push(TraceRow::Start {
                ts,
                id,
                parent: (id != 1).then_some(1),
                name: Cow::Borrowed("span"),
                target: Cow::Borrowed("test"),
                values: Vec::new(),
            });
            push(TraceRow::Enter {
                ts,
                id,
                thread_id: 1,
                allocations: None,
            });
            push(TraceRow::Exit {
                ts: ts + 1,
                id,
                thread_id: 1,
                allocations: None,
            });
            if id != 1 {
                push(TraceRow::End { ts: ts + 1, id });
            }
        }
        bytes
    }

    fn trace(spans: u64) -> Vec<u8> {
        let mut bytes = TRACE_HEADER.to_vec();
        bytes.extend(span_rows(1, spans));
        bytes
    }

    fn gzip(data: &[u8]) -> Vec<u8> {
        let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        encoder.write_all(data).unwrap();
        encoder.finish().unwrap()
    }

    fn zstd(data: &[u8]) -> Vec<u8> {
        zstd::encode_all(data, 3).unwrap()
    }

    fn xz(data: &[u8]) -> Vec<u8> {
        let mut encoder =
            lzma_rust2::XzWriter::new(Vec::new(), lzma_rust2::XzOptions::with_preset(1)).unwrap();
        encoder.write_all(data).unwrap();
        encoder.finish().unwrap()
    }

    const ZIP_FLAG_DATA_DESCRIPTOR: u16 = 1 << 3;

    fn crc32(data: &[u8]) -> u32 {
        let mut crc = flate2::Crc::new();
        crc.update(data);
        crc.sum()
    }

    fn deflate(data: &[u8]) -> Vec<u8> {
        let mut encoder =
            flate2::write::DeflateEncoder::new(Vec::new(), flate2::Compression::fast());
        encoder.write_all(data).unwrap();
        encoder.finish().unwrap()
    }

    /// A zip local file header. The sizes are (compressed, uncompressed).
    fn zip_header(
        name: &str,
        method: u16,
        flags: u16,
        crc32: u32,
        sizes: (u32, u32),
        extra: &[u8],
    ) -> Vec<u8> {
        let mut bytes = b"PK\x03\x04".to_vec();
        bytes.extend(20u16.to_le_bytes()); // version needed
        bytes.extend(flags.to_le_bytes());
        bytes.extend(method.to_le_bytes());
        bytes.extend([0; 4]); // time, date
        bytes.extend(crc32.to_le_bytes());
        bytes.extend(sizes.0.to_le_bytes());
        bytes.extend(sizes.1.to_le_bytes());
        bytes.extend((name.len() as u16).to_le_bytes());
        bytes.extend((extra.len() as u16).to_le_bytes());
        bytes.extend(name.as_bytes());
        bytes.extend(extra);
        bytes
    }

    /// A data descriptor with a signature: CRC32, compressed and uncompressed size.
    fn zip_descriptor(crc32: u32, compressed: u64, uncompressed: u64, zip64: bool) -> Vec<u8> {
        let mut bytes = b"PK\x07\x08".to_vec();
        bytes.extend(crc32.to_le_bytes());
        if zip64 {
            bytes.extend(compressed.to_le_bytes());
            bytes.extend(uncompressed.to_le_bytes());
        } else {
            bytes.extend((compressed as u32).to_le_bytes());
            bytes.extend((uncompressed as u32).to_le_bytes());
        }
        bytes
    }

    /// A zip64 extra field with both sizes, for a header whose sizes are `u32::MAX`.
    fn zip64_extra(compressed: u64, uncompressed: u64) -> Vec<u8> {
        let mut extra = vec![0x01, 0x00, 16, 0];
        extra.extend(uncompressed.to_le_bytes());
        extra.extend(compressed.to_le_bytes());
        extra
    }

    /// What follows the entries in an archive; must not be read as trace data.
    const ZIP_CENTRAL_DIRECTORY: &[u8] = b"PK\x01\x02 central directory PK\x05\x06";

    /// A deflated file in a deflated directory with the sizes in data descriptors, as written
    /// when streaming an archive.
    fn zip_deflate(data: &[u8]) -> Vec<u8> {
        let flags = ZIP_FLAG_DATA_DESCRIPTOR;
        let compressed = deflate(data);
        let empty = deflate(b"");
        let mut bytes = zip_header("traces/", 8, flags, 0, (0, 0), &[]);
        bytes.extend(&empty);
        bytes.extend(zip_descriptor(crc32(b""), empty.len() as u64, 0, false));
        bytes.extend(zip_header("traces/trace", 8, flags, 0, (0, 0), &[]));
        bytes.extend(&compressed);
        let (compressed, uncompressed) = (compressed.len() as u64, data.len() as u64);
        bytes.extend(zip_descriptor(crc32(data), compressed, uncompressed, false));
        bytes.extend(ZIP_CENTRAL_DIRECTORY);
        bytes
    }

    /// Like [`zip_deflate`], with zip64 extra fields and data descriptors.
    fn zip64_deflate(data: &[u8]) -> Vec<u8> {
        let flags = ZIP_FLAG_DATA_DESCRIPTOR;
        let compressed = deflate(data);
        let max = (u32::MAX, u32::MAX);
        let mut bytes = zip_header("traces/", 0, flags, 0, max, &zip64_extra(0, 0));
        bytes.extend(zip_descriptor(0, 0, 0, true));
        bytes.extend(zip_header(
            "traces/trace",
            8,
            flags,
            0,
            max,
            &zip64_extra(0, 0),
        ));
        bytes.extend(&compressed);
        let (compressed, uncompressed) = (compressed.len() as u64, data.len() as u64);
        bytes.extend(zip_descriptor(crc32(data), compressed, uncompressed, true));
        bytes.extend(ZIP_CENTRAL_DIRECTORY);
        bytes
    }

    fn zip_stored(data: &[u8]) -> Vec<u8> {
        let size = data.len() as u32;
        let mut bytes = zip_header("trace", 0, 0, crc32(data), (size, size), &[]);
        bytes.extend(data);
        bytes.extend(ZIP_CENTRAL_DIRECTORY);
        bytes
    }

    /// A stored file whose sizes are in the zip64 extra field.
    fn zip64_stored(data: &[u8]) -> Vec<u8> {
        let size = data.len() as u64;
        let extra = zip64_extra(size, size);
        let max = (u32::MAX, u32::MAX);
        let mut bytes = zip_header("trace", 0, 0, crc32(data), max, &extra);
        bytes.extend(data);
        bytes.extend(ZIP_CENTRAL_DIRECTORY);
        bytes
    }

    /// Reads the first file of a zip archive until the end or an error.
    fn read_zip_entry(name: &str, archive: &[u8]) -> (Vec<u8>, io::Result<()>) {
        let path = env::temp_dir().join(format!("trace-server-zip-{}-{name}", std::process::id()));
        std::fs::write(&path, archive).unwrap();
        let mut reader =
            zip::EntryReader::open(BufReader::new(File::open(&path).unwrap())).unwrap();
        let mut data = Vec::new();
        let result = reader.read_to_end(&mut data).map(|_| ());
        // The error is reported once, followed by the end of the data.
        assert_eq!(reader.read(&mut [0; 16]).unwrap(), 0);
        std::fs::remove_file(&path).unwrap();
        (data, result)
    }

    /// Reads one trace file with a [`TraceReader`] on a background thread, like the server
    /// does, but only for a single [`TraceReader::try_read`] pass. Dropping it deletes the file,
    /// which makes the reader stop waiting for more data, and joins the reader thread.
    struct ReaderFixture {
        dir: PathBuf,
        path: PathBuf,
        store: Arc<StoreContainer>,
        thread: Option<JoinHandle<io::Result<()>>>,
    }

    impl ReaderFixture {
        fn new(name: &str, data: &[u8]) -> Self {
            let dir =
                env::temp_dir().join(format!("trace-server-test-{}-{name}", std::process::id()));
            std::fs::create_dir_all(&dir).unwrap();
            let path = dir.join(name);
            std::fs::write(&path, data).unwrap();
            let store = Arc::new(StoreContainer::new());
            let mut reader = TraceReader {
                store: store.clone(),
                path: path.clone(),
            };
            let file = File::open(&path).unwrap();
            let thread = thread::spawn(move || reader.try_read(file));
            Self {
                dir,
                path,
                store,
                thread: Some(thread),
            }
        }

        fn is_finished(&self) -> bool {
            self.thread
                .as_ref()
                .is_none_or(|thread| thread.is_finished())
        }

        /// Waits for the current [`TraceReader::try_read`] pass to return, then starts the next
        /// one on the same file, like [`TraceReader::run`] does.
        fn restart_after_return(&mut self) {
            let start = Instant::now();
            while !self.is_finished() {
                assert!(start.elapsed() < TIMEOUT, "reader did not return");
                thread::sleep(Duration::from_millis(20));
            }
            self.thread.take().unwrap().join().unwrap().unwrap();
            let mut reader = TraceReader {
                store: self.store.clone(),
                path: self.path.clone(),
            };
            let file = File::open(&self.path).unwrap();
            self.thread = Some(thread::spawn(move || reader.try_read(file)));
        }

        fn append(&self, data: &[u8]) {
            std::fs::OpenOptions::new()
                .append(true)
                .open(&self.path)
                .unwrap()
                .write_all(data)
                .unwrap();
        }

        fn span_count(&self) -> usize {
            // Excluding the store's synthetic root span.
            self.store.read().spans.len() - 1
        }

        fn wait_for_span_count(&self, expected: usize) {
            let start = Instant::now();
            while self.span_count() != expected {
                assert!(
                    start.elapsed() < TIMEOUT,
                    "expected {expected} spans, got {}",
                    self.span_count()
                );
                thread::sleep(Duration::from_millis(20));
            }
        }
    }

    impl Drop for ReaderFixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.path);
            if let Some(thread) = self.thread.take() {
                let result = thread.join();
                if !thread::panicking() {
                    result
                        .expect("reader thread panicked")
                        .expect("reader failed");
                }
            }
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    #[test]
    fn loads_raw_and_compressed_identically() {
        // Multiple batches worth of data.
        let spans = 100_000;
        let raw = trace(spans);
        assert!(raw.len() > 2 * BATCH_SIZE);
        for (name, data) in [
            ("identical.trace", raw.clone()),
            ("identical.trace.zst", zstd(&raw)),
            ("identical.trace.gz", gzip(&raw)),
            ("identical.trace.xz", xz(&raw)),
            // Detected by magic bytes, without a file extension.
            ("identical-xz.trace", xz(&raw)),
            ("identical.trace.zip", zip_deflate(&raw)),
            ("identical-zip.trace", zip_stored(&raw)),
            ("identical-zip64.trace.zip", zip64_stored(&raw)),
            ("identical-zip64-deflate.trace.zip", zip64_deflate(&raw)),
        ] {
            let reader = ReaderFixture::new(name, &data);
            reader.wait_for_span_count(spans as usize);
        }
    }

    #[test]
    fn loads_concatenated_xz_streams() {
        // Parallel compressors and `cat a.xz b.xz` produce multiple xz streams in one file.
        let mut data = xz(&trace(50_000));
        data.extend(xz(&span_rows(50_001, 50_000)));
        let reader = ReaderFixture::new("concatenated.trace.xz", &data);
        reader.wait_for_span_count(100_000);
    }

    #[test]
    fn raw_live_tail_picks_up_appended_data() {
        let reader = ReaderFixture::new("live.trace", &trace(1_000));
        reader.wait_for_span_count(1_000);
        reader.append(&span_rows(1_001, 500));
        reader.wait_for_span_count(1_500);
    }

    #[test]
    fn truncated_compressed_loads_prefix() {
        let raw = trace(100_000);
        for (name, mut data) in [
            ("truncated.trace.zst", zstd(&raw)),
            ("truncated.trace.gz", gzip(&raw)),
            ("truncated.trace.xz", xz(&raw)),
            ("truncated.trace.zip", zip_deflate(&raw)),
        ] {
            data.truncate(data.len() / 2);
            let reader = ReaderFixture::new(name, &data);
            let start = Instant::now();
            while reader.span_count() < 10_000 {
                assert!(start.elapsed() < TIMEOUT, "{name}: prefix was not loaded");
                thread::sleep(Duration::from_millis(20));
            }
            assert!(
                reader.span_count() < 100_000,
                "{name}: loaded more than the prefix"
            );
        }
    }

    /// A file that is rejected with a format error is not read again until it changes, so the
    /// error isn't repeated twice a second. Replacing it with a valid trace loads that trace.
    #[test]
    fn waits_for_change_after_format_error() {
        for (name, data) in [
            // Unsupported version (header detection error)
            ("old-version.trace", b"TRACEv0\x00\x01\x02".to_vec()),
            // Corrupt data after a valid header (decode error)
            ("corrupt.trace", [TRACE_HEADER, &[0xff; 12]].concat()),
        ] {
            let mut reader = ReaderFixture::new(name, &data);
            // Previously, `try_read` returned right away and `run` read the file again after
            // 500 ms. Several of those retry intervals pass here without the file changing.
            thread::sleep(Duration::from_millis(2_500));
            assert!(
                !reader.is_finished(),
                "{name}: reader returned without the file changing"
            );
            std::fs::write(&reader.path, trace(1_000)).unwrap();
            reader.restart_after_return();
            reader.wait_for_span_count(1_000);
        }
    }

    /// Each kind of change to a rejected file ends the wait: a different size, a rewrite with the
    /// same size (new modification time), a replacement by another file, and removal.
    #[test]
    fn file_version_detects_changes() {
        let dir = env::temp_dir().join(format!("trace-server-test-{}-version", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("version.trace");
        let version = |path: &Path| FileVersion::of_path(path).unwrap();
        let modified_at = |path: &Path, time: SystemTime| {
            File::options()
                .write(true)
                .open(path)
                .unwrap()
                .set_modified(time)
                .unwrap();
        };
        let time = SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000);

        fs::write(&path, b"aaaa").unwrap();
        modified_at(&path, time);
        let original = version(&path);
        assert_eq!(version(&path), original, "unchanged file");

        fs::write(&path, b"aaaaa").unwrap();
        modified_at(&path, time);
        assert_ne!(version(&path), original, "different size");

        fs::write(&path, b"bbbb").unwrap();
        modified_at(&path, time + Duration::from_secs(1));
        assert_ne!(version(&path), original, "same size, rewritten");

        fs::write(&path, b"aaaa").unwrap();
        modified_at(&path, time);
        let before_replace = version(&path);
        let replacement = dir.join("replacement.trace");
        fs::write(&replacement, b"aaaa").unwrap();
        modified_at(&replacement, time);
        fs::rename(&replacement, &path).unwrap();
        // Same size and modification time, but on unix another inode.
        #[cfg(unix)]
        assert_ne!(version(&path), before_replace, "replaced file");
        #[cfg(not(unix))]
        let _ = before_replace;

        // Waiting returns once the file is removed.
        let waiting_for = version(&path);
        let wait_path = path.clone();
        let waiter = thread::spawn(move || {
            wait_for_file_version_change(&wait_path, Some(&waiting_for), Duration::from_millis(20))
        });
        thread::sleep(Duration::from_millis(200));
        assert!(!waiter.is_finished(), "returned for an unchanged file");
        fs::remove_file(&path).unwrap();
        let start = Instant::now();
        while !waiter.is_finished() {
            assert!(start.elapsed() < TIMEOUT, "did not return after removal");
            thread::sleep(Duration::from_millis(20));
        }
        waiter.join().unwrap();
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn reads_zip_entries_exactly() {
        let data = trace(1_000);
        let compressed = deflate(&data);
        let sizes = (compressed.len() as u32, data.len() as u32);
        let mut deflate_sized = zip_header("trace", 8, 0, crc32(&data), sizes, &[]);
        deflate_sized.extend(&compressed);
        deflate_sized.extend(ZIP_CENTRAL_DIRECTORY);
        for (name, archive) in [
            ("deflate", zip_deflate(&data)),
            ("deflate-sized", deflate_sized),
            ("zip64-deflate", zip64_deflate(&data)),
            ("stored", zip_stored(&data)),
            ("zip64-stored", zip64_stored(&data)),
        ] {
            let (read, result) = read_zip_entry(name, &archive);
            result.unwrap_or_else(|err| panic!("{name}: {err}"));
            assert!(read == data, "{name}: different data");
        }
    }

    #[test]
    fn reads_zip_data_descriptors_split_across_reads() {
        for zip64 in [false, true] {
            for signature in [false, true] {
                let mut descriptor = zip_descriptor(0x1234_5678, 10, 20, zip64);
                if !signature {
                    descriptor.drain(..4);
                }
                // Every buffer refill returns at most 3 bytes.
                let mut reader = BufReader::with_capacity(3, &descriptor[..]);
                assert_eq!(
                    zip::read_data_descriptor(&mut reader, zip64).unwrap(),
                    (0x1234_5678, 10, 20),
                    "zip64: {zip64}, signature: {signature}"
                );
            }
        }
    }

    #[test]
    fn reports_corrupt_zip_entries_after_their_data() {
        let data = trace(1_000);
        let crc_offset = 14;
        let mut stored_crc = zip_stored(&data);
        stored_crc[crc_offset] ^= 0xff;
        let mut deflate_crc = zip_deflate(&data);
        let descriptor_crc = deflate_crc.len() - ZIP_CENTRAL_DIRECTORY.len() - 12;
        deflate_crc[descriptor_crc] ^= 0xff;
        let mut deflate_descriptor_size = zip_deflate(&data);
        deflate_descriptor_size[descriptor_crc + 4] ^= 0x01;
        let compressed = deflate(&data);
        let mut deflate_header_size =
            zip_header("trace", 8, 0, crc32(&data), (1, data.len() as u32), &[]);
        deflate_header_size.extend(&compressed);
        deflate_header_size.extend(ZIP_CENTRAL_DIRECTORY);
        let mut stored_size = zip_stored(&data);
        // Removes the end of the data, so the central directory is read as data.
        stored_size.drain(stored_size.len() - ZIP_CENTRAL_DIRECTORY.len() - 100..);
        stored_size.extend([0; 100]);
        let mut stored_truncated = zip_stored(&data);
        stored_truncated.truncate(stored_truncated.len() - ZIP_CENTRAL_DIRECTORY.len() - 100);
        for (name, archive, message, expected) in [
            ("stored-crc", stored_crc, "invalid CRC32", &data[..]),
            ("deflate-crc", deflate_crc, "invalid CRC32", &data[..]),
            (
                "deflate-descriptor-size",
                deflate_descriptor_size,
                "compressed bytes, but the archive says",
                &data[..],
            ),
            (
                "deflate-header-size",
                deflate_header_size,
                "compressed bytes, but the archive says 1 bytes",
                &data[..],
            ),
            ("stored-data", stored_size, "invalid CRC32", &[][..]),
            (
                "stored-truncated",
                stored_truncated,
                "but the archive says",
                &data[..data.len() - 100],
            ),
        ] {
            let (read, result) = read_zip_entry(name, &archive);
            let err = result.expect_err(name);
            assert_eq!(err.kind(), io::ErrorKind::InvalidInput, "{name}: {err}");
            assert!(err.to_string().contains(message), "{name}: {err}");
            if !expected.is_empty() {
                assert!(
                    read == expected,
                    "{name}: data before the error is not kept"
                );
            }
        }
    }

    #[test]
    fn rejects_deflated_zip_directories_with_data() {
        // Highly compressible data in a directory entry is rejected without decompressing it.
        let flags = ZIP_FLAG_DATA_DESCRIPTOR;
        let compressed = deflate(&vec![0; 64 * 1024 * 1024]);
        let mut archive = zip_header("traces/", 8, flags, 0, (0, 0), &[]);
        archive.extend(&compressed);
        archive.extend(zip_descriptor(
            0,
            compressed.len() as u64,
            64 * 1024 * 1024,
            false,
        ));
        archive.extend(zip_stored(&trace(10)));
        let Err(err) = zip::open_first_file(&mut &archive[..]) else {
            panic!("expected an error");
        };
        assert_eq!(err.to_string(), "Zip directory \"traces/\" is not empty");
    }

    #[test]
    fn rejects_unsupported_zip_entries() {
        let header = |method, flags| zip_header("trace", method, flags, 0, (0, 0), &[]);
        for (data, message) in [
            (
                header(14, 0),
                "Zip entry \"trace\" uses unsupported compression method 14",
            ),
            (header(8, 1), "Zip entry \"trace\" is encrypted"),
            (
                header(0, ZIP_FLAG_DATA_DESCRIPTOR),
                "Zip entry \"trace\" is stored without a size",
            ),
            (
                [
                    &zip_header("dir/", 0, 0, 0, (0, 0), &[])[..],
                    ZIP_CENTRAL_DIRECTORY,
                ]
                .concat(),
                "Zip archive contains no files",
            ),
        ] {
            let Err(err) = zip::open_first_file(&mut &data[..]) else {
                panic!("expected an error: {message}");
            };
            assert!(err.to_string().starts_with(message), "{err}");
        }
    }

    #[test]
    fn detects_trace_formats() {
        assert_eq!(detect_format(b"").unwrap(), None);
        assert_eq!(detect_format(b"TRACE").unwrap(), None);
        assert_eq!(
            detect_format(b"TRACEv1").unwrap(),
            Some(FormatKind::Turbopack)
        );
        assert_eq!(
            detect_format(b"TRACEv1\x00\x01").unwrap(),
            Some(FormatKind::Turbopack)
        );
        assert_eq!(detect_format(b"[{\"na").unwrap(), None);
        assert_eq!(
            detect_format(b"[{\"name\":").unwrap(),
            Some(FormatKind::NextJs)
        );
        assert_eq!(detect_format(b"v").unwrap(), None);
        assert_eq!(
            detect_format(b"v 1.0").unwrap(),
            Some(FormatKind::Heaptrack)
        );
    }

    #[test]
    fn rejects_old_and_unknown_formats() {
        // Also a file that only consists of the old header
        for data in [&b"TRACEv0"[..], b"TRACEv0\x00\x01"] {
            assert_eq!(
                detect_format(data).unwrap_err().to_string(),
                "Unsupported trace file version: expected TRACEv1, found TRACEv0"
            );
        }
        // Old files without any header
        assert!(
            detect_format(b"\x00\x01\x02")
                .unwrap_err()
                .to_string()
                .starts_with("Unknown trace file format")
        );
    }
}
