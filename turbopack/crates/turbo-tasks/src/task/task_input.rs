use std::{
    collections::{BTreeMap, BTreeSet},
    fmt::Debug,
    future::Future,
    hash::Hash,
    ops::{Deref, DerefMut},
    pin::Pin,
    sync::Arc,
    task::{Context, Poll},
    time::Duration,
};

use anyhow::Result;
use bincode::{
    Decode, Encode,
    de::Decoder,
    enc::Encoder,
    error::{DecodeError, EncodeError},
};
use either::Either;
use smallvec::{Array, SmallVec};
use turbo_bitset::Bitset;
use turbo_frozenmap::{FrozenMap, FrozenSet};
use turbo_rcstr::RcStr;
use turbo_tasks_hash::HashAlgorithm;

// The task_input macro expansion refers to the crate name directly in these unit tests.
#[cfg(test)]
use crate as turbo_tasks;
use crate::{
    DynTaskInputs, OrdResolvedVc, ReadRef, ResolvedVc, TaskId, TransientInstance, TransientValue,
    ValueTypeId, Vc,
};

/// An 8-byte hand-rolled [`Future`] that immediately resolves to `Ok(self.clone())` of the
/// referenced value.
///
/// Used by the [`TaskInput::resolve_input`] default implementation
struct CloneReady<'a, T> {
    pub inner: Option<&'a T>,
}

impl<'a, T: Clone> Future for CloneReady<'a, T> {
    type Output = Result<T>;

    fn poll(mut self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Self::Output> {
        Poll::Ready(Ok(self
            .inner
            .take()
            .expect("future already polled to completion")
            .clone()))
    }
}

// `CloneReady` holds only a shared reference; it has no self-referential state.
impl<'a, T> Unpin for CloneReady<'a, T> {}

/// Trait to implement in order for a type to be accepted as a
/// [`#[turbo_tasks::function]`][crate::function] argument.
///
/// ## Serialization
///
/// For persistent caching of a task, arguments must be serializable. All `TaskInput`s must
/// implement the bincode [`Encode`] and [`Decode`] traits.
///
/// Transient task inputs are required to implement [`Encode`] and [`Decode`], but are allowed to
/// panic at runtime. This requirement could be lifted in the future.
///
/// Bincode encoding must be deterministic and compatible with [`Eq`] comparisons. If two
/// `TaskInput`s compare equal they must also encode to the same bytes.
///
/// ## Hash and Eq
///
/// Arguments are used as part of keys in a `HashMap`, so they must implement of [`PartialEq`],
/// [`Eq`], and [`Hash`] traits.
///
/// ## [`Vc<T>`][Vc]
///
/// A [`Vc`] is a pointer to a cell. It implements `TaskInput` and serves as a "pass by reference"
/// argument:
///
/// - **Memoization**: [`Vc`] is keyed by pointer for memoization purposes. Identical values in
///   different cells are treated as distinct.
/// - **Singleton Pattern**: To ensure memoization efficiency, the singleton pattern can be employed
///   to guarantee that identical values yield the same `Vc`. For more info see [Singleton Pattern
///   Guide][singleton].
///
/// [singleton]: https://turbopack-rust-docs.vercel.sh/turbo-engine/singleton.html
///
/// ## Deriving `TaskInput`
///
/// Structs or enums can be made into task inputs by deriving `TaskInput`:
///
/// ```rust
/// # use turbo_tasks::macro_helpers::bincode::{Decode, Encode};
/// #[turbo_tasks::task_input]
/// #[derive(Clone, Debug, PartialEq, Eq, Hash, Encode, Decode)]
/// struct MyStruct {
///     // Fields go here...
/// }
/// ```
///
/// Derived `TaskInput` types **passed by value**. When called, arguments are moved into a `Box`,
/// and then cloned before being passed into the function. If the task is invalidated, the
/// `TaskInput` is cloned again to allow the function to be re-executed. It's recommended to ensure
/// that these types are cheap to clone.
///
/// Reference-counted types like [`Arc`] are cheap to clone, but each reference contained in a
/// `TaskInput` will be serialized independently in the persistent cache, and may consume extra disk
/// space. If an [`Arc`] points to a large type, consider wrapping that type in [`Vc`], so that only
/// one copy of the value will be serialized.
pub trait TaskInput:
    Send + Sync + Clone + Debug + PartialEq + Eq + Hash + Encode + Decode<()>
{
    /// `false` if this type can never contain unresolved [`Vc`]s: [`TaskInput::is_resolved`]
    /// always returns `true` and [`TaskInput::resolve_input`] is equivalent to a clone. In that
    /// case the argument resolution functor of a task function is a plain clone instead of the
    /// [`TaskInput::resolve_input`] future, which saves code size.
    ///
    /// Must be `true` whenever a value may be unresolved or resolving it does more than cloning.
    /// Setting it to `false` incorrectly skips argument resolution; debug builds assert that such
    /// arguments are resolved.
    ///
    /// There is intentionally no default. `#[turbo_tasks::task_input]` and
    /// `#[turbo_tasks::value(task_input)]` set it for you.
    const MAY_NEED_RESOLVE: bool;

    /// This method should resolve any [`Vc`]s nested inside of this object, cloning the object in
    /// the process. If the input is unresolved ([`TaskInput::is_resolved`] returns `false`), a
    /// "local" resolution task is created that runs this method.
    fn resolve_input(&self) -> impl Future<Output = Result<Self>> + Send + '_ {
        CloneReady { inner: Some(self) }
    }

