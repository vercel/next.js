use turbopack_core::chunk::chunking::DEFAULT_ESTIMATED_REQUEST_COST_BYTES;

/// Scale of the default chunk size limits and request cost when chunk items are measured by their
/// unminified code, in percent of the minified defaults.
const UNMINIFIED_PERCENT: u64 = 250;

/// Defaults for the production chunking size limits and request cost.
///
/// The defaults are tuned for chunk items measured by their minified code, which is the default:
/// each chunk item is minified before chunking (`turbopackMinifyBeforeChunking`). When that doesn't
/// apply (the option is disabled, or minification is off), chunking measures unminified code, which
/// is a few times bigger, so the defaults are scaled up to match. Values set explicitly in the
/// config are used as-is.
#[derive(Clone, Copy, Debug)]
pub struct ChunkSizeDefaults {
    percent: u64,
}

impl ChunkSizeDefaults {
    pub fn new(minify: bool, minify_before_chunking: bool) -> Self {
        ChunkSizeDefaults {
            percent: if minify && minify_before_chunking {
                100
            } else {
                UNMINIFIED_PERCENT
            },
        }
    }

    /// Scales a default size limit, given in minified bytes.
    pub fn size(self, minified: usize) -> usize {
        minified * self.percent as usize / 100
    }

    /// Resolves the best-effort client JS maximum, scaling only the default (400 KB).
    pub fn client_max_chunk_size(self, value: Option<usize>) -> usize {
        value.unwrap_or_else(|| self.size(400_000))
    }

    /// Resolves the best-effort Node.js server and edge JS maximum, scaling only the default (4
    /// MB).
    pub fn server_max_chunk_size(self, value: Option<usize>) -> usize {
        value.unwrap_or_else(|| self.size(4_000_000))
    }

    /// Scales a default request cost, given in minified bytes.
    pub fn request_cost(self, minified: u64) -> u64 {
        minified * self.percent / 100
    }

    /// The request cost to use when the config sets none: `None` keeps the chunker's own default,
    /// which is tuned for unminified code.
    pub fn default_request_cost(self) -> Option<u64> {
        (self.percent == 100)
            .then_some(DEFAULT_ESTIMATED_REQUEST_COST_BYTES * 100 / UNMINIFIED_PERCENT)
    }
}

#[cfg(test)]
mod tests {
    use turbopack_core::chunk::{ChunkingConfig, chunking::DEFAULT_ESTIMATED_REQUEST_COST_BYTES};

    use crate::chunk_size_defaults::ChunkSizeDefaults;

    #[test]
    fn maximum_defaults_follow_the_sizing_mode_but_overrides_do_not() {
        for (minify, before_chunking, client, server, request_cost) in [
            (false, false, 1_000_000, 10_000_000, None),
            (false, true, 1_000_000, 10_000_000, None),
            (true, false, 1_000_000, 10_000_000, None),
            (true, true, 400_000, 4_000_000, Some(80_000)),
        ] {
            let defaults = ChunkSizeDefaults::new(minify, before_chunking);
            assert_eq!(defaults.client_max_chunk_size(None), client);
            assert_eq!(defaults.server_max_chunk_size(None), server);
            assert_eq!(defaults.default_request_cost(), request_cost);
            // The minified defaults scale up to the unminified ones (and the chunker's own request
            // cost) exactly.
            if request_cost.is_none() {
                assert_eq!(defaults.size(20_000), 50_000);
                assert_eq!(defaults.size(1_600), 4_000);
                assert_eq!(defaults.request_cost(4_000), 10_000);
                assert_eq!(
                    defaults.request_cost(80_000),
                    DEFAULT_ESTIMATED_REQUEST_COST_BYTES
                );
            }
            for value in [0, 50_000, 1_000_000, 10_000_000] {
                assert_eq!(defaults.client_max_chunk_size(Some(value)), value);
                assert_eq!(defaults.server_max_chunk_size(Some(value)), value);
            }
        }
    }

    #[test]
    fn normalization_uses_the_scaled_minimum_and_resolved_maximum() {
        let defaults = ChunkSizeDefaults::new(true, true);
        let client = ChunkingConfig {
            min_chunk_size: defaults.size(20_000),
            max_merge_chunk_size: defaults.size(80_000),
            max_chunk_size: defaults.client_max_chunk_size(Some(50_000)),
            ..Default::default()
        }
        .normalized();
        assert_eq!(client.min_chunk_size, 20_000);
        assert_eq!(client.max_chunk_size, 60_000);
        assert_eq!(client.max_merge_chunk_size, 60_000);

        let server = ChunkingConfig {
            min_chunk_size: defaults.size(1_600),
            max_merge_chunk_size: defaults.size(40_000),
            max_chunk_size: defaults.server_max_chunk_size(None),
            ..Default::default()
        }
        .normalized();
        assert_eq!(server.min_chunk_size, 1_600);
        assert_eq!(server.max_merge_chunk_size, 40_000);
        assert_eq!(server.max_chunk_size, 4_000_000);

        let edge = ChunkingConfig {
            min_chunk_size: defaults.size(8_000),
            max_chunk_size: defaults.server_max_chunk_size(Some(10_000)),
            ..Default::default()
        }
        .normalized();
        assert_eq!(edge.max_chunk_size, 24_000);
        assert_eq!(edge.max_merge_chunk_size, 24_000);

        let disabled = ChunkingConfig {
            max_chunk_size: defaults.client_max_chunk_size(Some(0)),
            ..client
        }
        .normalized();
        assert_eq!(disabled.max_chunk_size, 0);
    }
}
