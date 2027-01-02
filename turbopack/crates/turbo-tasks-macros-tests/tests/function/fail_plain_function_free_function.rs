#![feature(arbitrary_self_types)]
#![feature(arbitrary_self_types_pointers)]
#![allow(unexpected_cfgs)]

use turbo_tasks::Vc;

#[turbo_tasks::plain_function]
fn free_function() -> Vc<u32> {
    Vc::cell(1)
}

fn main() {}