    /// This should return `true` if the type is fully resolved, i.e. it contains no unresolved
    /// [`Vc`]s, and `false` if any nested [`Vc`] still needs to be resolved.
    ///
    /// Note that [`Vc`]s can sometimes be internally resolved, so you should call
    /// [`Vc::is_resolved`] (or rely on the derive macro for this trait) instead of returning
    /// `false` for any [`Vc`]. [`ResolvedVc::is_resolved`] always returns `true`.
    ///
    /// If this returns `true`, the `TaskInput` will be [cloned][Clone] instead of resolved, and
    /// the function's task will be spawned directly without a resolution step.
    ///
    /// If this returns `false`, a "local" resolution task calling [`TaskInput::resolve_input`]
    /// will be spawned before the function accepting the arguments is run.
    ///
    /// The default implementation returns `true`, which is correct for types that cannot contain
    /// a [`Vc`].
    fn is_resolved(&self) -> bool {
        true
    }

    /// This should return true if this object contains a [`Vc`] (or any subtype of [`Vc`]) pointing
    /// to a cell owned by a transient task.
    ///
    /// Any function called with a transient `TaskInput` will be transient. Any [`Vc`] constructed
    /// in a transient task or in a top-level [`run_once`][crate::run_once] closure will be
    /// transient.
    ///
    /// Internally, a [`Vc`] can be determined to be transient by comparing the owning task's id
    /// with the [`TRANSIENT_TASK_BIT`][crate::TRANSIENT_TASK_BIT] mask.
    fn is_transient(&self) -> bool;
}

macro_rules! impl_task_input {
    ($($t:ty),*) => {
        $(
            impl TaskInput for $t {
                const MAY_NEED_RESOLVE: bool = false;

                fn is_transient(&self) -> bool {
                    false
                }
            }
        )*
    };
}

impl_task_input! {
    (),
    bool,
    u8,
    u16,
    u32,
    i32,
    u64,
    u128,
    usize,
    RcStr,
    TaskId,
    ValueTypeId,
    Duration,
    String,
    HashAlgorithm,
    Bitset
}

