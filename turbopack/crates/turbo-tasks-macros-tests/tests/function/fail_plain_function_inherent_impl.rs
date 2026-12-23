#![feature(arbitrary_self_types)]
#![feature(arbitrary_self_types_pointers)]
#![allow(unexpected_cfgs)]

use turbo_tasks::Vc;

#[turbo_tasks::value]
struct ExampleStruct;

#[turbo_tasks::value_impl]
impl ExampleStruct {
    #[turbo_tasks::plain_function]
    fn method(self: Vc<Self>) -> Vc<u32> {
        Vc::cell(1)
    }
}

fn main() {}
