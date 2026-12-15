//! [`CachedTaskType`]: the identity of a cached task, its function, `this` and argument, stored in
//! a single allocation behind the thin [`CachedTaskTypeArc`] pointer.
//!
//! Every persistent task keeps its task type alive (in its storage and the task cache), and every
//! task cache lookup hashes and compares task types, so their size and layout matter. Instead of an
//! `Arc` pointing at a struct that points at a separately boxed argument, the argument is stored
//! inline after a 16-byte header, preceded by `this` only when the call has one:
//!
//! ```text
//! CachedTaskTypeArc ──► [ count | has_this | native_fn | arg ... ]
//!                   or  [ count | has_this | native_fn | this | arg ... ]
//!                         └────────── header ─────────┘
//! ```
//!
//! The pointer stays one word, and the allocation stores no vtable: the argument type is fixed by
//! the function, so its [`ArgMeta`] holds the vtables needed to use the stored value as a
//! `dyn DynTaskInputs`.
//!
//! A task type is only ever created from a typed argument ([`CachedTaskTypeArc::new`]): call
//! sites keep the argument on the stack until a cache miss moves it into the allocation, and
//! decoding (see [`ArgMeta`]) decodes it straight into a new task type. There is deliberately no
//! constructor from a `Box<dyn DynTaskInputs>`, which would cost an extra allocation and copy.

use std::{
    any::{TypeId, type_name},
    fmt::{self, Debug, Display},
    hash::{BuildHasher, Hash},
    marker::PhantomData,
    ops::Deref,
    ptr::{self, DynMetadata, NonNull},
    sync::atomic::{self, AtomicU32, Ordering},
};

use bincode::{
    Decode, Encode,
    error::{DecodeError, EncodeError},
};
use turbo_bincode::{
    TurboBincodeDecode, TurboBincodeDecoder, TurboBincodeEncode, TurboBincodeEncoder,
    impl_decode_for_turbo_bincode_decode, impl_encode_for_turbo_bincode_encode, new_hash_encoder,
};
use turbo_tasks_hash::DeterministicHasher;

#[cfg(doc)]
use crate::macro_helpers::ArgMeta;
use crate::{RawVc, dyn_task_inputs::DynTaskInputs, macro_helpers::NativeFunction, registry};

/// The fixed-size prefix of every [`CachedTaskType`] allocation.
#[repr(C)]
struct Header {
    /// Reference count of the [`CachedTaskTypeArc`]s pointing at this allocation. Task types are
    /// referenced by a handful of owners (task storage, the task cache), so 32 bits are plenty;
    /// [`CachedTaskTypeArc::clone`] refuses to overflow it.
    count: AtomicU32,
    /// Whether the allocation stores a `this` value before the argument ([`WithThis`]). This is a
    /// property of the call, not of the function: e.g. a method that doesn't use `self` is called
    /// without `this` statically, but with it through a trait call.
    has_this: bool,
    native_fn: &'static NativeFunction,
}

/// The part after the [`Header`] for a call with `this`.
#[repr(C)]
struct WithThis<T> {
    this: RawVc,
    arg: T,
}

// `WithThis<T>` is used as a `dyn DynTaskInputs` only for its size, alignment and drop glue, but
// these impls make it one (`T` only implements the `dyn` versions of `Eq` and `Hash`).
impl<T: DynTaskInputs> PartialEq for WithThis<T> {
    fn eq(&self, other: &Self) -> bool {
        self.this == other.this
            && (&self.arg as &dyn DynTaskInputs) == (&other.arg as &dyn DynTaskInputs)
    }
}

impl<T: DynTaskInputs> Eq for WithThis<T> {}

impl<T: DynTaskInputs> Hash for WithThis<T> {
    fn hash<H: std::hash::Hasher>(&self, state: &mut H) {
        self.this.hash(state);
        (&self.arg as &dyn DynTaskInputs).hash(state);
    }
}

impl<T: DynTaskInputs> Debug for WithThis<T> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("WithThis")
            .field("this", &self.this)
            .field("arg", &self.arg)
            .finish()
    }
}