impl<T> TaskInput for Vec<T>
where
    T: TaskInput,
{
    const MAY_NEED_RESOLVE: bool = T::MAY_NEED_RESOLVE;

    fn is_resolved(&self) -> bool {
        self.iter().all(TaskInput::is_resolved)
    }

    fn is_transient(&self) -> bool {
        self.iter().any(TaskInput::is_transient)
    }

    async fn resolve_input(&self) -> Result<Self> {
        let mut resolved = Vec::with_capacity(self.len());
        for value in self {
            resolved.push(value.resolve_input().await?);
        }
        Ok(resolved)
    }
}

/// A boxed slice has no spare capacity, so it is a good fit for list inputs that are stored for as
/// long as the task exists.
impl<T> TaskInput for Box<[T]>
where
    T: TaskInput + 'static,
{
    const MAY_NEED_RESOLVE: bool = T::MAY_NEED_RESOLVE;

    fn is_resolved(&self) -> bool {
        self.iter().all(TaskInput::is_resolved)
    }

    fn is_transient(&self) -> bool {
        self.iter().any(TaskInput::is_transient)
    }

    async fn resolve_input(&self) -> Result<Self> {
        let mut resolved = Vec::with_capacity(self.len());
        for value in self {
            resolved.push(value.resolve_input().await?);
        }
        Ok(resolved.into_boxed_slice())
    }
}

impl<A> TaskInput for SmallVec<A>
where
    A: Array + Send + Sync,
    A::Item: TaskInput,
    SmallVec<A>: Encode + Decode<()>,
{
    const MAY_NEED_RESOLVE: bool = A::Item::MAY_NEED_RESOLVE;

    fn is_resolved(&self) -> bool {
        self.iter().all(TaskInput::is_resolved)
    }

    fn is_transient(&self) -> bool {
        self.iter().any(TaskInput::is_transient)
    }

    async fn resolve_input(&self) -> Result<Self> {
        let mut resolved = SmallVec::with_capacity(self.len());
        for value in self {
            resolved.push(value.resolve_input().await?);
        }
        Ok(resolved)
    }
}

impl<T> TaskInput for Box<T>
where
    T: TaskInput,
{
    const MAY_NEED_RESOLVE: bool = T::MAY_NEED_RESOLVE;

    fn is_resolved(&self) -> bool {
        self.as_ref().is_resolved()
    }

    fn is_transient(&self) -> bool {
        self.as_ref().is_transient()
    }

    async fn resolve_input(&self) -> Result<Self> {
        Ok(Box::new(Box::pin(self.as_ref().resolve_input()).await?))
    }
}

impl<T> TaskInput for Arc<T>
where
    T: TaskInput,
{
    const MAY_NEED_RESOLVE: bool = T::MAY_NEED_RESOLVE;

    fn is_resolved(&self) -> bool {
        self.as_ref().is_resolved()
    }

    fn is_transient(&self) -> bool {
        self.as_ref().is_transient()
    }

    async fn resolve_input(&self) -> Result<Self> {
        Ok(Arc::new(Box::pin(self.as_ref().resolve_input()).await?))
    }
}

impl<T> TaskInput for ReadRef<T>
where
    T: TaskInput,
{
    const MAY_NEED_RESOLVE: bool = T::MAY_NEED_RESOLVE;

    fn is_resolved(&self) -> bool {
        Self::as_raw_ref(self).is_resolved()
    }

    fn is_transient(&self) -> bool {
        Self::as_raw_ref(self).is_transient()
    }

    async fn resolve_input(&self) -> Result<Self> {
        Ok(ReadRef::new_owned(
            Box::pin(Self::as_raw_ref(self).resolve_input()).await?,
        ))
    }
}

impl<T> TaskInput for Option<T>
where
    T: TaskInput,
{
    const MAY_NEED_RESOLVE: bool = T::MAY_NEED_RESOLVE;

    fn is_resolved(&self) -> bool {
        match self {
            Some(value) => value.is_resolved(),
            None => true,
        }
    }

    fn is_transient(&self) -> bool {
        match self {
            Some(value) => value.is_transient(),
            None => false,
        }
    }

    async fn resolve_input(&self) -> Result<Self> {
        match self {
            Some(value) => Ok(Some(value.resolve_input().await?)),
            None => Ok(None),
        }
    }
}

