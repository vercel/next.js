use anyhow::Result;
use smallvec::SmallVec;
use turbo_tasks::{FxIndexSet, ResolvedVc, Vc};
use turbopack_core::{
    chunk::{ChunkGroupResult, ChunkingContext, availability_info::AvailabilityInfo},
    module::Module,
    module_graph::{ModuleGraph, chunk_group_info::ChunkGroupKey},
};

use crate::next_client_reference::{ClientReferenceGraphResult, ClientReferenceType};

/// Chunk a route's proxies and their helpers together in one independently loadable group. A Flight
/// consumer in another isolate has not necessarily loaded the route's RSC chunks or executed
/// its dynamic imports, so this group must not assume any modules are already available.
/// The client and SSR references are isolated edges and aren't included in this group.
#[turbo_tasks::function]
pub async fn get_rsc_client_reference_proxy_chunks(
    entry: ResolvedVc<Box<dyn Module>>,
    client_references: ResolvedVc<ClientReferenceGraphResult>,
    module_graph: ResolvedVc<ModuleGraph>,
    chunking_context: ResolvedVc<Box<dyn ChunkingContext>>,
) -> Result<Vc<ChunkGroupResult>> {
    let proxies = client_references
        .await?
        .client_references
        .iter()
        .filter_map(|reference| match reference.ty {
            ClientReferenceType::EcmascriptClientReference(proxy) => Some(proxy),
            ClientReferenceType::CssClientReference(_) => None,
        })
        .collect::<FxIndexSet<_>>();
    if proxies.is_empty() {
        return Ok(ChunkGroupResult::empty());
    }
    // Keep the logical groups separate so their isolated client/SSR edges don't create a new
    // route-wide client/SSR group. Combining the keys here still chunks all proxies together.
    let groups = proxies
        .into_iter()
        .map(|proxy| ChunkGroupKey::Isolated(ResolvedVc::upcast(proxy)))
        .collect::<SmallVec<_>>();
    Ok(chunking_context.chunk_group(
        entry.ident(),
        groups,
        *module_graph,
        AvailabilityInfo::root(),
    ))
}
