use anyhow::{Context, Result};
use next_core::app_structure::FileSystemPathVec;
use turbo_tasks::{FixintU64, ResolvedVc, Vc};
use turbopack::module_federation::module_federation_container_source;
use turbopack_browser::BrowserChunkingContext;
use turbopack_core::{
    chunk::{
        AssetSuffix, ChunkingContext, EntryChunkGroupResult, availability_info::AvailabilityInfo,
    },
    context::AssetContext,
    module::Module,
    module_graph::{
        GraphEntries, ModuleGraph, ModuleGraphOptions, SingleModuleGraph,
        binding_usage_info::compute_binding_usage_info,
        chunk_group_info::{ChunkGroupEntry, ChunkGroupKey, EntryHeuristics},
    },
    output::OutputAssets,
    reference_type::{EntryReferenceSubType, ReferenceType},
    source::Source,
};

use crate::{
    app::AppProject,
    project::Project,
    route::{Endpoint, EndpointOutput, EndpointOutputPaths, ModuleGraphs},
};

/// Project-global browser endpoint for a Module Federation container.
#[turbo_tasks::value]
pub struct ModuleFederationEndpoint {
    project: ResolvedVc<Project>,
    app_project: ResolvedVc<AppProject>,
}

#[turbo_tasks::value_impl]
impl ModuleFederationEndpoint {
    #[turbo_tasks::function]
    pub fn new(project: ResolvedVc<Project>, app_project: ResolvedVc<AppProject>) -> Vc<Self> {
        Self {
            project,
            app_project,
        }
        .cell()
    }

    #[turbo_tasks::function]
    async fn entry_module(&self) -> Result<Vc<Box<dyn Module>>> {
        let project_path = self.project.project_path().owned().await?;
        let config = self
            .project
            .next_config()
            .turbopack_module_federation(project_path.clone())
            .await?;
        let source: Vc<Box<dyn Source>> = *module_federation_container_source(
            project_path,
            &config,
            self.app_project
                .federation_provider_resolve_options()
                .to_resolved()
                .await?,
        )
        .await?;
        Ok(self
            .app_project
            .federation_expose_module_context()
            .process(
                source,
                ReferenceType::Entry(EntryReferenceSubType::default()),
            )
            .module())
    }