impl<T> TaskInput for Vc<T>
where
    T: Send + Sync + ?Sized,
{
    const MAY_NEED_RESOLVE: bool = true;

    fn is_resolved(&self) -> bool {
        Vc::is_resolved(*self)
    }

    fn is_transient(&self) -> bool {
        self.node.is_transient()
    }

    fn resolve_input(&self) -> impl Future<Output = Result<Self>> + Send + '_ {
        // It isn't ideal to use this function but it exactly matches this usecase (resolved but
        // still a Vc)
        (*self).resolve()
    }
}

// `TaskInput` isn't needed/used for a bare `ResolvedVc`, as we'll expose `ResolvedVc` arguments as
// `Vc`, but it is useful for structs that contain `ResolvedVc` and want to derive `TaskInput`.
impl<T> TaskInput for ResolvedVc<T>
where
    T: Send + Sync + ?Sized,
{
    const MAY_NEED_RESOLVE: bool = false;

    fn is_resolved(&self) -> bool {
        true
    }

    fn is_transient(&self) -> bool {
        self.node.is_transient()
    }
}

impl<T> TaskInput for OrdResolvedVc<T>
where
    T: Send + Sync + ?Sized,
{
    const MAY_NEED_RESOLVE: bool = false;

    fn is_resolved(&self) -> bool {
        true
    }

    fn is_transient(&self) -> bool {
        self.node.is_transient()
    }
}

impl<T> TaskInput for TransientValue<T>
where
    T: DynTaskInputs + Clone + Debug + Hash + Eq + 'static,
{
    const MAY_NEED_RESOLVE: bool = false;

    fn is_transient(&self) -> bool {
        true
    }
}

impl<T> Encode for TransientValue<T> {
    fn encode<E: Encoder>(&self, _encoder: &mut E) -> Result<(), EncodeError> {
        Err(EncodeError::Other("cannot encode transient task inputs"))
    }
}

impl<Context, T> Decode<Context> for TransientValue<T> {
    fn decode<D: Decoder<Context = Context>>(_decoder: &mut D) -> Result<Self, DecodeError> {
        Err(DecodeError::Other("cannot decode transient task inputs"))
    }
}

impl<T> TaskInput for TransientInstance<T>
where
    T: Sync + Send + 'static,
{
    const MAY_NEED_RESOLVE: bool = false;

    fn is_transient(&self) -> bool {
        true
    }
}

impl<T> Encode for TransientInstance<T> {
    fn encode<E: Encoder>(&self, _encoder: &mut E) -> Result<(), EncodeError> {
        Err(EncodeError::Other("cannot encode transient task inputs"))
    }
}

impl<Context, T> Decode<Context> for TransientInstance<T> {
    fn decode<D: Decoder<Context = Context>>(_decoder: &mut D) -> Result<Self, DecodeError> {
        Err(DecodeError::Other("cannot decode transient task inputs"))
    }
}

impl<K, V> TaskInput for BTreeMap<K, V>
where
    K: TaskInput + Ord,
    V: TaskInput,
{
    const MAY_NEED_RESOLVE: bool = K::MAY_NEED_RESOLVE || V::MAY_NEED_RESOLVE;

    async fn resolve_input(&self) -> Result<Self> {
        let mut new_map = BTreeMap::new();
        for (k, v) in self {
            new_map.insert(
                TaskInput::resolve_input(k).await?,
                TaskInput::resolve_input(v).await?,
            );
        }
        Ok(new_map)
    }

    fn is_resolved(&self) -> bool {
        self.iter()
            .all(|(k, v)| TaskInput::is_resolved(k) && TaskInput::is_resolved(v))
    }

    fn is_transient(&self) -> bool {
        self.iter()
            .any(|(k, v)| TaskInput::is_transient(k) || TaskInput::is_transient(v))
    }
}

