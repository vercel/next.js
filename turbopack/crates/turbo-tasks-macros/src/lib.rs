#![allow(internal_features)]
#![feature(proc_macro_diagnostic)]
#![feature(allow_internal_unstable)]

mod assert_fields;
mod derive;
mod func;
mod function_macro;
mod global_name;
mod primitive_macro;
mod task_input_attr_macro;
mod value_impl_macro;
mod value_macro;
mod value_trait_macro;

mod expand;
mod ident;
mod primitive_input;
mod self_filter;
mod turbofmt_macro;
mod value_trait_arguments;

use proc_macro::TokenStream;
use proc_macro_error::proc_macro_error;

#[proc_macro_derive(NonLocalValue, attributes(turbo_tasks))]
pub fn derive_non_local_value_attr(input: TokenStream) -> TokenStream {
    derive::derive_non_local_value(input)
}

#[proc_macro_derive(OperationValue, attributes(turbo_tasks))]
pub fn derive_operation_value_attr(input: TokenStream) -> TokenStream {
    derive::derive_operation_value(input)
}

#[proc_macro_derive(ValueDebug, attributes(turbo_tasks))]
pub fn derive_value_debug_attr(input: TokenStream) -> TokenStream {
    derive::derive_value_debug(input)
}

#[proc_macro_derive(ValueDebugFormat, attributes(turbo_tasks))]
pub fn derive_value_debug_format_attr(input: TokenStream) -> TokenStream {
    derive::derive_value_debug_format(input)
}

#[proc_macro_derive(DeterministicHash, attributes(turbo_tasks))]
pub fn derive_deterministic_hash(input: TokenStream) -> TokenStream {
    derive::derive_deterministic_hash(input)
}

/// Derive macro for `ValueToString`. Also generates `ValueToStringify for &T`.
#[doc = include_str!("../../turbo-tasks/FORMATTING.md")]
#[proc_macro_derive(ValueToString, attributes(value_to_string))]
pub fn derive_value_to_string(input: TokenStream) -> TokenStream {
    derive::value_to_string_macro::derive_value_to_string(input)
}

/// <!--
/// Documentation for this macro is available on the re-export:
/// <https://turbopack-rust-docs.vercel.sh/rustdoc/turbo_tasks/attr.task_storage.html>
/// -->
#[proc_macro_attribute]
pub fn task_storage(_args: TokenStream, input: TokenStream) -> TokenStream {
    derive::task_storage(input)
}

/// <!--
/// Documentation for this macro is available on the re-export:
/// <https://turbopack-rust-docs.vercel.sh/rustdoc/turbo_tasks/attr.value.html>
/// -->
#[allow_internal_unstable(min_specialization, into_future, trivial_bounds)]
#[proc_macro_error]
#[proc_macro_attribute]
pub fn value(args: TokenStream, input: TokenStream) -> TokenStream {
    value_macro::value(args, input)
}

#[proc_macro_attribute]
pub fn task_input(args: TokenStream, input: TokenStream) -> TokenStream {
    task_input_attr_macro::task_input(args, input)
}

/// <!--
/// Documentation for this macro is available on the re-export:
/// <https://turbopack-rust-docs.vercel.sh/rustdoc/turbo_tasks/attr.value_trait.html>
/// -->
#[allow_internal_unstable(min_specialization, into_future, trivial_bounds)]
#[proc_macro_error]
#[proc_macro_attribute]
pub fn value_trait(args: TokenStream, input: TokenStream) -> TokenStream {
    value_trait_macro::value_trait(args, input)
}

#[allow_internal_unstable(min_specialization, into_future, trivial_bounds)]
#[proc_macro_error]
#[proc_macro_attribute]
pub fn function(args: TokenStream, input: TokenStream) -> TokenStream {
    function_macro::function(args, input)
}

/// Only valid on methods of a `#[turbo_tasks::value_trait]` trait and its
/// `#[turbo_tasks::value_impl]` implementations, which handle the attribute themselves. Used
/// anywhere else, it reports an error.
#[proc_macro_error]
#[proc_macro_attribute]
pub fn plain_function(_args: TokenStream, input: TokenStream) -> TokenStream {
    proc_macro_error::emit_call_site_error!(
        "#[turbo_tasks::plain_function] is only supported on methods of a \
         #[turbo_tasks::value_trait] trait and its #[turbo_tasks::value_impl] implementations, \
         use a plain `async fn` instead"
    );
    input
}

#[allow_internal_unstable(min_specialization, into_future, trivial_bounds)]
#[proc_macro_error]
#[proc_macro_attribute]
pub fn test_tt(_args: TokenStream, input: TokenStream) -> TokenStream {
    derive::derive_value_debug(input)
}

#[allow_internal_unstable(min_specialization, into_future, trivial_bounds)]
#[proc_macro_error]
#[proc_macro_attribute]
pub fn value_impl(args: TokenStream, input: TokenStream) -> TokenStream {
    value_impl_macro::value_impl(args, input)
}

#[allow_internal_unstable(min_specialization, into_future, trivial_bounds)]
#[proc_macro_error]
#[proc_macro]
pub fn primitive(input: TokenStream) -> TokenStream {
    primitive_macro::primitive(input)
}

/// Async format macro. Returns `impl Future<Output = Result<RcStr>>`.
///
/// ```ignore
/// let s: RcStr = turbofmt!("asset {} in path {}", asset.ident(), base_path).await?;
/// ```
#[doc = include_str!("../../turbo-tasks/FORMATTING.md")]
#[proc_macro]
pub fn turbofmt(input: TokenStream) -> TokenStream {
    turbofmt_macro::turbofmt(input)
}

/// Async bail macro. Resolves arguments then calls `anyhow::bail!()`.
///
/// ```ignore
/// turbobail!("asset {} is not in path {}", asset.ident(), base_path);
/// ```
#[doc = include_str!("../../turbo-tasks/FORMATTING.md")]
#[proc_macro]
pub fn turbobail(input: TokenStream) -> TokenStream {
    turbofmt_macro::turbobail(input)
}