    #[turbo_tasks::function]
    async fn output_assets(self: Vc<Self>) -> Result<Vc<OutputAssets>> {
        let this = self.await?;
        let config = this
            .project
            .next_config()
            .turbopack_module_federation(this.project.project_path().owned().await?)
            .await?;
        let name = config
            .name
            .as_deref()
            .context("Module Federation exposes require a container name")?;
        let filename = config
            .container_filename()
            .context("Module Federation exposes require an output filename")?;
        let module = self.entry_module().to_resolved().await?;
        let is_production = this.project.next_mode().await?.is_production();
        let graphs = vec![SingleModuleGraph::new_with_entry(
            ChunkGroupEntry::Entry {
                modules: vec![module],
                heuristics: EntryHeuristics::high_priority(),
            },
            ModuleGraphOptions {
                include_binding_usage: is_production,
                include_side_effects: is_production,
                include_mergeable: *this
                    .project
                    .next_config()
                    .turbo_scope_hoisting(this.project.next_mode())
                    .await?,
                ..Default::default()
            },
        )];
        let (module_graph, binding_usage_info) = if is_production {
            let graph_without_usage = ModuleGraph::from_graphs(graphs.clone(), None);
            // Modules can also be generated through the app graph, so retain their codegen data.
            let binding_usage_info = compute_binding_usage_info(
                graph_without_usage,
                /* remove_unused_imports */ true,
                /* drop_unused_module_data */ false,
            );
            let resolved_binding_usage_info = binding_usage_info.resolve().await?;
            (
                ModuleGraph::from_graphs(graphs, Some(binding_usage_info)).connect(),
                Some(resolved_binding_usage_info),
            )
        } else {
            (ModuleGraph::from_graphs(graphs, None).connect(), None)
        };
        let client_chunking_context = this.project.client_chunking_context().to_resolved().await?;
        let client_chunking_context =
            ResolvedVc::try_downcast_type::<BrowserChunkingContext>(client_chunking_context)
                .context("expected a browser chunking context")?;
        let federation_chunk_root = this
            .project
            .node_root()
            .owned()
            .await?
            .join("static/chunks/mf")?;
        let output_root_to_root_path = format!(
            "../../../{}",
            client_chunking_context.output_root_to_root_path().await?
        )
        .into();
        let mut federation_chunking_context = client_chunking_context
            .await?
            .clone_builder()
            .asset_suffix(AssetSuffix::None.resolved_cell())
            .output_root(federation_chunk_root.clone(), output_root_to_root_path)
            .chunk_root_path(federation_chunk_root.clone())
            .asset_root_path(federation_chunk_root.join("media")?)
            .shared_runtime(false)
            .shared_runtime_chunk(false)
            .support_module_federation(!config.remotes.is_empty() || !config.shared.is_empty())
            .chunk_loading_global(format!("TURBOPACK_{name}").into());
        if let Some(binding_usage_info) = binding_usage_info {
            federation_chunking_context = federation_chunking_context
                .export_usage(Some(binding_usage_info))
                .unused_references(binding_usage_info.unused_references().to_resolved().await?);
        }
        let federation_chunking_context = federation_chunking_context.build();
        let EntryChunkGroupResult { asset, .. } = *federation_chunking_context
            .entry_chunk_group(
                this.project
                    .node_root()
                    .owned()
                    .await?
                    .join("static")?
                    .join(&filename)?,
                ChunkGroupKey::Entry(vec![module]),
                module_graph,
                OutputAssets::empty(),
                OutputAssets::empty(),
                AvailabilityInfo::root(),
            )
            .await?;
        Ok(Vc::cell(vec![asset]))
    }
}

#[turbo_tasks::value_impl]
impl Endpoint for ModuleFederationEndpoint {
    #[turbo_tasks::function]
    async fn output(self: ResolvedVc<Self>) -> Result<Vc<EndpointOutput>> {
        let this = self.await?;
        Ok(EndpointOutput {
            output_assets: self.output_assets().to_resolved().await?,
            output_paths: EndpointOutputPaths::Edge {
                server_paths: vec![],
                client_paths: vec![],
            }
            .resolved_cell(),
            project: this.project,
            first_load_chunks: None,
            native_build: None,
        }
        .cell())
    }

    #[turbo_tasks::function]
    fn server_changed(self: Vc<Self>) -> Vc<FixintU64> {
        // A federation container only emits browser assets.
        Vc::cell(0)
    }

    #[turbo_tasks::function]
    async fn client_changed(self: Vc<Self>) -> Result<Vc<FixintU64>> {
        Ok(self.await?.project.client_changed(self.output_assets()))
    }

    #[turbo_tasks::function]
    async fn entries(self: Vc<Self>) -> Result<Vc<GraphEntries>> {
        let module = self.entry_module().to_resolved().await?;
        Ok(
            GraphEntries::from_chunk_groups(vec![ChunkGroupEntry::Entry {
                modules: vec![module],
                heuristics: EntryHeuristics::high_priority(),
            }])
            .cell(),
        )
    }

    #[turbo_tasks::function]
    async fn module_graphs(self: Vc<Self>) -> Result<Vc<ModuleGraphs>> {
        let this = self.await?;
        let module = self.entry_module().to_resolved().await?;
        Ok(Vc::cell(vec![
            this.project.module_graph(*module).to_resolved().await?,
        ]))
    }

    #[turbo_tasks::function]
    fn project(&self) -> Vc<Project> {
        *self.project
    }

    #[turbo_tasks::function]
    fn traced_files(self: Vc<Self>) -> Vc<FileSystemPathVec> {
        Vc::cell(vec![])
    }
}
