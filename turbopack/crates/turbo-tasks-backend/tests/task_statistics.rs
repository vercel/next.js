#![feature(arbitrary_self_types)]
#![feature(arbitrary_self_types_pointers)]
#![allow(clippy::needless_return)] // tokio macro-generated code doesn't respect this

use std::future::IntoFuture;

use anyhow::Result;
use serde_json::json;
use turbo_tasks::{ResolvedVc, State, Vc};
use turbo_tasks_testing::{Registration, register, run_without_cache_check};

static REGISTRATION: Registration = register!();

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_simple_task() -> Result<()> {
    run_without_cache_check(&REGISTRATION, async move {
        #[turbo_tasks::function(operation, root)]
        async fn operation() -> Result<Vc<()>> {
            enable_stats();
            for i in 0..10 {
                double(i).await.unwrap();
                // use cached results
                double(i).await.unwrap();
            }
            for i in 0..5 {
                double(i).await.unwrap();
            }
            Ok(Vc::cell(()))
        }

        operation().read_strongly_consistent().await?;
        assert_eq!(
            stats_json(),
            json!({
                "task_statistics::double": {
                    "cache_miss": 10,
                    "cache_hit": 15,
                },
            })
        );
        Ok(())
    })
    .await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_await_same_vc_multiple_times() -> Result<()> {
    run_without_cache_check(&REGISTRATION, async move {
        #[turbo_tasks::function(operation, root)]
        async fn operation() -> Result<Vc<()>> {
            enable_stats();
            let dvc = double(0);
            // this is awaited multiple times, but only resolved once
            tokio::try_join!(dvc.into_future(), dvc.into_future()).unwrap();
            dvc.await.unwrap();
            Ok(Vc::cell(()))
        }

        operation().read_strongly_consistent().await?;
        assert_eq!(
            stats_json(),
            json!({
                "task_statistics::double": {
                    "cache_miss": 1,
                    "cache_hit": 0,
                },
            })
        );
        Ok(())
    })
    .await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_vc_receiving_task() -> Result<()> {
    run_without_cache_check(&REGISTRATION, async move {
        #[turbo_tasks::function(operation, root)]
        async fn operation() -> Result<Vc<()>> {
            enable_stats();
            for i in 0..10 {
                let dvc = double(i);
                double_vc(dvc).await.unwrap();
                // use cached results
                double_vc(dvc).await.unwrap();
            }
            for i in 0..5 {
                let dvc = double(i);
                double_vc(dvc).await.unwrap();
            }
            Ok(Vc::cell(()))
        }

        operation().read_strongly_consistent().await?;
        assert_eq!(
            stats_json(),
            json!({
                "task_statistics::double": {
                    "cache_miss": 10,
                    "cache_hit": 5,
                },
                "task_statistics::double_vc": {
                    "cache_miss": 10,
                    "cache_hit": 15,
                },
            })
        );
        Ok(())
    })
    .await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_trait_methods() -> Result<()> {
    run_without_cache_check(&REGISTRATION, async move {
        #[turbo_tasks::function(operation, root)]
        async fn operation() -> Result<Vc<()>> {
            enable_stats();
            for i in 0..10 {
                let wvc = wrap(i);
                tokio::try_join!(wvc.double().into_future(), wvc.double().into_future()).unwrap();
                tokio::try_join!(wvc.double_vc().into_future(), wvc.double_vc().into_future())
                    .unwrap();
            }
            // use cached results
            for i in 0..5 {
                let wvc = wrap(i);
                wvc.double().await.unwrap();
                wvc.double_vc().await.unwrap();
            }
            Ok(Vc::cell(()))
        }

        operation().read_strongly_consistent().await?;
        assert_eq!(
            stats_json(),
            json!({
                "task_statistics::wrap": {
                    "cache_miss": 10,
                    "cache_hit": 5,
                },
                "<task_statistics::WrappedU64 as dyn task_statistics::Doublable>::double": {
                    "cache_miss": 10,
                    "cache_hit": 15,
                },
                "<task_statistics::WrappedU64 as dyn task_statistics::Doublable>::double_vc": {
                    "cache_miss": 10,
                    "cache_hit": 15,
                },
            })
        );
        Ok(())
    })
    .await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_dyn_trait_methods() -> Result<()> {
    run_without_cache_check(&REGISTRATION, async move {
        #[turbo_tasks::function(operation, root)]
        async fn operation() -> Result<Vc<()>> {
            enable_stats();
            for i in 0..10 {
                let wvc: Vc<Box<dyn Doublable>> = Vc::upcast(wrap(i));
                let _ = tokio::try_join!(wvc.double().to_resolved(), wvc.double().to_resolved())
                    .unwrap();
                let _ =
                    tokio::try_join!(wvc.double_vc().to_resolved(), wvc.double_vc().to_resolved())
                        .unwrap();
            }
            // use cached results
            for i in 0..5 {
                let wvc: Vc<Box<dyn Doublable>> = Vc::upcast(wrap(i));
                let _ = wvc.double().to_resolved().await.unwrap();
                let _ = wvc.double_vc().to_resolved().await.unwrap();
            }
            // use cached results without dynamic dispatch
            for i in 0..2 {
                let wvc = wrap(i);
                let _ = wvc.double().await.unwrap();
                let _ = wvc.double_vc().await.unwrap();
            }
            Ok(Vc::cell(()))
        }

        operation().read_strongly_consistent().await?;
        assert_eq!(
            stats_json(),
            json!({
                "task_statistics::wrap": {
                    "cache_miss": 10,
                    "cache_hit": 7,
                },
                "<task_statistics::WrappedU64 as dyn task_statistics::Doublable>::double": {
                    "cache_miss": 10,
                    "cache_hit": 17,
                },
                "<task_statistics::WrappedU64 as dyn task_statistics::Doublable>::double_vc": {
                    "cache_miss": 10,
                    "cache_hit": 17,
                },
            })
        );
        Ok(())
    })
    .await
}

// creates Vcs, but doesn't ever execute them
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_no_execution() -> Result<()> {
    run_without_cache_check(&REGISTRATION, async move {
        #[turbo_tasks::function(operation, root)]
        async fn operation() -> Result<Vc<()>> {
            enable_stats();
            wrap_vc(double_vc(double(123)))
                .double()
                .double_vc()
                .as_side_effect()
                .await?;
            Ok(Vc::cell(()))
        }

        operation().read_strongly_consistent().await?;
        assert_eq!(
            stats_json(),
            json!({
                "<task_statistics::WrappedU64 as dyn task_statistics::Doublable>::double": {
                    "cache_hit": 0,
                    "cache_miss": 1
                },
                "<task_statistics::WrappedU64 as dyn task_statistics::Doublable>::double_vc":  {
                    "cache_hit": 0,
                    "cache_miss": 1
                },
                "task_statistics::double":  {
                    "cache_hit": 0,
                    "cache_miss": 1
                },
                "task_statistics::double_vc":  {
                    "cache_hit": 0,
                    "cache_miss": 1
                },
                "task_statistics::wrap_vc": {
                    "cache_hit": 0,
                    "cache_miss": 1
                },
            })
        );
        Ok(())
    })
    .await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_inline_definitions() -> Result<()> {
    run_without_cache_check(&REGISTRATION, async move {
        #[turbo_tasks::function(operation, root)]
        async fn operation() -> Result<Vc<()>> {
            enable_stats();
            inline_definitions().await?;
            Ok(Vc::cell(()))
        }

        operation().read_strongly_consistent().await?;
        assert_eq!(
            stats_json(),
            json!({
                "<dyn task_statistics::inline_definitions_turbo_tasks_function_inline::Trait>::trait_fn": {
                    "cache_hit": 0,
                    "cache_miss": 1
                },
                "task_statistics::inline_definitions": {
                    "cache_hit": 0,
                    "cache_miss": 1
                },
                "task_statistics::inline_definitions_turbo_tasks_function_inline::Value::value_fn": {
                    "cache_hit": 0,
                    "cache_miss": 1
                },
                "task_statistics::inline_definitions_turbo_tasks_function_inline::inline_fn": {
                    "cache_hit": 0,
                    "cache_miss": 1
                },
                "task_statistics::inline_definitions_turbo_tasks_function_inline::{{closure}}::inline_fn_in_closure": {
                    "cache_hit": 0,
                    "cache_miss": 1
                }
            }),
        );
        Ok(())
    })
    .await
}

// Executions are counted separately from task lookups: a re-execution of an invalidated task is
// counted as an execution, while the lookup of that task by its caller is a cache hit.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_executions() -> Result<()> {
    run_without_cache_check(&REGISTRATION, async move {
        enable_stats();
        let step_op = create_step_operation();
        let step_vc = step_op.resolve().strongly_consistent().await?;
        let step = step_op.read_strongly_consistent().await?;

        assert_eq!(
            *read_step_operation(step_vc)
                .read_strongly_consistent()
                .await?,
            0
        );
        // Cached: neither function executes again.
        assert_eq!(
            *read_step_operation(step_vc)
                .read_strongly_consistent()
                .await?,
            0
        );

        // Invalidates `read_step`, which then invalidates `read_step_operation`.
        step.set(1);
        assert_eq!(
            *read_step_operation(step_vc)
                .read_strongly_consistent()
                .await?,
            1
        );

        assert_eq!(
            stats_json_with_executions(),
            json!({
                "task_statistics::create_step_operation": {
                    "cache_miss": 1,
                    "cache_hit": 0,
                    "executions": 1,
                },
                "task_statistics::read_step_operation": {
                    "cache_miss": 1,
                    "cache_hit": 2,
                    "executions": 2,
                },
                "task_statistics::read_step": {
                    "cache_miss": 1,
                    "cache_hit": 1,
                    "executions": 2,
                },
            })
        );
        Ok(())
    })
    .await
}

#[turbo_tasks::value(transparent)]
struct Step(State<u32>);

#[turbo_tasks::function(operation, root)]
fn create_step_operation() -> Vc<Step> {
    Step(State::new(0)).cell()
}

#[turbo_tasks::function(operation, root)]
async fn read_step_operation(step: ResolvedVc<Step>) -> Result<Vc<u32>> {
    Ok(Vc::cell(*read_step(*step).await?))
}

#[turbo_tasks::function]
async fn read_step(step: Vc<Step>) -> Result<Vc<u32>> {
    Ok(Vc::cell(*step.await?.get()))
}

// Internally, this function uses `PersistentTaskType`.
#[turbo_tasks::function]
fn double(val: u64) -> Vc<u64> {
    Vc::cell(val * 2)
}

// Internally, this function uses `LocalTaskType::ResolveNative`.
#[turbo_tasks::function]
async fn double_vc(val: Vc<u64>) -> Result<Vc<u64>> {
    let val = *val.await?;
    Ok(Vc::cell(val * 2))
}

#[turbo_tasks::value]
struct WrappedU64(u64);

#[turbo_tasks::function]
fn wrap(val: u64) -> Vc<WrappedU64> {
    WrappedU64(val).cell()
}

#[turbo_tasks::function]
async fn wrap_vc(val: Vc<u64>) -> Result<Vc<WrappedU64>> {
    Ok(WrappedU64(*val.await?).cell())
}

#[turbo_tasks::value_trait]
pub trait Doublable {
    #[turbo_tasks::function]
    fn double(&self) -> Vc<Self>;
    #[turbo_tasks::function]
    fn double_vc(self: Vc<Self>) -> Vc<Self>;
}

#[turbo_tasks::value_impl]
impl Doublable for WrappedU64 {
    #[turbo_tasks::function]
    fn double(&self) -> Vc<Self> {
        WrappedU64(self.0 * 2).cell()
    }

    #[turbo_tasks::function]
    fn double_vc(&self) -> Result<Vc<Self>> {
        let val = self.0;
        Ok(WrappedU64(val * 2).cell())
    }
}

#[turbo_tasks::function]
fn fail(val: u64) -> Result<Vc<()>> {
    anyhow::bail!("failed using {val}");
}

fn enable_stats() {
    let tt = turbo_tasks::turbo_tasks();
    tt.task_statistics().enable();
}

fn stats_json() -> serde_json::Value {
    let tt = turbo_tasks::turbo_tasks();
    make_stats_deterministic(serde_json::to_value(tt.task_statistics().get()).unwrap())
}

// Only safe to call when all executions have completed, e.g. after `read_strongly_consistent`.
fn stats_json_with_executions() -> serde_json::Value {
    let tt = turbo_tasks::turbo_tasks();
    serde_json::to_value(tt.task_statistics().get()).unwrap()
}

// Global task identifiers can contain the crate name, remove it to simplify test assertions
fn make_stats_deterministic(mut json: serde_json::Value) -> serde_json::Value {
    match &mut json {
        serde_json::Value::Object(map) => {
            let old_map = std::mem::take(map);
            for (k, v) in old_map {
                // Replace `duration` with a fixed value to simplify test assertions
                let mut v = v.clone();
                let object = v.as_object_mut().unwrap();
                // These snapshots assert task lookups. Execution and abort counters are covered
                // separately with explicit completion/abort synchronization.
                object.remove("duration");
                object.remove("executions");
                object.remove("execution_completed");
                object.remove("abort_requested_inactive");
                object.remove("abort_observed_inactive");
                object.remove("abort_raced_completion_inactive");
                object.remove("abort_skipped_inactive");
                // Strongly reading the test operation executes its outer wrapper. Abort telemetry
                // creates an entry for that execution, but after removing racy execution fields it
                // has no cache activity and is irrelevant to these cache-statistics snapshots.
                if object.get("cache_hit").and_then(serde_json::Value::as_u64) == Some(0)
                    && object.get("cache_miss").and_then(serde_json::Value::as_u64) == Some(0)
                {
                    continue;
                }
                map.insert(k, v);
            }
        }
        _ => unreachable!("expected object"),
    };
    json
}

#[turbo_tasks::function]
fn inline_definitions() -> Result<Vc<()>> {
    #[turbo_tasks::function]
    fn inline_fn() -> Vc<()> {
        Vc::cell(())
    }
    let _ = inline_fn();

    let closure = || {
        #[turbo_tasks::function]
        fn inline_fn_in_closure() -> Vc<()> {
            Vc::cell(())
        }
        let _ = inline_fn_in_closure();
    };
    closure();

    #[turbo_tasks::value]
    struct Value;

    #[turbo_tasks::value_impl]
    impl Value {
        #[turbo_tasks::function]
        fn value_fn(&self) -> Vc<()> {
            Vc::cell(())
        }
    }
    let _ = Value.cell().value_fn();

    #[turbo_tasks::value_trait]
    trait Trait {
        #[turbo_tasks::function]
        fn trait_fn(&self) -> Vc<()> {
            Vc::cell(())
        }
    }

    #[turbo_tasks::value_impl]
    impl Trait for Value {}
    let _ = Value.cell().trait_fn();

    Ok(Vc::cell(()))
}
