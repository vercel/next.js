use std::future::Future;

use bincode::{Decode, Encode};
use futures::{
    FutureExt, TryFutureExt,
    future::{Either, lazy},
};
use turbo_tasks::NonLocalValue;
use turbo_tasks_hash::{DeterministicHash, DeterministicHasher};

use crate::source_map::{SourceMapGenerationOptions, SourceMapType};

/// Source maps associated with the same generated code.
#[derive(Clone, Debug, Default, PartialEq, Eq, Encode, Decode, NonLocalValue)]
pub enum SourceMaps<T: NonLocalValue> {
    #[default]
    None,
    Full(T),
    Shallow(T),
    Both {
        full: T,
        shallow: T,
    },
    /// One map satisfies both full and shallow mapping requirements.
    Shared(T),
}

impl<T: NonLocalValue + DeterministicHash> DeterministicHash for SourceMaps<T> {
    fn deterministic_hash<H: DeterministicHasher>(&self, state: &mut H) {
        std::mem::discriminant(self).deterministic_hash(state);
        match self {
            Self::None => {}
            Self::Full(map) | Self::Shallow(map) | Self::Shared(map) => {
                map.deterministic_hash(state);
            }
            Self::Both { full, shallow } => {
                full.deterministic_hash(state);
                shallow.deterministic_hash(state);
            }
        }
    }
}

impl<T: NonLocalValue> SourceMaps<T> {
    pub fn new(full: Option<T>, shallow: Option<T>) -> Self {
        match (full, shallow) {
            (Some(full), Some(shallow)) => Self::Both { full, shallow },
            (Some(full), None) => Self::Full(full),
            (None, Some(shallow)) => Self::Shallow(shallow),
            (None, None) => Self::None,
        }
    }

    pub fn generation_options(&self) -> SourceMapGenerationOptions {
        SourceMapGenerationOptions {
            full: self.get(SourceMapType::Full).is_some(),
            shallow: self.get(SourceMapType::Shallow).is_some(),
            shallow_sources_content: self.get(SourceMapType::Shallow).is_some(),
        }
    }

    pub fn get(&self, ty: SourceMapType) -> Option<&T> {
        match (self, ty) {
            (Self::Shared(map), _)
            | (Self::Full(map), SourceMapType::Full)
            | (Self::Shallow(map), SourceMapType::Shallow) => Some(map),
            (Self::Both { full, .. }, SourceMapType::Full) => Some(full),
            (Self::Both { shallow, .. }, SourceMapType::Shallow) => Some(shallow),
            _ => None,
        }
    }

    pub fn map<U: NonLocalValue>(self, mut f: impl FnMut(T) -> U) -> SourceMaps<U> {
        match self {
            Self::None => SourceMaps::None,
            Self::Full(map) => SourceMaps::Full(f(map)),
            Self::Shallow(map) => SourceMaps::Shallow(f(map)),
            Self::Both { full, shallow } => SourceMaps::Both {
                full: f(full),
                shallow: f(shallow),
            },
            Self::Shared(map) => SourceMaps::Shared(f(map)),
        }
    }

    pub fn try_map<U: NonLocalValue, E>(
        self,
        mut f: impl FnMut(T) -> Result<U, E>,
    ) -> Result<SourceMaps<U>, E> {
        Ok(match self {
            Self::None => SourceMaps::None,
            Self::Full(map) => SourceMaps::Full(f(map)?),
            Self::Shallow(map) => SourceMaps::Shallow(f(map)?),
            Self::Both { full, shallow } => SourceMaps::Both {
                full: f(full)?,
                shallow: f(shallow)?,
            },
            Self::Shared(map) => SourceMaps::Shared(f(map)?),
        })
    }

    /// Maps each source map with the async function `f`, one after another, stopping at the first
    /// error.
    ///
    /// Like an `async fn`, the returned future does nothing until it is first polled, and keeps
    /// `f` until it completes. For [`SourceMaps::Both`], `f` is called for the `shallow` map only
    /// after the `full` map's future completed successfully.
    ///
    /// This is a plain function returning combinators instead of an `async fn`: an `async fn`
    /// would keep the whole `self` in its state machine across every await, in addition to the
    /// maps moved out of it and the mapping futures. Here, only the maps still to be mapped are
    /// kept.
    ///
    /// Values are dropped in the same order as by an `async fn`, including on cancellation and
    /// errors. One difference: when a mapping future panics, an `async fn` drops its remaining
    /// state (the maps, the mapping future and `f`) while unwinding, but the returned future keeps
    /// it until it is dropped itself. With turbo-tasks, a panic in a task is caught by
    /// `CaptureFuture`, which drops the task's future right after that.
    pub fn try_map_async<U: NonLocalValue, E, F>(
        self,
        f: impl FnMut(T) -> F,
    ) -> impl Future<Output = Result<SourceMaps<U>, E>>
    where
        F: Future<Output = Result<U, E>>,
    {
        /// Maps a single map. A function, so that all single-map variants share one future type.
        fn single<T, U: NonLocalValue, E, F: Future<Output = Result<U, E>>>(
            mut f: impl FnMut(T) -> F,
            map: T,
            variant: fn(U) -> SourceMaps<U>,
        ) -> impl Future<Output = Result<SourceMaps<U>, E>> {
            // Closures capture (and drop) values in the order they are first mentioned. The
            // `let`s below make them drop in the same order as the `async fn` this replaced did.
            lazy(move |_| {
                let map = map;
                f(map).map(move |result| {
                    // Keep `f` until the mapping completes.
                    let _f = f;
                    result.map(variant)
                })
            })
            .flatten()
        }

        let mut f = f;
        match self {
            Self::None => Either::Left(lazy(move |_| {
                drop(f);
                Ok(SourceMaps::None)
            })),
            Self::Full(map) => Either::Right(Either::Left(single(f, map, SourceMaps::Full))),
            Self::Shallow(map) => Either::Right(Either::Left(single(f, map, SourceMaps::Shallow))),
            Self::Shared(map) => Either::Right(Either::Left(single(f, map, SourceMaps::Shared))),
            Self::Both { full, shallow } => Either::Right(Either::Right(
                lazy(move |_| {
                    let (full, shallow) = (full, shallow);
                    f(full).and_then(move |full| {
                        let shallow = shallow;
                        f(shallow).map(move |result| {
                            let full = full;
                            // Keep `f` until the mapping completes.
                            let _f = f;
                            result.map(|shallow| SourceMaps::Both { full, shallow })
                        })
                    })
                })
                .flatten(),
            )),
        }
    }
}