/// The type information a [`CachedTaskType`] needs about its argument type `T`, stored once per
/// function (in its [`ArgMeta`]) instead of once per allocation.
pub(crate) struct TaskTypeVtables {
    type_id: TypeId,
    type_name: &'static str,
    /// `T` as a `dyn DynTaskInputs`.
    arg: DynMetadata<dyn DynTaskInputs>,
    /// `WithThis<T>` as a `dyn DynTaskInputs`. Only its size, alignment and drop glue are used.
    with_this: DynMetadata<dyn DynTaskInputs>,
}

impl TaskTypeVtables {
    pub(crate) const fn new<T: DynTaskInputs>() -> Self {
        Self {
            type_id: TypeId::of::<T>(),
            type_name: type_name::<T>(),
            arg: ptr::metadata(ptr::null::<T>() as *const dyn DynTaskInputs),
            with_this: ptr::metadata(ptr::null::<WithThis<T>>() as *const dyn DynTaskInputs),
        }
    }
}

/// A normal task execution containing a native (rust) function. This type is passed into the
/// backend either to execute a function or to look up a cached result.
///
/// Only exists inside a [`CachedTaskTypeArc`] allocation (the fields are private), so it is always
/// used as `&CachedTaskType`, a reference that covers the whole allocation, including the argument.
///
/// The tail `T` is the argument for a call without `this`, or a `WithThis` holding `this` and the
/// argument. `#[repr(C)]` makes the layout of `CachedTaskType<T>` (allocated with the concrete
/// tail type) the same as the one the compiler computes for the unsized `CachedTaskType<dyn ..>`
/// from the tail's vtable: the fixed-size header at offset 0, then the tail at the header's size
/// rounded up to the tail's alignment.
#[repr(C)]
pub struct CachedTaskType<T: ?Sized = dyn DynTaskInputs> {
    header: Header,
    tail: T,
}

impl CachedTaskType {
    /// The function this task executes.
    pub fn native_fn(&self) -> &'static NativeFunction {
        self.header.native_fn
    }

    fn vtables(&self) -> &'static TaskTypeVtables {
        &self.native_fn().arg_meta.vtables
    }

    /// The `self` value of a method call, if any.
    pub fn this(&self) -> Option<RawVc> {
        if self.header.has_this {
            // SAFETY: with `has_this`, the tail is a `#[repr(C)]` `WithThis<_>`, which starts with
            // the `RawVc`.
            Some(unsafe { *ptr::from_ref(&self.tail).cast::<RawVc>() })
        } else {
            None
        }
    }

    /// The (resolved) arguments of the call.
    pub fn arg(&self) -> &dyn DynTaskInputs {
        if self.header.has_this {
            let vtable = self.vtables().arg;
            // `WithThis` is `#[repr(C)]`: the argument follows the `RawVc`, aligned for the
            // argument type.
            let offset = size_of::<RawVc>().next_multiple_of(vtable.align_of());
            let arg = ptr::from_ref(&self.tail).cast::<u8>().wrapping_add(offset);
            // SAFETY: the tail is a `WithThis<T>` for the argument type `T` described by `vtable`
            // (checked by `CachedTaskTypeArc::new`), and `arg` points at its `arg` field, inside
            // the memory `&self.tail` covers.
            unsafe { &*ptr::from_raw_parts(arg, vtable) }
        } else {
            &self.tail
        }
    }

    /// Get the name of the function. Equivalent to the
    /// [`Display`]/[`ToString::to_string`] implementation, but does not allocate a [`String`].
    pub fn get_name(&self) -> &'static str {
        self.native_fn().ty.name
    }

    /// Encodes this task type directly to a hasher, avoiding buffer allocation.
    ///
    /// This uses the same encoding logic as [`TurboBincodeEncode`] but writes
    /// directly to a [`DeterministicHasher`] instead of a buffer.
    pub fn hash_encode<H: DeterministicHasher>(&self, hasher: &mut H) {
        Self::hash_encode_components(self.native_fn(), self.this(), self.arg(), hasher);
    }

    /// Compute the hash of a task type from its individual components, matching the Hash impl.
    /// This avoids constructing a full CachedTaskType just to compute the hash.
    pub fn hash_from_components(
        hasher: &impl BuildHasher,
        native_fn: &'static NativeFunction,
        this: Option<RawVc>,
        arg: &dyn DynTaskInputs,
    ) -> u64 {
        use std::hash::Hasher;
        let mut state = hasher.build_hasher();
        native_fn.hash(&mut state);
        this.hash(&mut state);
        arg.hash(&mut state);
        state.finish()
    }

    /// Compute the deterministic hash for backing storage from components.
    ///
    /// This mirrors the logic in [`CachedTaskType::hash_encode`] but works with
    /// borrowed components, avoiding the need to construct a full [`CachedTaskType`].
    pub fn hash_encode_components<H: DeterministicHasher>(
        native_fn: &'static NativeFunction,
        this: Option<RawVc>,
        arg: &dyn DynTaskInputs,
        hasher: &mut H,
    ) {
        let fn_id = registry::get_function_id(native_fn);
        {
            let mut encoder = new_hash_encoder(hasher);
            Encode::encode(&fn_id, &mut encoder).expect("fn_id encoding should not fail");
            Encode::encode(&this, &mut encoder).expect("this encoding should not fail");
        }
        (native_fn.arg_meta.hash_encode)(arg, hasher);
    }

    /// Check equality of components against this CachedTaskType.
    pub fn eq_components(
        &self,
        native_fn: &'static NativeFunction,
        this: Option<RawVc>,
        arg: &dyn DynTaskInputs,
    ) -> bool {
        ptr::eq(self.native_fn(), native_fn) && self.this() == this && *self.arg() == *arg
    }
}