impl<T> TaskInput for BTreeSet<T>
where
    T: TaskInput + Ord,
{
    const MAY_NEED_RESOLVE: bool = T::MAY_NEED_RESOLVE;

    async fn resolve_input(&self) -> Result<Self> {
        let mut new_set = BTreeSet::new();
        for value in self {
            new_set.insert(TaskInput::resolve_input(value).await?);
        }
        Ok(new_set)
    }

    fn is_resolved(&self) -> bool {
        self.iter().all(TaskInput::is_resolved)
    }

    fn is_transient(&self) -> bool {
        self.iter().any(TaskInput::is_transient)
    }
}

impl<K, V> TaskInput for FrozenMap<K, V>
where
    K: TaskInput + Ord + 'static,
    V: TaskInput + 'static,
{
    const MAY_NEED_RESOLVE: bool = K::MAY_NEED_RESOLVE || V::MAY_NEED_RESOLVE;

    async fn resolve_input(&self) -> Result<Self> {
        let mut new_entries = Vec::with_capacity(self.len());
        for (k, v) in self {
            new_entries.push((
                TaskInput::resolve_input(k).await?,
                TaskInput::resolve_input(v).await?,
            ));
        }
        // note: resolving might deduplicate `Vc`s in keys
        Ok(Self::from(new_entries))
    }

    fn is_resolved(&self) -> bool {
        self.iter()
            .all(|(k, v)| TaskInput::is_resolved(k) && TaskInput::is_resolved(v))
    }

    fn is_transient(&self) -> bool {
        self.iter()
            .any(|(k, v)| TaskInput::is_transient(k) || TaskInput::is_transient(v))
    }
}

impl<T> TaskInput for FrozenSet<T>
where
    T: TaskInput + Ord + 'static,
{
    const MAY_NEED_RESOLVE: bool = T::MAY_NEED_RESOLVE;

    async fn resolve_input(&self) -> Result<Self> {
        let mut new_set = Vec::with_capacity(self.len());
        for value in self {
            new_set.push(TaskInput::resolve_input(value).await?);
        }
        Ok(Self::from_iter(new_set))
    }

    fn is_resolved(&self) -> bool {
        self.iter().all(TaskInput::is_resolved)
    }

    fn is_transient(&self) -> bool {
        self.iter().any(TaskInput::is_transient)
    }
}

/// A thin wrapper around [`Either`] that implements the traits required by [`TaskInput`], notably
/// [`Encode`] and [`Decode`].
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct EitherTaskInput<L, R>(pub Either<L, R>);

impl<L, R> Deref for EitherTaskInput<L, R> {
    type Target = Either<L, R>;

    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

impl<L, R> DerefMut for EitherTaskInput<L, R> {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.0
    }
}

impl<L, R> Encode for EitherTaskInput<L, R>
where
    L: Encode,
    R: Encode,
{
    fn encode<E: Encoder>(&self, encoder: &mut E) -> Result<(), EncodeError> {
        turbo_bincode::either::encode(self, encoder)
    }
}

impl<Context, L, R> Decode<Context> for EitherTaskInput<L, R>
where
    L: Decode<Context>,
    R: Decode<Context>,
{
    fn decode<D: Decoder<Context = Context>>(decoder: &mut D) -> Result<Self, DecodeError> {
        turbo_bincode::either::decode(decoder).map(Self)
    }
}

