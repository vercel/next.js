#![feature(arbitrary_self_types)]
#![feature(arbitrary_self_types_pointers)]
#![allow(unexpected_cfgs)]

use turbo_tasks::Vc;

#[turbo_tasks::value_trait]
trait MyTrait {
    #[turbo_tasks::function]
    #[turbo_tasks::plain_function]
    fn item(self: Vc<Self>) -> Vc<u32>;
}

fn main() {}
