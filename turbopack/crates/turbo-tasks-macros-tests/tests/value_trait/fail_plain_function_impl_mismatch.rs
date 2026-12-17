#![feature(arbitrary_self_types)]
#![feature(arbitrary_self_types_pointers)]
#![allow(unexpected_cfgs)]

use turbo_tasks::Vc;

// A plain trait method must also be plain in every impl, and the other way around: the two
// kinds of methods have different signatures, so a mismatch doesn't compile.
#[turbo_tasks::value_trait]
trait MyTrait {
    #[turbo_tasks::plain_function]
    fn plain_in_trait(self: Vc<Self>) -> Vc<u32>;

    #[turbo_tasks::function]
    fn task_in_trait(self: Vc<Self>) -> Vc<u32>;
}

#[turbo_tasks::value]
struct MyStruct;

#[turbo_tasks::value_impl]
impl MyTrait for MyStruct {
    #[turbo_tasks::function]
    fn plain_in_trait(self: Vc<Self>) -> Vc<u32> {
        Vc::cell(1)
    }

    #[turbo_tasks::plain_function]
    fn task_in_trait(self: Vc<Self>) -> Vc<u32> {
        Vc::cell(2)
    }
}

fn main() {}
