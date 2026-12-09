use std::iter::once;

use anyhow::Result;
use async_trait::async_trait;
use turbo_rcstr::rcstr;
use turbo_tasks::{ResolvedVc, Vc};
use turbo_tasks_fs::FileSystemPath;

use crate::{
    chunk::{ChunkingType, worker_type::WorkerType},
    issue::{Issue, IssueExt, IssueStage, StyledString},
    module::Module,
    module_graph::{GraphTraversalAction, ModuleGraph},
};

/// Whether the SharedWorker with the given entry module constructs itself, directly or through
/// anything it loads or starts: imports, async imports, dedicated workers or other shared workers.
///
/// Such cycles are not supported. A SharedWorker's chunk group is self-contained (it doesn't
/// depend on its creator, so that every creator builds the same worker URL and reaches the same
/// instance). A loader for the same SharedWorker inside its own chunk group would therefore have
/// to list the chunks of the group it is placed in, which can't terminate once chunk paths depend
/// on chunk content. When a cycle is found, this reports an error issue, and the caller doesn't
/// create loaders for the SharedWorker inside web workers, which cuts the cycle.
#[turbo_tasks::function]
pub async fn is_cyclic_shared_worker(
    module_graph: ResolvedVc<ModuleGraph>,
    entry: ResolvedVc<Box<dyn Module>>,
) -> Result<Vc<bool>> {
    let graph = module_graph.await?;
    let mut cyclic = false;
    graph.traverse_edges_dfs(
        once(entry),
        &mut cyclic,
        |parent, target, cyclic| {
            if *cyclic {
                return Ok(GraphTraversalAction::Exclude);
            }
            if target == entry
                && let Some((_, ref_data)) = parent
                && matches!(
                    ref_data.chunking_type,
                    ChunkingType::Worker {
                        ty: WorkerType::SharedWebWorker
                    }
                )
            {
                *cyclic = true;
                return Ok(GraphTraversalAction::Exclude);
            }
            Ok(GraphTraversalAction::Continue)
        },
        |_, _, _| Ok(()),
        false,
        false,
    )?;
    if cyclic {
        SharedWorkerCycleIssue {
            file_path: entry.ident().await?.path.clone(),
        }
        .resolved_cell()
        .emit();
    }
    Ok(Vc::cell(cyclic))
}

#[turbo_tasks::value]
struct SharedWorkerCycleIssue {
    file_path: FileSystemPath,
}

#[async_trait]
#[turbo_tasks::value_impl]
impl Issue for SharedWorkerCycleIssue {
    fn stage(&self) -> IssueStage {
        IssueStage::ProcessModule
    }

    async fn file_path(&self) -> Result<FileSystemPath> {
        Ok(self.file_path.clone())
    }

    async fn title(&self) -> Result<StyledString> {
        Ok(StyledString::Text(rcstr!(
            "SharedWorker cycles are not supported"
        )))
    }

    async fn description(&self) -> Result<Option<StyledString>> {
        Ok(Some(StyledString::Text(rcstr!(
            "This SharedWorker constructs itself, directly or through code it loads or workers it \
             starts. Create the SharedWorker only from code that runs outside of it."
        ))))
    }
}
