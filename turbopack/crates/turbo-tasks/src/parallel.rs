//! Parallel for each and map using tokio tasks.
//!
//! This avoid the problem of sleeping threads with mimalloc when using rayon in combination with
//! tokio. It also avoid having multiple thread pools.
//!
//! See also: <https://pwy.io/posts/mimalloc-cigarette/>

use std::{
    env, io,
    num::NonZeroUsize,
    sync::{Arc, OnceLock},
    thread,
};

use crate::{
    scope_bounded::scope_bounded,
    util::{Chunk, good_chunk_size, into_chunks},
};

/// Returns the recommended amount of parallelism for the current process. Typically the number of
/// available CPU cores.
///
/// This wraps [`std::thread::available_parallelism`] with a couple extras:
///
/// - If the `TURBO_TASKS_AVAILABLE_PARALLELISM` env var is set, overrides the value. Panics if this
///   env var fails to parse. Since this is a debugging option that can significantly reduce
///   performance, a warning is printed to stderr when it is set.
/// - The resolved value is cached in a [`OnceLock`]
pub fn available_parallelism() -> Result<NonZeroUsize, Arc<io::Error>> {
    static CACHED: OnceLock<Result<NonZeroUsize, Arc<io::Error>>> = OnceLock::new();
    CACHED
        .get_or_init(|| {
            if let Ok(raw) = env::var("TURBO_TASKS_AVAILABLE_PARALLELISM") {
                let value = raw.parse::<NonZeroUsize>().unwrap_or_else(|err| {
                    panic!("Invalid TURBO_TASKS_AVAILABLE_PARALLELISM={raw:?}: {err}")
                });
                let detected = match thread::available_parallelism() {
                    Ok(detected) => detected.to_string(),
                    Err(_) => "unknown".to_string(),
                };
                eprintln!(
                    "WARNING: TURBO_TASKS_AVAILABLE_PARALLELISM={value} is set, overriding the \
                     detected available parallelism ({detected}). This is a debugging option and \
                     can significantly reduce performance."
                );
                Ok(value)
            } else {
                thread::available_parallelism().map_err(Arc::new)
            }
        })
        .clone()
}

struct Chunked {
    chunk_size: usize,
    chunk_count: usize,
}

fn get_chunked(len: usize) -> Option<Chunked> {
    if len <= 1 {
        return None;
    }
    let chunk_size = good_chunk_size(len);
    let chunk_count = len.div_ceil(chunk_size);
    if chunk_count <= 1 {
        return None;
    }
    Some(Chunked {
        chunk_size,
        chunk_count,
    })
}

