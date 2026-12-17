use std::{collections::BTreeSet, str::FromStr};

use anyhow::{Context, Result};
use async_trait::async_trait;
use bincode::{Decode, Encode};
use serde::Deserialize;
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{OperationValue, PrettyPrintError, ResolvedVc, Vc};
use turbo_tasks_fs::{File, FileContent, FileSystemPath, rope::Rope};
use turbopack::module_options::{
    WebpackLoaderBuiltinConditionSet, WebpackLoaderBuiltinConditionSetMatch, WebpackLoadersOptions,
};
use turbopack_core::{
    code_builder::{CodeBuilder, SectionMap},
    emitted_output::{
        EmittedFileKind, EmittedFileMinifier, EmittedFilesLocation, EmittedFilesRebase,
        MinifiedEmittedContent,
    },
    environment::Environment,
    issue::{Issue, IssueSeverity, IssueStage, StyledString},
    resolve::{ExternalTraced, ExternalType, options::ImportMapping},
    source_map::{SourceMapType, SourceMaps},
};
use turbopack_css::{LightningCssTargets, get_lightningcss_browser_targets, minify::minify_css};
use turbopack_ecmascript::{emit_options::EcmascriptEmitOptions, minify::minify};

use crate::{
    mode::NextMode,
    next_config::NextConfig,
    next_shared::webpack_rules::{babel::get_babel_loader_rules, sass::get_sass_loader_rules},
    util::NextRuntime,
};

pub(crate) mod babel;
pub(crate) mod sass;

/// Built-in conditions provided by the Next.js Turbopack integration for configuring webpack
/// loaders. These can be used in the `next.config.js` `turbopack.rules` section.
//
// Note: If you add a field here, make sure to also add it in:
// - The typescript definition in `packages/next/src/server/config-shared.ts`
// - The zod schema in `packages/next/src/server/config-schema.ts`
// - The documentation in `docs/01-app/03-api-reference/05-config/01-next-config-js/turbopack.mdx`
//
// Note: Sets of conditions could be stored more efficiently as a bitset, but it's probably not used
// in enough places for it to matter.
#[turbo_tasks::task_input]
#[derive(
    Copy,
    Clone,
    Debug,
    PartialEq,
    Eq,
    PartialOrd,
    Ord,
    Hash,
    Deserialize,
    OperationValue,
    Encode,
    Decode,
)]
#[serde(rename_all = "kebab-case")]
pub enum WebpackLoaderBuiltinCondition {
    /// Client-side code.
    Browser,
    /// Code in `node_modules` that should typically not be modified by webpack loaders.
    Foreign,

    // These are provided by NextMode:
    Development,
    Production,

    // These are provided by NextRuntime:
    /// Server code on the Node.js runtime.
    Node,
    /// Server code on the edge runtime.
    EdgeLight,
}

impl WebpackLoaderBuiltinCondition {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Browser => "browser",
            Self::Foreign => "foreign",
            Self::Development => "development",
            Self::Production => "production",
            Self::Node => "node",
            Self::EdgeLight => "edge-light",
        }
    }
}

impl FromStr for WebpackLoaderBuiltinCondition {
    type Err = ();

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s {
            "browser" => Ok(Self::Browser),
            "foreign" => Ok(Self::Foreign),
            "development" => Ok(Self::Development),
            "production" => Ok(Self::Production),
            "node" => Ok(Self::Node),
            "edge-light" => Ok(Self::EdgeLight),
            _ => Err(()),
        }
    }
}

impl PartialEq<WebpackLoaderBuiltinCondition> for &str {
    fn eq(&self, other: &WebpackLoaderBuiltinCondition) -> bool {
        *self == other.as_str()
    }
}

#[turbo_tasks::value]
struct NextWebpackLoaderBuiltinConditionSet(BTreeSet<WebpackLoaderBuiltinCondition>);

#[turbo_tasks::value_impl]
impl NextWebpackLoaderBuiltinConditionSet {
    #[turbo_tasks::function]
    fn new(
        conditions: BTreeSet<WebpackLoaderBuiltinCondition>,
    ) -> Vc<Box<dyn WebpackLoaderBuiltinConditionSet>> {
        Vc::upcast::<Box<dyn WebpackLoaderBuiltinConditionSet>>(
            NextWebpackLoaderBuiltinConditionSet(conditions).cell(),
        )
    }
}

#[turbo_tasks::value_impl]
impl WebpackLoaderBuiltinConditionSet for NextWebpackLoaderBuiltinConditionSet {
    fn match_condition(&self, condition: &str) -> WebpackLoaderBuiltinConditionSetMatch {
        match WebpackLoaderBuiltinCondition::from_str(condition) {
            Ok(cond) => {
                if self.0.contains(&cond) {
                    WebpackLoaderBuiltinConditionSetMatch::Matched
                } else {
                    WebpackLoaderBuiltinConditionSetMatch::Unmatched
                }
            }
            Err(_) => WebpackLoaderBuiltinConditionSetMatch::Invalid,
        }
    }
}