impl<L, R> TaskInput for EitherTaskInput<L, R>
where
    L: TaskInput,
    R: TaskInput,
{
    const MAY_NEED_RESOLVE: bool = L::MAY_NEED_RESOLVE || R::MAY_NEED_RESOLVE;

    fn resolve_input(&self) -> impl Future<Output = Result<Self>> + Send + '_ {
        self.as_ref().map_either(
            async |l| anyhow::Ok(Self(Either::Left(l.resolve_input().await?))),
            async |r| anyhow::Ok(Self(Either::Right(r.resolve_input().await?))),
        )
    }

    fn is_resolved(&self) -> bool {
        self.as_ref()
            .either(TaskInput::is_resolved, TaskInput::is_resolved)
    }

    fn is_transient(&self) -> bool {
        self.as_ref()
            .either(TaskInput::is_transient, TaskInput::is_transient)
    }
}

macro_rules! tuple_impls {
    ( $( $name:ident )+ ) => {
        impl<$($name: TaskInput),+> TaskInput for ($($name,)+)
        where $($name: TaskInput),+
        {
            const MAY_NEED_RESOLVE: bool = $($name::MAY_NEED_RESOLVE ||)+ false;

            #[allow(non_snake_case)]
            fn is_resolved(&self) -> bool {
                let ($($name,)+) = self;
                $($name.is_resolved() &&)+ true
            }

            #[allow(non_snake_case)]
            fn is_transient(&self) -> bool {
                let ($($name,)+) = self;
                $($name.is_transient() ||)+ false
            }

            #[allow(non_snake_case)]
            async fn resolve_input(&self) -> Result<Self> {
                let ($($name,)+) = self;
                Ok(($($name.resolve_input().await?,)+))
            }
        }
    };
}

// Implement `TaskInput` for all tuples of 1 to 12 elements.
tuple_impls! { A }
tuple_impls! { A B }
tuple_impls! { A B C }
tuple_impls! { A B C D }
tuple_impls! { A B C D E }
tuple_impls! { A B C D E F }
tuple_impls! { A B C D E F G }
tuple_impls! { A B C D E F G H }
tuple_impls! { A B C D E F G H I }
tuple_impls! { A B C D E F G H I J }
tuple_impls! { A B C D E F G H I J K }
tuple_impls! { A B C D E F G H I J K L }

#[cfg(test)]
mod tests {
    use turbo_rcstr::rcstr;

    use super::*;

    fn assert_task_input<T>(_: T)
    where
        T: TaskInput,
    {
    }

    #[test]
    fn test_no_fields() -> Result<()> {
        #[turbo_tasks::task_input]
        #[derive(Clone, Eq, PartialEq, Hash, Debug, Encode, Decode)]
        struct NoFields;

        assert_task_input(NoFields);
        Ok(())
    }

    #[tokio::test]
    async fn test_small_vec() -> Result<()> {
        let inline: SmallVec<[RcStr; 1]> = smallvec::smallvec![rcstr!("a")];
        assert_task_input(inline.clone());
        assert!(inline.is_resolved());
        assert!(!inline.is_transient());
        let resolved = inline.resolve_input().await?;
        assert_eq!(resolved, inline);
        assert!(!resolved.spilled());

        let spilled: SmallVec<[u32; 1]> = smallvec::smallvec![1, 2, 3];
        assert!(spilled.is_resolved());
        assert!(!spilled.is_transient());
        assert_eq!(spilled.resolve_input().await?, spilled);
        Ok(())
    }

    #[derive(Clone, Debug, PartialEq, Eq, Hash, Encode, Decode)]
    enum ResolvableInput {
        Resolved(u32),
        Unresolved(u32),
        Transient(u32),
    }

    impl TaskInput for ResolvableInput {
        const MAY_NEED_RESOLVE: bool = true;

        async fn resolve_input(&self) -> Result<Self> {
            Ok(match *self {
                Self::Unresolved(value) => Self::Resolved(value),
                ref value => value.clone(),
            })
        }

        fn is_resolved(&self) -> bool {
            !matches!(self, Self::Unresolved(_))
        }

        fn is_transient(&self) -> bool {
            matches!(self, Self::Transient(_))
        }
    }

