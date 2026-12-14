#![feature(arbitrary_self_types)]
#![feature(arbitrary_self_types_pointers)]
#![allow(dead_code)]
#![allow(unexpected_cfgs)]

use anyhow::Result;
use turbo_tasks::{ResolvedVc, Vc};

#[turbo_tasks::value_trait]
trait MyTrait {
    #[turbo_tasks::plain_function]
    fn by_vc(self: Vc<Self>, value: ResolvedVc<u32>) -> Vc<u32>;

    #[turbo_tasks::plain_function]
    fn by_ref(&self, _unused: u32) -> Vc<u32>;
}

#[turbo_tasks::value]
struct MyStruct;

#[turbo_tasks::value_impl]
impl MyTrait for MyStruct {
    #[turbo_tasks::plain_function]
    fn by_vc(self: Vc<Self>, value: ResolvedVc<u32>) -> Vc<u32> {
        *value
    }

    #[turbo_tasks::plain_function]
    fn by_ref(&self, _unused: u32) -> Vc<u32> {
        Vc::cell(1)
    }
}

// Inline methods return a future, on concrete and on trait `Vc`s, and their `ResolvedVc`
// arguments take a `Vc`.
async fn caller(concrete: Vc<MyStruct>, dynamic: Vc<Box<dyn MyTrait>>) -> Result<()> {
    let _: Vc<u32> = concrete.by_vc(Vc::cell(1)).await?;
    let _: Vc<u32> = concrete.by_ref(2).await?;
    let _: Vc<u32> = dynamic.by_vc(Vc::cell(3)).await?;
    let _: Vc<u32> = dynamic.by_ref(4).await?;
    Ok(())
}

fn main() {}