impl PartialEq for CachedTaskType {
    fn eq(&self, other: &Self) -> bool {
        self.eq_components(other.native_fn(), other.this(), other.arg())
    }
}

impl Eq for CachedTaskType {}

impl Hash for CachedTaskType {
    fn hash<H: std::hash::Hasher>(&self, state: &mut H) {
        self.native_fn().hash(state);
        self.this().hash(state);
        self.arg().hash(state);
    }
}

impl Debug for CachedTaskType {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CachedTaskType")
            .field("native_fn", &self.native_fn())
            .field("this", &self.this())
            .field("arg", &self.arg())
            .finish()
    }
}

impl Display for CachedTaskType {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.get_name())
    }
}

/// A reference-counted, one-word pointer to a [`CachedTaskType`], which it owns together with its
/// argument in a single allocation (see the module docs).
///
/// Like `triomphe::Arc` it has no weak count. Equality and hashing are by value, so it can key
/// the task cache.
pub struct CachedTaskTypeArc {
    ptr: NonNull<Header>,
    _owns: PhantomData<CachedTaskType>,
}

// SAFETY: the pointee is only accessed through shared references and an atomic reference count,
// and its argument is `Send + Sync` (a `DynTaskInputs` bound).
unsafe impl Send for CachedTaskTypeArc {}
// SAFETY: see above.
unsafe impl Sync for CachedTaskTypeArc {}

impl CachedTaskTypeArc {
    /// Allocates a task type holding `arg`.
    ///
    /// # Panics
    ///
    /// If `T` isn't the argument type of `native_fn` (see [`ArgMeta`]), whose vtables are used to
    /// access the stored argument.
    pub fn new<T: DynTaskInputs>(
        native_fn: &'static NativeFunction,
        this: Option<RawVc>,
        arg: T,
    ) -> Self {
        if native_fn.arg_meta.vtables.type_id != TypeId::of::<T>() {
            arg_type_mismatch(native_fn, type_name::<T>());
        }
        let header = Header {
            count: AtomicU32::new(1),
            has_this: this.is_some(),
            native_fn,
        };
        // The header is the first field of the `#[repr(C)]` `CachedTaskType<_>`.
        let ptr = match this {
            Some(this) => NonNull::from(Box::leak(Box::new(CachedTaskType {
                header,
                tail: WithThis { this, arg },
            })))
            .cast::<Header>(),
            None => NonNull::from(Box::leak(Box::new(CachedTaskType { header, tail: arg })))
                .cast::<Header>(),
        };
        Self {
            ptr,
            _owns: PhantomData,
        }
    }

    fn header(&self) -> &Header {
        // SAFETY: the allocation stays alive while `self` holds a reference, and starts with a
        // `Header`.
        unsafe { self.ptr.as_ref() }
    }