#[turbo_tasks::value(transparent)]
pub struct OptionWebpackLoadersOptions(Option<ResolvedVc<WebpackLoadersOptions>>);

#[turbo_tasks::function]
pub async fn webpack_loader_options(
    project_path: FileSystemPath,
    next_config: Vc<NextConfig>,
    builtin_conditions: BTreeSet<WebpackLoaderBuiltinCondition>,
    emitted_files_location: ResolvedVc<EmittedFilesLocation>,
) -> Result<Vc<OptionWebpackLoadersOptions>> {
    let user_rules = next_config.webpack_rules(project_path.clone()).await?;
    let mut rules = (*user_rules).clone();

    rules.append(&mut get_sass_loader_rules(&project_path, next_config, &user_rules).await?);
    rules.append(
        &mut get_babel_loader_rules(&project_path, next_config, &builtin_conditions, &user_rules)
            .await?,
    );
    let target = ResolvedVc::cell(
        if builtin_conditions.contains(&WebpackLoaderBuiltinCondition::Node) {
            rcstr!("node")
        } else {
            rcstr!("web")
        },
    );
    let mode = if builtin_conditions.contains(&WebpackLoaderBuiltinCondition::Development) {
        rcstr!("development")
    } else {
        rcstr!("production")
    };

    Ok(Vc::cell(Some(
        WebpackLoadersOptions {
            rules: ResolvedVc::cell(rules),
            loader_runner_package: Some(loader_runner_package_mapping().to_resolved().await?),
            schema_utils_package: Some(schema_utils_package_mapping().to_resolved().await?),
            builtin_conditions: NextWebpackLoaderBuiltinConditionSet::new(builtin_conditions)
                .to_resolved()
                .await?,
            target,
            mode,
            emitted_files_location: Some(emitted_files_location),
        }
        .resolved_cell(),
    )))
}

#[turbo_tasks::value]
struct NextEmittedFileMinifier {
    mangle: bool,
    css_targets: ResolvedVc<LightningCssTargets>,
}

#[turbo_tasks::value_impl]
impl EmittedFileMinifier for NextEmittedFileMinifier {
    #[turbo_tasks::function]
    async fn minify(
        &self,
        content: ResolvedVc<FileContent>,
        source_map: Option<ResolvedVc<FileContent>>,
        kind: EmittedFileKind,
    ) -> Result<Vc<MinifiedEmittedContent>> {
        let FileContent::Content(file) = &*content.await? else {
            return Ok(MinifiedEmittedContent::Minified {
                content,
                source_map,
            }
            .cell());
        };
        let map = match source_map {
            Some(map) => match &*map.await? {
                FileContent::Content(map) => Some(map.content().clone()),
                FileContent::NotFound => None,
            },
            None => None,
        };
        let result = match kind {
            EmittedFileKind::Css => {
                let targets = *self.css_targets.await?;
                (|| -> Result<(Rope, Option<Rope>)> {
                    let map = map.as_ref().map(|map| map.to_str()).transpose()?;
                    let (code, map) =
                        minify_css(&file.content().to_str()?, map.as_deref(), targets)?;
                    Ok((Rope::from(code), map.map(Rope::from)))
                })()
            }
            EmittedFileKind::JavaScript => (|| -> Result<(Rope, Option<Rope>)> {
                let has_map = map.is_some();
                let maps = SourceMaps::new(map.map(SectionMap::Raw), None);
                let mut builder = CodeBuilder::new(false, maps.generation_options());
                builder.push_source(file.content(), maps)?;
                let options = if self.mangle {
                    EcmascriptEmitOptions::builder().preset_minify_optimal_size()
                } else {
                    EcmascriptEmitOptions::builder().preset_minify_no_mangle()
                }
                .build();
                let code = minify(
                    builder.build(),
                    has_map,
                    options
                        .standalone_minify_options
                        .as_ref()
                        .context("minify preset sets SWC options")?,
                )?;
                let map = has_map
                    .then(|| code.generate_source_map_ref(None, SourceMapType::Full))
                    .transpose()?;
                Ok((code.into_source_code(), map))
            })(),
        };
        Ok(match result {
            Ok((code, map)) => MinifiedEmittedContent::Minified {
                content: FileContent::Content(File::from(code)).resolved_cell(),
                source_map: map.map(|map| FileContent::Content(File::from(map)).resolved_cell()),
            }
            .cell(),
            Err(error) => {
                MinifiedEmittedContent::Error(format!("{}", PrettyPrintError(&error)).into()).cell()
            }
        })
    }
}