    #[tokio::test]
    async fn test_boxed_slice() -> Result<()> {
        let boxed: Box<[ResolvableInput]> = Box::new([
            ResolvableInput::Resolved(1),
            ResolvableInput::Unresolved(2),
            ResolvableInput::Transient(3),
        ]);
        assert_task_input(boxed.clone());
        assert!(!boxed.is_resolved());
        assert!(boxed.is_transient());

        let resolved = boxed.resolve_input().await?;
        assert_eq!(
            &*resolved,
            &[
                ResolvableInput::Resolved(1),
                ResolvableInput::Resolved(2),
                ResolvableInput::Transient(3),
            ]
        );
        assert!(resolved.is_resolved());
        assert!(resolved.is_transient());

        let empty: Box<[ResolvableInput]> = Box::new([]);
        assert!(empty.is_resolved());
        assert!(!empty.is_transient());
        assert_eq!(empty.resolve_input().await?, empty);
        Ok(())
    }

    #[test]
    fn test_one_unnamed_field() -> Result<()> {
        #[turbo_tasks::task_input]
        #[derive(Clone, Eq, PartialEq, Hash, Debug, Encode, Decode)]
        struct OneUnnamedField(u32);

        assert_task_input(OneUnnamedField(42));
        Ok(())
    }

    #[test]
    fn test_multiple_unnamed_fields() -> Result<()> {
        #[turbo_tasks::task_input]
        #[derive(Clone, Eq, PartialEq, Hash, Debug, Encode, Decode)]
        struct MultipleUnnamedFields(u32, RcStr);

        assert_task_input(MultipleUnnamedFields(42, rcstr!("42")));
        Ok(())
    }

    #[test]
    fn test_one_named_field() -> Result<()> {
        #[turbo_tasks::task_input]
        #[derive(Clone, Eq, PartialEq, Hash, Debug, Encode, Decode)]
        struct OneNamedField {
            named: u32,
        }

        assert_task_input(OneNamedField { named: 42 });
        Ok(())
    }

    #[test]
    fn test_multiple_named_fields() -> Result<()> {
        #[turbo_tasks::task_input]
        #[derive(Clone, Eq, PartialEq, Hash, Debug, Encode, Decode)]
        struct MultipleNamedFields {
            named: u32,
            other: RcStr,
        }

        assert_task_input(MultipleNamedFields {
            named: 42,
            other: rcstr!("42"),
        });
        Ok(())
    }

    #[test]
    fn test_generic_field() -> Result<()> {
        #[turbo_tasks::task_input]
        #[derive(Clone, Eq, PartialEq, Hash, Debug, Encode, Decode)]
        struct GenericField<T>(T);

        assert_task_input(GenericField(42));
        assert_task_input(GenericField(rcstr!("42")));
        Ok(())
    }

    #[turbo_tasks::task_input]
    #[derive(Clone, Eq, PartialEq, Hash, Debug, Encode, Decode)]
    enum OneVariant {
        Variant,
    }

    #[test]
    fn test_one_variant() -> Result<()> {
        assert_task_input(OneVariant::Variant);
        Ok(())
    }

    #[test]
    fn test_multiple_variants() -> Result<()> {
        #[turbo_tasks::task_input]
        #[derive(Clone, PartialEq, Eq, Hash, Debug, Encode, Decode)]
        enum MultipleVariants {
            Variant1,
            Variant2,
        }

        assert_task_input(MultipleVariants::Variant2);
        Ok(())
    }

    #[turbo_tasks::task_input]
    #[derive(Clone, Eq, PartialEq, Hash, Debug, Encode, Decode)]
    enum MultipleVariantsAndHeterogeneousFields {
        Variant1,
        Variant2(u32),
        Variant3 { named: u32 },
        Variant4(u32, RcStr),
        Variant5 { named: u32, other: RcStr },
    }

    #[test]
    fn test_multiple_variants_and_heterogeneous_fields() -> Result<()> {
        assert_task_input(MultipleVariantsAndHeterogeneousFields::Variant5 {
            named: 42,
            other: rcstr!("42"),
        });
        Ok(())
    }