    /// A pointer to the whole, dynamically sized `CachedTaskType`, with the provenance of the
    /// allocation.
    fn as_ptr(&self) -> *mut CachedTaskType {
        let header = self.header();
        let vtables = &header.native_fn.arg_meta.vtables;
        let tail = if header.has_this {
            vtables.with_this
        } else {
            vtables.arg
        };
        ptr::from_raw_parts_mut(self.ptr.as_ptr(), tail)
    }

    pub fn count(&self) -> usize {
        self.header().count.load(Ordering::Relaxed) as usize
    }

    pub fn ptr_eq(a: &Self, b: &Self) -> bool {
        a.ptr == b.ptr
    }
}

/// The failure path of the argument type check in [`CachedTaskTypeArc::new`]. Kept out of line and
/// non-generic, so the panic message formatting isn't duplicated into every instance of `new`.
#[cold]
#[inline(never)]
#[track_caller]
fn arg_type_mismatch(native_fn: &'static NativeFunction, arg_type_name: &'static str) -> ! {
    panic!(
        "task type for {} created with argument type {}, expected {}",
        native_fn.ty.global_name, arg_type_name, native_fn.arg_meta.vtables.type_name,
    );
}

impl Clone for CachedTaskTypeArc {
    fn clone(&self) -> Self {
        // Relaxed is enough, like `Arc::clone`: a new reference can only be created from an
        // existing one, which keeps the allocation alive.
        //
        // Unlike `Arc::clone`, which increments unconditionally and aborts past a threshold, this
        // never increments a saturated count: the count can't wrap around to free a live
        // allocation, however many clones race or overflow panics are caught.
        let result =
            self.header()
                .count
                .try_update(Ordering::Relaxed, Ordering::Relaxed, |count| {
                    count.checked_add(1)
                });
        if result.is_err() {
            panic!("CachedTaskTypeArc reference count overflow");
        }
        Self {
            ptr: self.ptr,
            _owns: PhantomData,
        }
    }
}

impl Drop for CachedTaskTypeArc {
    fn drop(&mut self) {
        // Release/Acquire like `Arc::drop`, so every use of the value happens before it is freed.
        if self.header().count.fetch_sub(1, Ordering::Release) != 1 {
            return;
        }
        atomic::fence(Ordering::Acquire);
        // SAFETY: this was the last reference. The allocation was made by `Box` for a
        // `CachedTaskType<T>` or `CachedTaskType<WithThis<T>>`, which has the layout of the
        // unsized `CachedTaskType` that `as_ptr` describes with the matching vtable, so `Box`
        // can drop the tail through it and free the allocation.
        drop(unsafe { Box::from_raw(self.as_ptr()) });
    }
}

impl Deref for CachedTaskTypeArc {
    type Target = CachedTaskType;

    fn deref(&self) -> &CachedTaskType {
        // SAFETY: the allocation is alive while `self` exists and is only mutated through the
        // atomic count.
        unsafe { &*self.as_ptr() }
    }
}

impl AsRef<CachedTaskType> for CachedTaskTypeArc {
    fn as_ref(&self) -> &CachedTaskType {
        self
    }
}

impl std::borrow::Borrow<CachedTaskType> for CachedTaskTypeArc {
    fn borrow(&self) -> &CachedTaskType {
        self
    }
}

impl PartialEq for CachedTaskTypeArc {
    fn eq(&self, other: &Self) -> bool {
        Self::ptr_eq(self, other) || **self == **other
    }
}

impl Eq for CachedTaskTypeArc {}

impl Hash for CachedTaskTypeArc {
    fn hash<H: std::hash::Hasher>(&self, state: &mut H) {
        (**self).hash(state);
    }
}

impl Debug for CachedTaskTypeArc {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        Debug::fmt(&**self, f)
    }
}

impl Display for CachedTaskTypeArc {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        Display::fmt(&**self, f)
    }
}