#[turbo_tasks::function]
async fn emitted_file_minifier(
    mangle: bool,
    client_environment: ResolvedVc<Environment>,
    next_config: Vc<NextConfig>,
) -> Result<Vc<Box<dyn EmittedFileMinifier>>> {
    let feature_flags = *next_config.lightningcss_feature_flags().await?;
    let css_targets =
        get_lightningcss_browser_targets(Some(*client_environment), true, feature_flags)
            .to_resolved()
            .await?;
    Ok(Vc::upcast(
        NextEmittedFileMinifier {
            mangle,
            css_targets,
        }
        .cell(),
    ))
}

/// Where the browser compiler writes files emitted by loaders, like webpack's `output.path`.
#[turbo_tasks::function]
pub async fn client_emitted_files_location(
    project_path: FileSystemPath,
    client_root: FileSystemPath,
    client_environment: ResolvedVc<Environment>,
    next_config: Vc<NextConfig>,
    mode: Vc<NextMode>,
    mangle: bool,
) -> Result<Vc<EmittedFilesLocation>> {
    let minifier = if *next_config.turbo_client_minify(mode).await? {
        Some(
            emitted_file_minifier(mangle, *client_environment, next_config)
                .to_resolved()
                .await?,
        )
    } else {
        None
    };
    Ok(EmittedFilesLocation {
        root: client_root.clone(),
        boundary: client_root,
        source_root: project_path,
        source_maps: *next_config.client_source_maps(mode).await?,
        minifier,
        rebase: None,
    }
    .cell())
}

/// Where a server compiler writes files emitted by loaders, like webpack's `output.path`. Files
/// emitted into `static/` are public, so they are written to the client output with browser
/// source-map and minification settings.
#[turbo_tasks::function]
pub async fn server_emitted_files_location(
    project_path: FileSystemPath,
    node_root: FileSystemPath,
    client_root: FileSystemPath,
    client_environment: ResolvedVc<Environment>,
    next_runtime: NextRuntime,
    next_config: Vc<NextConfig>,
    mode: Vc<NextMode>,
    mangle: bool,
) -> Result<Vc<EmittedFilesLocation>> {
    let output_path = match next_runtime {
        NextRuntime::NodeJs if !mode.await?.is_development() => "server/chunks",
        _ => "server",
    };
    let should_minify_server = match next_runtime {
        NextRuntime::NodeJs => *next_config.turbo_server_minify(mode).await?,
        NextRuntime::Edge => *next_config.turbo_edge_minify(mode).await?,
    };
    let should_minify_client = *next_config.turbo_client_minify(mode).await?;
    let minifier = if should_minify_server || should_minify_client {
        Some(
            emitted_file_minifier(mangle, *client_environment, next_config)
                .to_resolved()
                .await?,
        )
    } else {
        None
    };
    Ok(EmittedFilesLocation {
        root: node_root.join(output_path)?,
        boundary: node_root.clone(),
        source_root: project_path,
        source_maps: *next_config.server_source_maps().await?,
        minifier: should_minify_server.then_some(minifier).flatten(),
        rebase: Some(EmittedFilesRebase {
            from: node_root.join("static")?,
            to: client_root.join("static")?,
            source_maps: *next_config.client_source_maps(mode).await?,
            minifier: should_minify_client.then_some(minifier).flatten(),
        }),
    }
    .cell())
}

#[turbo_tasks::function]
fn loader_runner_package_mapping() -> Result<Vc<ImportMapping>> {
    Ok(ImportMapping::Alternatives(vec![
        ImportMapping::External(
            Some(rcstr!("next/dist/compiled/loader-runner")),
            ExternalType::CommonJs,
            ExternalTraced::Untraced,
        )
        .resolved_cell(),
    ])
    .cell())
}

#[turbo_tasks::function]
fn schema_utils_package_mapping() -> Vc<ImportMapping> {
    ImportMapping::External(
        Some(rcstr!("next/dist/compiled/schema-utils3")),
        ExternalType::CommonJs,
        ExternalTraced::Untraced,
    )
    .cell()
}

#[turbo_tasks::value]
pub struct ManuallyConfiguredBuiltinLoaderIssue {
    glob: RcStr,
    loader: RcStr,
    config_key: RcStr,
    config_file_path: FileSystemPath,
}

#[async_trait]
#[turbo_tasks::value_impl]
impl Issue for ManuallyConfiguredBuiltinLoaderIssue {
    fn severity(&self) -> IssueSeverity {
        IssueSeverity::Warning
    }

    async fn file_path(&self) -> Result<FileSystemPath> {
        Ok(self.config_file_path.clone())
    }

    fn stage(&self) -> IssueStage {
        IssueStage::Config
    }

