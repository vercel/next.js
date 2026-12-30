#![feature(arbitrary_self_types)]
#![feature(arbitrary_self_types_pointers)]
#![allow(unexpected_cfgs)]

use turbo_tasks::Vc;

#[turbo_tasks::value_trait]
trait MyTrait {
    #[turbo_tasks::function(skip_cell_serialization)]
    fn item(self: Vc<Self>) -> Vc<u32> {
        Vc::cell(42)
    }
}

#[turbo_tasks::value]
struct MyStruct;

#[turbo_tasks::value_impl]
impl MyTrait for MyStruct {}

fn main() {}