impl TurboBincodeEncode for CachedTaskTypeArc {
    fn encode(&self, encoder: &mut TurboBincodeEncoder) -> Result<(), EncodeError> {
        let native_fn = self.native_fn();
        Encode::encode(&registry::get_function_id(native_fn), encoder)?;
        Encode::encode(&self.this(), encoder)?;
        (native_fn.arg_meta.bincode.0)(self.arg(), encoder)?;
        Ok(())
    }
}

impl<Context> TurboBincodeDecode<Context> for CachedTaskTypeArc {
    fn decode(decoder: &mut TurboBincodeDecoder) -> Result<Self, DecodeError> {
        let native_fn = registry::get_native_function(Decode::decode(decoder)?);
        let this = Decode::decode(decoder)?;
        // Decodes the argument with its concrete type and moves it into the new task type.
        (native_fn.arg_meta.bincode.1)(decoder, native_fn, this)
    }
}

impl_encode_for_turbo_bincode_encode!(CachedTaskTypeArc);
impl_decode_for_turbo_bincode_decode!(CachedTaskTypeArc);
bincode::impl_borrow_decode!(CachedTaskTypeArc);

#[cfg(test)]
mod tests {
    use std::{
        collections::hash_map::RandomState,
        hash::BuildHasher,
        sync::atomic::{AtomicUsize, Ordering},
    };

    use bincode::Encode;
    use turbo_bincode::{new_turbo_bincode_decoder, new_turbo_bincode_encoder};

    use super::{CachedTaskTypeArc, Header};
    use crate::{
        RawVc, TaskId,
        dyn_task_inputs::DynTaskInputs,
        macro_helpers::{ArgMeta, NativeFunction, into_task_fn},
    };

    fn dummy_fn() {}

    /// Declares a function whose argument type is `$ty`. Only `FN` can encode and decode its
    /// argument.
    macro_rules! fn_with_arg {
        ($name:ident: $ty:ty, $arg_meta:expr) => {
            static $name: NativeFunction = NativeFunction::new(
                stringify!($name),
                stringify!($name),
                $arg_meta,
                &into_task_fn(dummy_fn),
                false,
                false,
                false,
            );
        };
        ($name:ident: $ty:ty) => {
            fn_with_arg!($name: $ty, ArgMeta::without_serialization::<$ty>());
        };
    }

    fn_with_arg!(FN: (i32, String), ArgMeta::new::<(i32, String)>());

    fn this() -> Option<RawVc> {
        Some(RawVc::task_output(TaskId::new(1).unwrap()))
    }

    /// Runs `check` for a call without `this` and for one with it.
    fn both_layouts(check: impl Fn(Option<RawVc>)) {
        check(None);
        check(this());
    }

    #[test]
    fn sizes() {
        // count + `has_this` (padded), then `native_fn`: 16 bytes on 64-bit targets.
        assert_eq!(size_of::<Header>(), size_of::<u64>() + size_of::<usize>());
        assert_eq!(size_of::<CachedTaskTypeArc>(), size_of::<usize>());
        assert_eq!(size_of::<Option<CachedTaskTypeArc>>(), size_of::<usize>());
    }

    #[test]
    fn accessors_and_equality() {
        both_layouts(|this| {
            let a = CachedTaskTypeArc::new(&FN, this, (7i32, String::from("seven")));
            let b = CachedTaskTypeArc::new(&FN, this, (7i32, String::from("seven")));
            assert_eq!(a, b);
            assert!(!CachedTaskTypeArc::ptr_eq(&a, &b));
            let rs = RandomState::new();
            assert_eq!(rs.hash_one(&a), rs.hash_one(&b));
            assert!(std::ptr::eq(a.native_fn(), &FN));
            assert_eq!(a.this(), this);
            assert!(a.eq_components(&FN, this, &(7i32, String::from("seven"))));
            assert!(!a.eq_components(&FN, this, &(8i32, String::from("seven"))));
        });
        assert_ne!(
            CachedTaskTypeArc::new(&FN, None, (7i32, String::from("seven"))),
            CachedTaskTypeArc::new(&FN, this(), (7i32, String::from("seven")))
        );
    }

    #[test]
    #[should_panic(expected = "created with argument type")]
    #[cfg_attr(target_family = "wasm", ignore = "no unwinding on wasm")]
    fn rejects_the_wrong_argument_type() {
        CachedTaskTypeArc::new(&FN, None, (7i32,));
    }