pub fn for_each<'l, T, F>(items: &'l [T], f: F)
where
    T: Sync,
    F: Fn(&'l T) + Send + Sync,
{
    let Some(Chunked {
        chunk_size,
        chunk_count,
    }) = get_chunked(items.len())
    else {
        for item in items {
            f(item);
        }
        return;
    };
    let f = &f;
    let _results = scope_bounded(chunk_count, |scope| {
        for chunk in items.chunks(chunk_size) {
            scope.spawn(move || {
                for item in chunk {
                    f(item);
                }
            })
        }
    });
}

/// Like [`for_each`], but calls `f` once per chunk instead of once per item. A slice too small to
/// be chunked is passed to `f` as a whole on the calling thread, and an empty slice doesn't call
/// `f`. Uses the same chunk sizing as [`for_each`].
pub fn for_each_chunk<'l, T, F>(items: &'l [T], f: F)
where
    T: Sync,
    F: Fn(&'l [T]) + Send + Sync,
{
    if items.is_empty() {
        return;
    }
    let Some(Chunked {
        chunk_size,
        chunk_count,
    }) = get_chunked(items.len())
    else {
        f(items);
        return;
    };
    let f = &f;
    let _results = scope_bounded(chunk_count, |scope| {
        for chunk in items.chunks(chunk_size) {
            scope.spawn(move || f(chunk))
        }
    });
}

/// Like [`map_collect`], but calls `f` once per chunk instead of once per item, and collects the
/// per-chunk results in order. A slice too small to be chunked is passed to `f` as a whole on the
/// calling thread, and an empty slice doesn't call `f`. Uses the same chunk sizing as [`for_each`].
pub fn map_collect_chunked<'l, Item, PerChunkResult, Result>(
    items: &'l [Item],
    f: impl Fn(&'l [Item]) -> PerChunkResult + Send + Sync,
) -> Result
where
    Item: Sync,
    PerChunkResult: Send + Sync + 'l,
    Result: FromIterator<PerChunkResult>,
{
    if items.is_empty() {
        return Result::from_iter(std::iter::empty());
    }
    let Some(Chunked {
        chunk_size,
        chunk_count,
    }) = get_chunked(items.len())
    else {
        return Result::from_iter(std::iter::once(f(items)));
    };
    let f = &f;
    scope_bounded(chunk_count, |scope| {
        for chunk in items.chunks(chunk_size) {
            scope.spawn(move || f(chunk))
        }
    })
    .collect()
}

pub fn for_each_owned<T>(items: Vec<T>, f: impl Fn(T) + Send + Sync)
where
    T: Send + Sync,
{
    let Some(Chunked {
        chunk_size,
        chunk_count,
    }) = get_chunked(items.len())
    else {
        for item in items {
            f(item);
        }
        return;
    };
    let f = &f;
    let _results = scope_bounded(chunk_count, |scope| {
        for chunk in into_chunks(items, chunk_size) {
            scope.spawn(move || {
                // SAFETY: Even when f() panics we drop all items in the chunk.
                for item in chunk {
                    f(item);
                }
            })
        }
    });
}

pub fn try_for_each<'l, T, E>(
    items: &'l [T],
    f: impl (Fn(&'l T) -> Result<(), E>) + Send + Sync,
) -> Result<(), E>
where
    T: Sync,
    E: Send + 'static,
{
    let Some(Chunked {
        chunk_size,
        chunk_count,
    }) = get_chunked(items.len())
    else {
        for item in items {
            f(item)?;
        }
        return Ok(());
    };
    let f = &f;
    scope_bounded(chunk_count, |scope| {
        for chunk in items.chunks(chunk_size) {
            scope.spawn(move || {
                for item in chunk {
                    f(item)?;
                }
                Ok(())
            })
        }
    })
    .collect::<Result<(), E>>()
}

pub fn try_for_each_mut<'l, T, E>(
    items: &'l mut [T],
    f: impl (Fn(&'l mut T) -> Result<(), E>) + Send + Sync,
) -> Result<(), E>
where
    T: Send + Sync,
    E: Send + 'static,
{
    let Some(Chunked {
        chunk_size,
        chunk_count,
    }) = get_chunked(items.len())
    else {
        for item in items {
            f(item)?;
        }
        return Ok(());
    };
    let f = &f;
    scope_bounded(chunk_count, |scope| {
        for chunk in items.chunks_mut(chunk_size) {
            scope.spawn(move || {
                for item in chunk {
                    f(item)?;
                }
                Ok(())
            })
        }
    })
    .collect::<Result<(), E>>()
}

pub fn try_for_each_owned<T, E>(
    items: Vec<T>,
    f: impl (Fn(T) -> Result<(), E>) + Send + Sync,
) -> Result<(), E>
where
    T: Send + Sync,
    E: Send + 'static,
{
    let Some(Chunked {
        chunk_size,
        chunk_count,
    }) = get_chunked(items.len())
    else {
        for item in items {
            f(item)?;
        }
        return Ok(());
    };
    let f = &f;
    scope_bounded(chunk_count, |scope| {
        for chunk in into_chunks(items, chunk_size) {
            scope.spawn(move || {
                for item in chunk {
                    f(item)?;
                }
                Ok(())
            })
        }
    })
    .collect::<Result<(), E>>()
}

pub fn map_collect<'l, Item, PerItemResult, Result>(
    items: &'l [Item],
    f: impl Fn(&'l Item) -> PerItemResult + Send + Sync,
) -> Result
where
    Item: Sync,
    PerItemResult: Send + Sync + 'l,
    Result: FromIterator<PerItemResult>,
{
    let Some(Chunked {
        chunk_size,
        chunk_count,
    }) = get_chunked(items.len())
    else {
        return Result::from_iter(items.iter().map(f));
    };
    let f = &f;
    scope_bounded(chunk_count, |scope| {
        for chunk in items.chunks(chunk_size) {
            scope.spawn(move || chunk.iter().map(f).collect::<Vec<_>>())
        }
    })
    .flatten()
    .collect()
}

pub fn map_collect_owned<'l, Item, PerItemResult, Result>(
    items: Vec<Item>,
    f: impl Fn(Item) -> PerItemResult + Send + Sync,
) -> Result
where
    Item: Send + Sync,
    PerItemResult: Send + Sync + 'l,
    Result: FromIterator<PerItemResult>,
{
    let Some(Chunked {
        chunk_size,
        chunk_count,
    }) = get_chunked(items.len())
    else {
        return Result::from_iter(items.into_iter().map(f));
    };
    let f = &f;
    scope_bounded(chunk_count, |scope| {
        for chunk in into_chunks(items, chunk_size) {
            scope.spawn(move || chunk.map(f).collect::<Vec<_>>())
        }
    })
    .flatten()
    .collect()
}

pub fn map_collect_chunked_owned<'l, Item, PerItemResult, Result>(
    items: Vec<Item>,
    f: impl Fn(Chunk<Item>) -> PerItemResult + Send + Sync,
) -> Result
where
    Item: Send + Sync,
    PerItemResult: Send + Sync + 'l,
    Result: FromIterator<PerItemResult>,
{
    let Some(Chunked {
        chunk_size,
        chunk_count,
    }) = get_chunked(items.len())
    else {
        let len = items.len();
        return Result::from_iter(into_chunks(items, len).map(f));
    };
    let f = &f;
    scope_bounded(chunk_count, |scope| {
        for chunk in into_chunks(items, chunk_size) {
            scope.spawn(move || f(chunk))
        }
    })
    .collect()
}

#[cfg(test)]
mod tests {
    use std::{
        panic::{AssertUnwindSafe, catch_unwind},
        sync::atomic::{AtomicI32, Ordering},
    };

    use super::*;

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_parallel_for_each() {
        let input = vec![1, 2, 3, 4, 5];
        let sum = AtomicI32::new(0);
        for_each(&input, |&x| {
            sum.fetch_add(x, Ordering::SeqCst);
        });
        assert_eq!(sum.load(Ordering::SeqCst), 15);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_parallel_try_for_each() {
        let input = vec![1, 2, 3, 4, 5];
        let result = try_for_each(&input, |&x| {
            if x % 2 == 0 {
                Ok(())
            } else {
                Err(format!("Odd number {x} encountered"))
            }
        });
        assert!(result.is_err());
        assert_eq!(result.unwrap_err(), "Odd number 1 encountered");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_parallel_try_for_each_mut() {
        // Match `good_chunk_size`'s target chunk count so every item gets its own chunk. This makes
        // the exact mutation assertion independent of the machine's reported parallelism while
        // still verifying that all chunks start even when earlier chunks return errors.
        let item_count = available_parallelism().map_or(16, |count| count.get() * 4);
        let max_value = i32::try_from(item_count).unwrap();
        let mut input: Vec<_> = (1..=max_value).collect();
        let result = try_for_each_mut(&mut input, |x| {
            *x += 10;
            if *x % 2 == 0 {
                Ok(())
            } else {
                Err(format!("Odd number {} encountered", *x))
            }
        });
        assert!(result.is_err());
        assert_eq!(result.unwrap_err(), "Odd number 11 encountered");
        assert_eq!(input, (11..=max_value + 10).collect::<Vec<_>>());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_parallel_for_each_owned() {
        let input = vec![1, 2, 3, 4, 5];
        let sum = AtomicI32::new(0);
        for_each_owned(input, |x| {
            sum.fetch_add(x, Ordering::SeqCst);
        });
        assert_eq!(sum.load(Ordering::SeqCst), 15);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_parallel_map_collect() {
        let input = vec![1, 2, 3, 4, 5];
        let result: Vec<_> = map_collect(&input, |&x| x * 2);
        assert_eq!(result, vec![2, 4, 6, 8, 10]);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_parallel_map_collect_chunked() {
        let input: Vec<_> = (1..=10_000).collect();
        let chunks: Vec<Vec<i32>> = map_collect_chunked(&input, |chunk| chunk.to_vec());
        assert!(chunks.iter().all(|chunk| !chunk.is_empty()));
        assert_eq!(chunks.concat(), input);

        let empty: Vec<Vec<i32>> = map_collect_chunked(&[], |chunk: &[i32]| chunk.to_vec());
        assert!(empty.is_empty());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_parallel_map_collect_owned() {
        let input = vec![1, 2, 3, 4, 5];
        let result: Vec<_> = map_collect_owned(input, |x| x * 2);
        assert_eq!(result, vec![2, 4, 6, 8, 10]);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_parallel_map_collect_owned_many() {
        let input = vec![1; 1000];
        let result: Vec<_> = map_collect_owned(input, |x| x * 2);
        assert_eq!(result, vec![2; 1000]);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    // Relies on `catch_unwind` catching, which needs unwinding; wasm is panic = abort.
    #[cfg_attr(
        target_family = "wasm",
        ignore = "no unwinding on wasm: std is built panic=abort, so catch_unwind cannot catch"
    )]
    async fn test_panic_in_scope() {
        let result = catch_unwind(AssertUnwindSafe(|| {
            let mut input = vec![1; 1000];
            input[744] = 2;
            for_each(&input, |x| {
                if *x == 2 {
                    panic!("Intentional panic");
                }
            });
            panic!("Should not get here")
        }));
        assert!(result.is_err());
        assert_eq!(
            result.unwrap_err().downcast_ref::<&str>(),
            Some(&"Intentional panic")
        );
    }
}
