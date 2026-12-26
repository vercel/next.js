#![feature(arbitrary_self_types)]
#![feature(arbitrary_self_types_pointers)]
#![allow(clippy::needless_return)] // tokio macro-generated code doesn't respect this

//! `#[turbo_tasks::plain_function]` trait methods: dynamic dispatch that runs the
//! implementation inside the calling task, without creating a task for it.

use std::sync::atomic::{AtomicU32, Ordering};

use anyhow::Result;
use turbo_tasks::{ResolvedVc, State, Vc};
use turbo_tasks_testing::{Registration, register, run_once};

static REGISTRATION: Registration = register!();

#[turbo_tasks::value_trait]
trait Shape {
    #[turbo_tasks::plain_function]
    fn area(self: Vc<Self>, scale: u32) -> Vc<u32>;

    /// Reads `self` through `&self`.
    #[turbo_tasks::plain_function]
    fn side(&self) -> Vc<u32>;

    /// Takes a `ResolvedVc` argument, and an argument the implementations don't use.
    #[turbo_tasks::plain_function]
    fn add(self: Vc<Self>, value: ResolvedVc<u32>, unused: Vc<u32>) -> Vc<u32>;

    /// A default implementation, which calls another plain function.
    #[turbo_tasks::plain_function]
    async fn double_area(self: Vc<Self>) -> Result<Vc<u32>> {
        let area = *self.area(1).await?.await?;
        Ok(Vc::cell(area * 2))
    }
}

#[turbo_tasks::value(evict = "never")]
struct Square {
    side: State<u32>,
}

#[turbo_tasks::value_impl]
impl Shape for Square {
    #[turbo_tasks::plain_function]
    async fn area(self: Vc<Self>, scale: u32) -> Result<Vc<u32>> {
        let side = self.await?.side.get();
        Ok(Vc::cell(side * side * scale))
    }

    #[turbo_tasks::plain_function]
    fn side(&self) -> Vc<u32> {
        Vc::cell(self.side.get())
    }

    #[turbo_tasks::plain_function]
    async fn add(self: Vc<Self>, value: ResolvedVc<u32>, _unused: Vc<u32>) -> Result<Vc<u32>> {
        let side = self.await?.side.get();
        Ok(Vc::cell(side + *value.await?))
    }
}

#[turbo_tasks::value]
struct Rectangle {
    width: u32,
    height: u32,
}

#[turbo_tasks::value_impl]
impl Shape for Rectangle {
    #[turbo_tasks::plain_function]
    async fn area(self: Vc<Self>, scale: u32) -> Result<Vc<u32>> {
        let this = self.await?;
        Ok(Vc::cell(this.width * this.height * scale))
    }

    #[turbo_tasks::plain_function]
    fn side(&self) -> Vc<u32> {
        Vc::cell(self.width)
    }

    #[turbo_tasks::plain_function]
    async fn add(self: Vc<Self>, value: ResolvedVc<u32>, _unused: Vc<u32>) -> Result<Vc<u32>> {
        Ok(Vc::cell(self.await?.width + *value.await?))
    }