    #[test]
    fn decodes_into_the_allocation() {
        both_layouts(|this| {
            let arg = (7i32, String::from("seven"));
            let mut buffer = Vec::new();
            arg.encode(&mut new_turbo_bincode_encoder(&mut buffer))
                .unwrap();
            let decoded =
                (FN.arg_meta.bincode.1)(&mut new_turbo_bincode_decoder(&buffer), &FN, this)
                    .unwrap();
            assert_eq!(decoded, CachedTaskTypeArc::new(&FN, this, arg.clone()));
            assert_eq!(decoded.count(), 1);
        });
    }

    fn_with_arg!(FN_ZST: ());

    #[test]
    fn zero_sized_arguments() {
        both_layouts(|this| {
            let task = CachedTaskTypeArc::new(&FN_ZST, this, ());
            assert_eq!(task, CachedTaskTypeArc::new(&FN_ZST, this, ()));
            assert_eq!(task.this(), this);
            assert_eq!(size_of_val(task.arg()), 0);
        });
    }

    #[derive(Debug, PartialEq, Eq, Hash)]
    #[repr(align(64))]
    struct OverAligned([u8; 64]);

    #[derive(Debug, PartialEq, Eq, Hash)]
    #[repr(align(64))]
    struct OverAlignedZst;

    fn_with_arg!(FN_OVER_ALIGNED: OverAligned);
    fn_with_arg!(FN_OVER_ALIGNED_ZST: OverAlignedZst);

    #[test]
    fn over_aligned_arguments() {
        both_layouts(|this| {
            let task = CachedTaskTypeArc::new(&FN_OVER_ALIGNED, this, OverAligned([3; 64]));
            let arg: *const dyn DynTaskInputs = task.arg();
            assert_eq!(arg.cast::<u8>().addr() % 64, 0);
            assert_eq!(task.this(), this);
            assert!(task.eq_components(&FN_OVER_ALIGNED, this, &OverAligned([3; 64])));

            let task = CachedTaskTypeArc::new(&FN_OVER_ALIGNED_ZST, this, OverAlignedZst);
            let arg: *const dyn DynTaskInputs = task.arg();
            assert_eq!(size_of_val(task.arg()), 0);
            assert_eq!(arg.cast::<u8>().addr() % 64, 0);
            assert_eq!(task.this(), this);
            assert!(task.eq_components(&FN_OVER_ALIGNED_ZST, this, &OverAlignedZst));
        });
    }

    static DROPS: AtomicUsize = AtomicUsize::new(0);

    #[derive(Debug, PartialEq, Eq, Hash)]
    struct CountsDrops(Vec<u32>);

    impl Drop for CountsDrops {
        fn drop(&mut self) {
            DROPS.fetch_add(1, Ordering::SeqCst);
        }
    }

    fn_with_arg!(FN_COUNTS_DROPS: CountsDrops);

    #[test]
    fn drops_the_argument_once_after_the_last_reference() {
        both_layouts(|this| {
            DROPS.store(0, Ordering::SeqCst);
            let task = CachedTaskTypeArc::new(&FN_COUNTS_DROPS, this, CountsDrops(vec![1, 2, 3]));
            let clone = task.clone();
            assert_eq!(task.count(), 2);
            drop(task);
            assert_eq!(clone.count(), 1);
            assert_eq!(DROPS.load(Ordering::SeqCst), 0);
            drop(clone);
            assert_eq!(DROPS.load(Ordering::SeqCst), 1);
        });
    }

    fn_with_arg!(FN_U64_STRING: (u64, String));

    #[test]
    fn clones_across_threads() {
        let task = CachedTaskTypeArc::new(&FN_U64_STRING, this(), (1u64, String::from("x")));
        std::thread::scope(|scope| {
            for _ in 0..4 {
                let task = task.clone();
                scope.spawn(move || {
                    for _ in 0..10 {
                        let clone = task.clone();
                        assert!(clone.eq_components(
                            &FN_U64_STRING,
                            this(),
                            &(1u64, String::from("x"))
                        ));
                    }
                });
            }
        });
        assert_eq!(task.count(), 1);
    }
}
