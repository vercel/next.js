use anyhow::{Result, bail};
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{ResolvedVc, Vc};
use turbo_tasks_fs::{File, FileContent, FileJsonContent};
use turbopack_core::{
    asset::{Asset, AssetContent},
    context::AssetContext,
    emitted_output::source_output_assets,
    ident::AssetIdent,
    issue::{IssueExt, IssueSeverity, IssueSource, StyledString, code_gen::CodeGenerationIssue},
    output::{OutputAssetsReference, OutputAssetsWithReferenced},
    source::Source,
    source_transform::SourceTransform,
};

use crate::utils::inline_source_map_comment;

/// A source transform that converts a JSON file into a JavaScript module.
///
/// The module exports the JSON value with `__turbopack_export_value__`, which behaves like
/// `export default <value>`: `require()` returns the value and the ESM `default` export is the
/// value. Like in webpack, named and namespace imports read the value's properties (e.g. `import {
/// a } from './data.json'`). This also applies to `import ... with { type: 'json' }`, which, per
/// the JSON Modules spec, would only have a `default` export. Using the same module for both kinds
/// of imports means that a JSON file imported both ways is only included and evaluated once.
///
/// The module is strict, so it can be merged into its importers (scope hoisting).
///
/// For JSON files larger than 10KB, we use `JSON.parse()` for better performance.
/// See: <https://v8.dev/blog/cost-of-javascript-2019#json>
#[turbo_tasks::value]
pub struct JsonSourceTransform;

#[turbo_tasks::value_impl]
impl JsonSourceTransform {
    #[turbo_tasks::function]
    pub fn new() -> Vc<Self> {
        JsonSourceTransform.cell()
    }
}

#[turbo_tasks::value_impl]
impl SourceTransform for JsonSourceTransform {
    #[turbo_tasks::function]
    fn transform(
        &self,
        source: ResolvedVc<Box<dyn Source>>,
        _asset_context: Vc<Box<dyn AssetContext>>,
    ) -> Vc<Box<dyn Source>> {
        Vc::upcast(JsonSource { source }.cell())
    }
}

#[turbo_tasks::value]
struct JsonSource {
    source: ResolvedVc<Box<dyn Source>>,
}

#[turbo_tasks::value_impl]
impl Source for JsonSource {
    #[turbo_tasks::function]
    async fn ident(&self) -> Result<Vc<AssetIdent>> {
        Ok(self
            .source
            .ident()
            .owned()
            .await?
            .with_modifier(rcstr!("json"))
            .into_vc())
    }

    #[turbo_tasks::function]
    async fn description(&self) -> Result<Vc<RcStr>> {
        let inner = self.source.description().await?;
        Ok(Vc::cell(format!("JSON transform of {}", inner).into()))
    }
}

#[turbo_tasks::value_impl]
impl Asset for JsonSource {
    #[turbo_tasks::function]
    async fn content(&self) -> Result<Vc<AssetContent>> {
        let ident = self.source.ident().await?;
        let content = self.source.content().file_content();
        let data = content.parse_json().await?;
        let code = match &*data {
            FileJsonContent::Content(data) => {
                let data_str = data.to_string();

                let mut code = String::with_capacity(
                    data_str.len() + 150, /* estimate to account for our `use` comments, export
                                           * overhead and sourcemap comment */
                );
                // Strict mode allows merging the module into its importers. The "use turbopack:
                // no side effects" directive marks this module as side-effect free for tree
                // shaking.
                code.push_str("\"use strict\";\n\"use turbopack: no side effects\";\n");
                code.push_str("__turbopack_export_value__(");
                // For large JSON files, wrap in JSON.parse for better performance
                // https://v8.dev/blog/cost-of-javascript-2019#json
                if data_str.len() > 10_000 {
                    code.push_str("JSON.parse(");
                    code.push_str(&serde_json::to_string(&data_str)?);
                    code.push(')');
                } else {
                    code.push_str(&data_str);
                }
                code.push_str(");\n");
                code.push_str(&inline_source_map_comment(&ident.path.path, &data_str));

                code
            }
            FileJsonContent::Unparsable(e) => {
                let issue_source = IssueSource::from_unparsable_json(self.source, e);

                CodeGenerationIssue {
                    severity: IssueSeverity::Error,
                    path: ident.path.clone(),
                    title: StyledString::Text(rcstr!("Unable to make a module from invalid JSON"))
                        .resolved_cell(),
                    message: StyledString::Text(e.message.clone()).resolved_cell(),
                    source: Some(issue_source),
                }
                .resolved_cell()
                .emit();

                let js_error_message = serde_json::to_string(&format!(
                    "Unable to make a module from invalid JSON: {}",
                    e.message
                ))?;
                format!("throw new Error({js_error_message});")
            }
            FileJsonContent::NotFound => {
                // This is basically impossible since we wouldn't be called if the module
                // doesn't exist but some kind of eventual consistency situation is
                // possible where we resolve the file and then it disappears, so bail is appropriate
                bail!("JSON file not found: {:?}", ident.path);
            }
        };

        Ok(AssetContent::file(
            FileContent::Content(File::from(code)).cell(),
        ))
    }
}

#[turbo_tasks::value_impl]
impl OutputAssetsReference for JsonSource {
    #[turbo_tasks::function]
    fn references(&self) -> Vc<OutputAssetsWithReferenced> {
        source_output_assets(*self.source)
    }
}