    #[turbo_tasks::plain_function]
    async fn double_area(self: Vc<Self>) -> Result<Vc<u32>> {
        let area = *self.area(1).await?.await?;
        Ok(Vc::cell(area * 2 + 1))
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn dispatch() {
    run_once(&REGISTRATION, || async {
        dispatch_operation().read_strongly_consistent().await?;
        anyhow::Ok(())
    })
    .await
    .unwrap()
}

#[turbo_tasks::function(operation, root)]
async fn dispatch_operation() -> Result<Vc<()>> {
    let square = Square {
        side: State::new(3),
    }
    .cell();
    let rectangle = Rectangle {
        width: 2,
        height: 5,
    }
    .cell();

    // Static dispatch on the concrete type.
    assert_eq!(*square.area(2).await?.await?, 18);
    assert_eq!(*rectangle.area(1).await?.await?, 10);
    // An unused argument isn't resolved, so the failing task behind it doesn't matter.
    assert_eq!(*square.add(forty(), failing()).await?.await?, 43);

    // Dynamic dispatch on the trait.
    let shapes: [Vc<Box<dyn Shape>>; 2] = [Vc::upcast(square), Vc::upcast(rectangle)];
    let mut areas = Vec::new();
    let mut sides = Vec::new();
    let mut sums = Vec::new();
    let mut doubled = Vec::new();
    for shape in shapes {
        areas.push(*shape.area(1).await?.await?);
        sides.push(*shape.side().await?.await?);
        // An unresolved argument, resolved before the `ResolvedVc` parameter receives it, and
        // an unused one, which isn't resolved.
        sums.push(*shape.add(forty(), failing()).await?.await?);
        doubled.push(*shape.double_area().await?.await?);
    }
    assert_eq!(areas, [9, 10]);
    assert_eq!(sides, [3, 2]);
    assert_eq!(sums, [43, 42]);
    // The default implementation, and an override of it.
    assert_eq!(doubled, [18, 21]);

    Ok(Vc::cell(()))
}

#[turbo_tasks::function]
fn forty() -> Vc<u32> {
    Vc::cell(40)
}

#[turbo_tasks::function]
fn failing() -> Result<Vc<u32>> {
    anyhow::bail!("an unused argument was resolved")
}

/// Counts executions of [`Counted::count`], to tell plain function calls (every call runs the body)
/// from task calls (cached). Only `not_cached` uses it: `cargo test` runs the tests of a binary in
/// parallel threads, so a counter that other tests also bump would make the count flaky.
static COUNT_CALLS: AtomicU32 = AtomicU32::new(0);

#[turbo_tasks::value_trait]
trait Count {
    #[turbo_tasks::plain_function]
    fn count(self: Vc<Self>) -> Vc<u32>;
}

#[turbo_tasks::value]
struct Counted;

#[turbo_tasks::value_impl]
impl Count for Counted {
    #[turbo_tasks::plain_function]
    fn count(self: Vc<Self>) -> Vc<u32> {
        Vc::cell(COUNT_CALLS.fetch_add(1, Ordering::SeqCst) + 1)
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn not_cached() {
    run_once(&REGISTRATION, || async {
        let before = COUNT_CALLS.load(Ordering::SeqCst);
        count_twice(Counted.resolved_cell())
            .read_strongly_consistent()
            .await?;
        // A task call with the same arguments would have run the body once.
        assert_eq!(COUNT_CALLS.load(Ordering::SeqCst) - before, 2);
        anyhow::Ok(())
    })
    .await
    .unwrap()
}

#[turbo_tasks::function(operation, root)]
async fn count_twice(counted: ResolvedVc<Counted>) -> Result<Vc<()>> {
    let counter: Vc<Box<dyn Count>> = Vc::upcast(*counted);
    let first = *counter.count().await?.await?;
    let second = *counter.count().await?.await?;
    assert_eq!(second, first + 1);
    Ok(Vc::cell(()))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn invalidates_caller() {
    run_once(&REGISTRATION, || async {
        let square = Square {
            side: State::new(2),
        }
        .resolved_cell();
        let output = area_of(square);
        assert_eq!(*output.read_strongly_consistent().await?, 4);

        // The plain function body read the square's state, so the caller depends on it.
        square.await?.side.set(5);
        assert_eq!(*output.read_strongly_consistent().await?, 25);
        anyhow::Ok(())
    })
    .await
    .unwrap()
}

#[turbo_tasks::function(operation, root)]
async fn area_of(square: ResolvedVc<Square>) -> Result<Vc<u32>> {
    let shape: Vc<Box<dyn Shape>> = Vc::upcast(*square);
    Ok(Vc::cell(*shape.area(1).await?.await?))
}