    async fn title(&self) -> Result<StyledString> {
        Ok(StyledString::Line(vec![
            StyledString::Text(rcstr!("Identified a likely manual configuration of ")),
            StyledString::Code(self.loader.clone()),
            StyledString::Text(rcstr!(" for paths matching ")),
            StyledString::Code(self.glob.clone()),
        ]))
    }

    async fn description(&self) -> Result<Option<StyledString>> {
        Ok(Some(StyledString::Stack(vec![
            StyledString::Text(rcstr!(
                "Next.js includes a built-in version of this loader that is configured \
                 automatically. You may not need to configure this."
            )),
            StyledString::Line(vec![
                StyledString::Text(rcstr!("You can silence this warning by setting ")),
                StyledString::Code(self.config_key.clone()),
                StyledString::Text(rcstr!(" in ")),
                StyledString::Text(self.config_file_path.path.clone()),
                StyledString::Text(rcstr!(" to ")),
                StyledString::Code(rcstr!("true")),
                StyledString::Text(rcstr!(" (to silence this warning) or ")),
                StyledString::Code(rcstr!("false")),
                StyledString::Text(rcstr!(" (to disable the default built-in loader)")),
            ]),
        ])))
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;

    use anyhow::Result;
    use turbo_rcstr::{RcStr, rcstr};
    use turbo_tasks::Vc;
    use turbo_tasks_backend::{BackendOptions, TurboTasksBackend, noop_backing_storage};
    use turbo_tasks_fs::{DiskFileSystem, FileSystem};

    use super::{
        WebpackLoaderBuiltinCondition, client_emitted_files_location, webpack_loader_options,
    };
    use crate::next_config::NextConfig;

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_webpack_loader_options_shares_package_mappings_across_conditions() {
        let scratch = tempfile::tempdir().unwrap();
        let root: RcStr = scratch
            .path()
            .canonicalize()
            .unwrap()
            .to_str()
            .unwrap()
            .into();

        let tt = turbo_tasks::TurboTasks::new(TurboTasksBackend::new(
            BackendOptions::default(),
            noop_backing_storage(),
        ));
        tt.run_once(async move {
            #[turbo_tasks::function(operation, root)]
            async fn check_shared_mappings(root: RcStr) -> Result<()> {
                let fs = DiskFileSystem::new(rcstr!("test"), Vc::cell(root));
                let project_path = fs.root().owned().await?;
                let next_config =
                    NextConfig::from_string(Vc::cell(rcstr!(r#"{"sassOptions":{}}"#)));

                let browser_conditions = BTreeSet::from([
                    WebpackLoaderBuiltinCondition::Browser,
                    WebpackLoaderBuiltinCondition::Production,
                ]);
                let node_conditions = BTreeSet::from([
                    WebpackLoaderBuiltinCondition::Node,
                    WebpackLoaderBuiltinCondition::Production,
                ]);
                let foreign_node_conditions = BTreeSet::from([
                    WebpackLoaderBuiltinCondition::Node,
                    WebpackLoaderBuiltinCondition::Production,
                    WebpackLoaderBuiltinCondition::Foreign,
                ]);

                let client_environment = turbopack_core::environment::Environment::new(
                    turbopack_core::environment::ExecutionEnvironment::Browser(
                        turbopack_core::environment::BrowserEnvironment {
                            dom: true,
                            web_worker: false,
                            service_worker: false,
                            browserslist_query: rcstr!("defaults"),
                        }
                        .resolved_cell(),
                    ),
                );
                let emitted_files_location = client_emitted_files_location(
                    project_path.clone(),
                    project_path.clone(),
                    client_environment,
                    next_config,
                    crate::mode::NextMode::Development.cell(),
                    true,
                );
                let browser = webpack_loader_options(
                    project_path.clone(),
                    next_config,
                    browser_conditions,
                    emitted_files_location,
                )
                .await?
                .expect("browser webpack loader options")
                .await?;
                let node = webpack_loader_options(
                    project_path.clone(),
                    next_config,
                    node_conditions,
                    emitted_files_location,
                )
                .await?
                .expect("node webpack loader options")
                .await?;
                let foreign_node = webpack_loader_options(
                    project_path,
                    next_config,
                    foreign_node_conditions,
                    emitted_files_location,
                )
                .await?
                .expect("foreign node webpack loader options")
                .await?;

                assert_eq!(browser.loader_runner_package, node.loader_runner_package);
                assert_eq!(
                    browser.loader_runner_package,
                    foreign_node.loader_runner_package
                );
                assert_eq!(browser.schema_utils_package, node.schema_utils_package);
                assert_eq!(
                    browser.schema_utils_package,
                    foreign_node.schema_utils_package
                );
                Ok(())
            }

            check_shared_mappings(root)
                .read_strongly_consistent()
                .await?;
            Ok(())
        })
        .await
        .unwrap();
    }
}