    #[test]
    fn test_nested_variants() -> Result<()> {
        #[turbo_tasks::task_input]
        #[derive(Clone, Eq, PartialEq, Hash, Debug, Encode, Decode)]
        enum NestedVariants {
            Variant1,
            Variant2(MultipleVariantsAndHeterogeneousFields),
            Variant3 { named: OneVariant },
            Variant4(OneVariant, RcStr),
            Variant5 { named: OneVariant, other: RcStr },
        }

        assert_task_input(NestedVariants::Variant5 {
            named: OneVariant::Variant,
            other: rcstr!("42"),
        });
        assert_task_input(NestedVariants::Variant2(
            MultipleVariantsAndHeterogeneousFields::Variant5 {
                named: 42,
                other: rcstr!("42"),
            },
        ));
        Ok(())
    }

    #[test]
    fn test_may_need_resolve() {
        type Unresolved = Vc<()>;
        type Resolved = ResolvedVc<()>;
        type Alias = (Option<Unresolved>,);

        #[turbo_tasks::task_input]
        #[derive(Clone, Eq, PartialEq, Hash, Debug, Encode, Decode)]
        struct Wrapper<T>(T);

        #[turbo_tasks::task_input(contains_unresolved_vcs)]
        #[derive(Clone, Eq, PartialEq, Hash, Debug, Encode, Decode)]
        struct VcCarrier(Unresolved);

        // Types that can never hold an unresolved `Vc`.
        const { assert!(!<()>::MAY_NEED_RESOLVE) };
        const { assert!(!<(RcStr, u32)>::MAY_NEED_RESOLVE) };
        const { assert!(!<(Vec<Resolved>, Option<Box<[RcStr]>>)>::MAY_NEED_RESOLVE) };
        const { assert!(!<Wrapper<Wrapper<RcStr>>>::MAY_NEED_RESOLVE) };
        const { assert!(!<(NestedOuter,)>::MAY_NEED_RESOLVE) };
        const { assert!(!<BTreeMap<RcStr, Resolved>>::MAY_NEED_RESOLVE) };

        // Anything that may hold one, including nested and aliased carriers.
        const { assert!(<Unresolved>::MAY_NEED_RESOLVE) };
        const { assert!(<(RcStr, Unresolved)>::MAY_NEED_RESOLVE) };
        const { assert!(<(RcStr, Vec<Option<Unresolved>>)>::MAY_NEED_RESOLVE) };
        const { assert!(<(Alias,)>::MAY_NEED_RESOLVE) };
        const { assert!(<(VcCarrier,)>::MAY_NEED_RESOLVE) };
        const { assert!(<Option<Box<VcCarrier>>>::MAY_NEED_RESOLVE) };
        const { assert!(<BTreeMap<RcStr, Unresolved>>::MAY_NEED_RESOLVE) };
        const { assert!(<EitherTaskInput<RcStr, Unresolved>>::MAY_NEED_RESOLVE) };

        // Hand-written impls whose values may be unresolved must opt in.
        const { assert!(ResolvableInput::MAY_NEED_RESOLVE) };
    }

    #[turbo_tasks::task_input]
    #[derive(Clone, Eq, PartialEq, Hash, Debug, Encode, Decode)]
    struct NestedOuter(OneVariant, NestedInner);

    #[turbo_tasks::task_input]
    #[derive(Clone, Eq, PartialEq, Hash, Debug, Encode, Decode)]
    struct NestedInner(Vec<RcStr>);

    #[test]
    fn test_may_need_resolve_recursive() {
        #[turbo_tasks::task_input]
        #[derive(Clone, Eq, PartialEq, Hash, Debug, Encode, Decode)]
        enum Tree {
            Leaf(RcStr),
            Node(Vec<Tree>),
        }

        const { assert!(!<(Tree,)>::MAY_NEED_RESOLVE) };
    }
}
