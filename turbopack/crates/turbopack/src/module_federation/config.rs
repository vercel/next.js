use std::collections::BTreeMap;

use anyhow::{Context, Result, bail};
use bincode::{Decode, Encode};
use semver::{Version, VersionReq};
use serde::{Deserialize, Serialize};
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{NonLocalValue, OperationValue};
use turbo_tasks_fs::{FileContent, FileSystemPath};
use url::Url;

#[derive(
    Clone,
    Debug,
    PartialEq,
    Eq,
    Serialize,
    Deserialize,
    Encode,
    Decode,
    NonLocalValue,
    OperationValue,
)]
#[serde(untagged)]
pub enum ModuleFederationStringOrStrings {
    String(RcStr),
    Strings(Vec<RcStr>),
}

impl ModuleFederationStringOrStrings {
    fn into_vec(self) -> Vec<RcStr> {
        match self {
            Self::String(value) => vec![value],
            Self::Strings(values) => values,
        }
    }
}

#[derive(
    Clone,
    Debug,
    PartialEq,
    Eq,
    Serialize,
    Deserialize,
    Encode,
    Decode,
    NonLocalValue,
    OperationValue,
)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct UnnormalizedModuleFederationRemoteOptions {
    pub external: Option<ModuleFederationStringOrStrings>,
    pub manifest: Option<RcStr>,
    pub share_scope: Option<RcStr>,
}

#[derive(
    Clone,
    Debug,
    PartialEq,
    Eq,
    Serialize,
    Deserialize,
    Encode,
    Decode,
    NonLocalValue,
    OperationValue,
)]
#[serde(untagged)]
pub enum UnnormalizedModuleFederationRemote {
    String(RcStr),
    Strings(Vec<RcStr>),
    Options(UnnormalizedModuleFederationRemoteOptions),
}

#[derive(
    Clone,
    Debug,
    PartialEq,
    Eq,
    Serialize,
    Deserialize,
    Encode,
    Decode,
    NonLocalValue,
    OperationValue,
)]
#[serde(untagged)]
pub enum UnnormalizedModuleFederationRemoteArrayItem {
    String(RcStr),
    Object(BTreeMap<RcStr, UnnormalizedModuleFederationRemote>),
}

#[derive(
    Clone,
    Debug,
    PartialEq,
    Eq,
    Serialize,
    Deserialize,
    Encode,
    Decode,
    NonLocalValue,
    OperationValue,
)]
#[serde(untagged)]
pub enum UnnormalizedModuleFederationRemotes {
    Object(BTreeMap<RcStr, UnnormalizedModuleFederationRemote>),
    Array(Vec<UnnormalizedModuleFederationRemoteArrayItem>),
}

#[derive(
    Clone,
    Debug,
    Default,
    PartialEq,
    Eq,
    Serialize,
    Deserialize,
    Encode,
    Decode,
    NonLocalValue,
    OperationValue,
)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct UnnormalizedModuleFederationSharedOptions {
    pub import: Option<ModuleFederationSharedStringOrFalse>,
    pub package_name: Option<RcStr>,
    pub required_version: Option<ModuleFederationSharedStringOrFalse>,
    pub share_key: Option<RcStr>,
    pub share_scope: Option<RcStr>,
    pub version: Option<ModuleFederationSharedStringOrFalse>,
    pub eager: Option<bool>,
    pub singleton: Option<bool>,
    pub strict_version: Option<bool>,
}

#[derive(
    Clone,
    Debug,
    PartialEq,
    Eq,
    Serialize,
    Deserialize,
    Encode,
    Decode,
    NonLocalValue,
    OperationValue,
)]
#[serde(untagged)]
pub enum ModuleFederationSharedStringOrFalse {
    String(RcStr),
    False(bool),
}

#[derive(
    Clone,
    Debug,
    PartialEq,
    Eq,
    Serialize,
    Deserialize,
    Encode,
    Decode,
    NonLocalValue,
    OperationValue,
)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct UnnormalizedModuleFederationExposeOptions {
    pub import: ModuleFederationStringOrStrings,
    pub name: Option<RcStr>,
}

#[derive(
    Clone,
    Debug,
    PartialEq,
    Eq,
    Serialize,
    Deserialize,
    Encode,
    Decode,
    NonLocalValue,
    OperationValue,
)]
#[serde(untagged)]
pub enum UnnormalizedModuleFederationExpose {
    String(RcStr),
    Strings(Vec<RcStr>),
    Options(UnnormalizedModuleFederationExposeOptions),
}

#[derive(
    Clone,
    Debug,
    PartialEq,
    Eq,
    Serialize,
    Deserialize,
    Encode,
    Decode,
    NonLocalValue,
    OperationValue,
)]
#[serde(untagged)]
pub enum UnnormalizedModuleFederationExposeArrayItem {
    String(RcStr),
    Object(BTreeMap<RcStr, UnnormalizedModuleFederationExpose>),
}

#[derive(
    Clone,
    Debug,
    PartialEq,
    Eq,
    Serialize,
    Deserialize,
    Encode,
    Decode,
    NonLocalValue,
    OperationValue,
)]
#[serde(untagged)]
pub enum UnnormalizedModuleFederationExposes {
    Object(BTreeMap<RcStr, UnnormalizedModuleFederationExpose>),
    Array(Vec<UnnormalizedModuleFederationExposeArrayItem>),
}

#[derive(
    Clone,
    Debug,
    PartialEq,
    Eq,
    Serialize,
    Deserialize,
    Encode,
    Decode,
    NonLocalValue,
    OperationValue,
)]
#[serde(untagged)]
pub enum UnnormalizedModuleFederationShared {
    String(RcStr),
    Options(UnnormalizedModuleFederationSharedOptions),
}

#[derive(
    Clone,
    Debug,
    PartialEq,
    Eq,
    Serialize,
    Deserialize,
    Encode,
    Decode,
    NonLocalValue,
    OperationValue,
)]
#[serde(untagged)]
pub enum UnnormalizedModuleFederationSharedArrayItem {
    String(RcStr),
    Object(BTreeMap<RcStr, UnnormalizedModuleFederationShared>),
}

#[derive(
    Clone,
    Debug,
    PartialEq,
    Eq,
    Serialize,
    Deserialize,
    Encode,
    Decode,
    NonLocalValue,
    OperationValue,
)]
#[serde(untagged)]
pub enum UnnormalizedModuleFederationSharedEntries {
    Object(BTreeMap<RcStr, UnnormalizedModuleFederationShared>),
    Array(Vec<UnnormalizedModuleFederationSharedArrayItem>),
}

#[derive(
    Clone,
    Copy,
    Debug,
    PartialEq,
    Eq,
    Serialize,
    Deserialize,
    Encode,
    Decode,
    NonLocalValue,
    OperationValue,
)]
#[serde(rename_all = "lowercase")]
pub enum ModuleFederationRemoteType {
    Script,
}

#[derive(
    Clone,
    Copy,
    Debug,
    Default,
    PartialEq,
    Eq,
    Serialize,
    Deserialize,
    Encode,
    Decode,
    NonLocalValue,
    OperationValue,
)]
#[serde(rename_all = "kebab-case")]
pub enum ModuleFederationShareStrategy {
    #[default]
    VersionFirst,
    LoadedFirst,
}

#[derive(
    Clone,
    Debug,
    Default,
    PartialEq,
    Eq,
    Serialize,
    Deserialize,
    Encode,
    Decode,
    NonLocalValue,
    OperationValue,
)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct UnnormalizedModuleFederationGenerateTypes {
    pub ts_config_path: Option<RcStr>,
    pub abort_on_error: Option<bool>,
    pub extract_third_party: Option<bool>,
    pub extract_remote_types: Option<bool>,
}

#[derive(
    Clone,
    Debug,
    PartialEq,
    Eq,
    Serialize,
    Deserialize,
    Encode,
    Decode,
    NonLocalValue,
    OperationValue,
)]
#[serde(untagged)]
pub enum UnnormalizedModuleFederationGenerateTypesConfig {
    Enabled(bool),
    Options(UnnormalizedModuleFederationGenerateTypes),
}

#[derive(
    Clone,
    Debug,
    PartialEq,
    Eq,
    Serialize,
    Deserialize,
    Encode,
    Decode,
    NonLocalValue,
    OperationValue,
)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct UnnormalizedModuleFederationDtsOptions {
    pub generate_types: UnnormalizedModuleFederationGenerateTypesConfig,
}

#[derive(
    Clone,
    Debug,
    PartialEq,
    Eq,
    Serialize,
    Deserialize,
    Encode,
    Decode,
    NonLocalValue,
    OperationValue,
)]
#[serde(untagged)]
pub enum UnnormalizedModuleFederationDts {
    Disabled(bool),
    Options(UnnormalizedModuleFederationDtsOptions),
}

#[derive(
    Clone,
    Debug,
    Default,
    PartialEq,
    Eq,
    Serialize,
    Deserialize,
    Encode,
    Decode,
    NonLocalValue,
    OperationValue,
)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct UnnormalizedModuleFederationConfig {
    pub name: Option<RcStr>,
    pub filename: Option<RcStr>,
    pub remotes: Option<UnnormalizedModuleFederationRemotes>,
    pub exposes: Option<UnnormalizedModuleFederationExposes>,
    pub shared: Option<UnnormalizedModuleFederationSharedEntries>,
    pub share_scope: Option<RcStr>,
    pub remote_type: Option<ModuleFederationRemoteType>,
    pub share_strategy: Option<ModuleFederationShareStrategy>,
    pub implementation: Option<RcStr>,
    pub dts: Option<UnnormalizedModuleFederationDts>,
    #[bincode(with = "turbo_bincode::serde_self_describing")]
    pub runtime_plugins: Option<Vec<serde_json::Value>>,
}

#[turbo_tasks::value(shared)]
#[derive(Clone, Debug, Default)]
pub struct ModuleFederationConfig {
    pub name: Option<RcStr>,
    pub filename: Option<RcStr>,
    pub remotes: Vec<ModuleFederationRemote>,
    pub exposes: Vec<ModuleFederationExpose>,
    pub shared: Vec<ModuleFederationShared>,
    pub share_scope: RcStr,
    pub share_strategy: ModuleFederationShareStrategy,
    pub implementation: Option<RcStr>,
    pub dts_enabled: bool,
    pub runtime_plugins: Vec<ModuleFederationRuntimePlugin>,
}

#[derive(Clone, Debug, PartialEq, Eq, Encode, Decode, NonLocalValue)]
pub struct ModuleFederationRemote {
    pub request: RcStr,
    pub external: Vec<ModuleFederationRemoteExternal>,
    pub manifest: Option<RcStr>,
    pub share_scope: RcStr,
}

#[derive(Clone, Debug, PartialEq, Eq, Encode, Decode, NonLocalValue)]
pub struct ModuleFederationRemoteExternal {
    pub global: RcStr,
    pub url: RcStr,
}

#[derive(Clone, Debug, PartialEq, Eq, Encode, Decode, NonLocalValue)]
pub struct ModuleFederationRuntimePlugin {
    pub request: RcStr,
    pub params: RcStr,
}

#[derive(Clone, Debug, PartialEq, Eq, Encode, Decode, NonLocalValue)]
pub struct ModuleFederationExpose {
    pub request: RcStr,
    pub imports: Vec<RcStr>,
    pub chunk_name: Option<RcStr>,
}

#[derive(Clone, Debug, PartialEq, Eq, Encode, Decode, NonLocalValue)]
pub struct ModuleFederationShared {
    pub request: RcStr,
    pub import: Option<RcStr>,
    pub package_name: Option<RcStr>,
    pub required_version: Option<RcStr>,
    pub required_version_disabled: bool,
    pub share_key: RcStr,
    pub share_scope: RcStr,
    pub version: Option<RcStr>,
    pub eager: bool,
    pub singleton: bool,
    pub strict_version: bool,
}

impl UnnormalizedModuleFederationRemotes {
    fn into_entries(self) -> Vec<(RcStr, UnnormalizedModuleFederationRemote)> {
        match self {
            Self::Object(entries) => entries.into_iter().collect(),
            Self::Array(items) => items
                .into_iter()
                .flat_map(|item| match item {
                    UnnormalizedModuleFederationRemoteArrayItem::String(external) => {
                        let request = external
                            .split_once('@')
                            .map_or_else(|| external.clone(), |(global, _)| global.into());
                        vec![(
                            request,
                            UnnormalizedModuleFederationRemote::Strings(vec![external]),
                        )]
                    }
                    UnnormalizedModuleFederationRemoteArrayItem::Object(entries) => {
                        entries.into_iter().collect()
                    }
                })
                .collect(),
        }
    }
}

impl UnnormalizedModuleFederationExposes {
    fn into_entries(self) -> Vec<(RcStr, UnnormalizedModuleFederationExpose)> {
        match self {
            Self::Object(entries) => entries.into_iter().collect(),
            Self::Array(items) => items
                .into_iter()
                .flat_map(|item| match item {
                    UnnormalizedModuleFederationExposeArrayItem::String(request) => vec![(
                        request.clone(),
                        UnnormalizedModuleFederationExpose::String(request),
                    )],
                    UnnormalizedModuleFederationExposeArrayItem::Object(entries) => {
                        entries.into_iter().collect()
                    }
                })
                .collect(),
        }
    }
}

impl UnnormalizedModuleFederationSharedEntries {
    fn into_entries(self) -> Vec<(RcStr, UnnormalizedModuleFederationShared)> {
        match self {
            Self::Object(entries) => entries.into_iter().collect(),
            Self::Array(items) => items
                .into_iter()
                .flat_map(|item| match item {
                    UnnormalizedModuleFederationSharedArrayItem::String(request) => vec![(
                        request.clone(),
                        UnnormalizedModuleFederationShared::String(request),
                    )],
                    UnnormalizedModuleFederationSharedArrayItem::Object(entries) => {
                        entries.into_iter().collect()
                    }
                })
                .collect(),
        }
    }
}

// The range grammar used by the sharing runtime has npm-style alternatives,
// comparator sets and hyphen ranges. Validate each partial version without
// mistaking a package name such as `vite` for a range.
pub(crate) fn shared_dependency_range(specifier: &str) -> Option<&str> {
    fn partial_version(value: &str) -> bool {
        let value = value.strip_prefix('v').unwrap_or(value);
        value.starts_with(|c: char| c.is_ascii_digit() || matches!(c, 'x' | 'X' | '*'))
            && !value.contains(',')
            && VersionReq::parse(value).is_ok()
    }

    let specifier = specifier.trim();
    specifier
        .split("||")
        .all(|group| {
            let terms: Vec<_> = group.split_ascii_whitespace().collect();
            if let [from, "-", to] = terms.as_slice() {
                return partial_version(from) && partial_version(to);
            }
            let mut terms = terms.into_iter().peekable();
            if terms.peek().is_none() {
                return false;
            }
            while let Some(term) = terms.next() {
                let operand = [">=", "<=", ">", "<", "=", "^", "~>", "~"]
                    .into_iter()
                    .find_map(|op| term.strip_prefix(op))
                    .unwrap_or(term);
                let operand = if operand.is_empty() {
                    terms.next().unwrap_or_default()
                } else {
                    operand
                };
                if !partial_version(operand) {
                    return false;
                }
            }
            true
        })
        .then_some(specifier)
}

impl UnnormalizedModuleFederationConfig {
    pub fn normalize(self) -> Result<ModuleFederationConfig> {
        let dts_enabled = match self.dts {
            None | Some(UnnormalizedModuleFederationDts::Disabled(false)) => false,
            Some(UnnormalizedModuleFederationDts::Disabled(true)) => {
                bail!("Module Federation dts must be false or an object with generateTypes")
            }
            Some(UnnormalizedModuleFederationDts::Options(options)) => {
                match options.generate_types {
                    UnnormalizedModuleFederationGenerateTypesConfig::Enabled(true) => {}
                    UnnormalizedModuleFederationGenerateTypesConfig::Enabled(false) => {
                        bail!(
                            "Module Federation dts.generateTypes must be true or an options object"
                        )
                    }
                    UnnormalizedModuleFederationGenerateTypesConfig::Options(options) => {
                        if let Some(path) = options.ts_config_path {
                            validate_dts_ts_config_path(&path)?;
                        }
                    }
                }
                if self
                    .exposes
                    .as_ref()
                    .is_none_or(|exposes| exposes.clone().into_entries().is_empty())
                {
                    bail!("Module Federation dts.generateTypes requires exposed modules");
                }
                true
            }
        };
        let share_scope = self.share_scope.unwrap_or_else(|| "default".into());
        let runtime_plugins = self
            .runtime_plugins
            .unwrap_or_default()
            .into_iter()
            .map(|value| {
                let (request, params) = match value {
                    serde_json::Value::String(request) => (request, serde_json::json!({})),
                    serde_json::Value::Array(mut values) if values.len() == 2 => {
                        let params = values.pop().unwrap();
                        let request = values.pop().unwrap();
                        let Some(request) = request.as_str() else {
                            bail!("Module Federation runtime plugin request must be a string");
                        };
                        (request.to_string(), params)
                    }
                    _ => bail!("Invalid Module Federation runtime plugin entry"),
                };
                if request.trim().is_empty() {
                    bail!("Module Federation runtime plugin request must not be empty");
                }
                Ok(ModuleFederationRuntimePlugin {
                    request: request.into(),
                    params: params.to_string().into(),
                })
            })
            .collect::<Result<Vec<_>>>()?;
        let mut config = ModuleFederationConfig {
            name: self.name,
            filename: self.filename,
            share_scope: share_scope.clone(),
            share_strategy: self.share_strategy.unwrap_or_default(),
            implementation: self.implementation,
            dts_enabled,
            runtime_plugins,
            ..Default::default()
        };

        if let Some(remotes) = self.remotes {
            let mut remote_indexes = BTreeMap::<RcStr, usize>::new();
            for (request, remote) in remotes.into_entries() {
                let (external, manifest, remote_share_scope) = match remote {
                    UnnormalizedModuleFederationRemote::String(entry) => {
                        if is_bare_manifest(&entry) {
                            if !is_manifest_url(&entry) {
                                bail!(
                                    "Module Federation bare remote must be an http(s) manifest \
                                     URL ending in .json without credentials; use globalName@url \
                                     for scripts"
                                );
                            }
                            (vec![], Some(entry), share_scope.clone())
                        } else {
                            (vec![entry], None, share_scope.clone())
                        }
                    }
                    UnnormalizedModuleFederationRemote::Strings(external) => {
                        (external, None, share_scope.clone())
                    }
                    UnnormalizedModuleFederationRemote::Options(options) => {
                        let scope = options.share_scope.unwrap_or_else(|| share_scope.clone());
                        match (options.external, options.manifest) {
                            (Some(_), Some(_)) => bail!(
                                "Module Federation remote '{request}' cannot have both external \
                                 and manifest"
                            ),
                            (None, None) => bail!(
                                "Module Federation remote '{request}' needs external or manifest"
                            ),
                            (Some(external), None) => (external.into_vec(), None, scope),
                            (None, Some(manifest)) => (vec![], Some(manifest), scope),
                        }
                    }
                };
                if external.is_empty() && manifest.is_none() {
                    bail!("Module Federation remote '{request}' must have at least one external");
                }
                let external: Vec<_> = external
                    .into_iter()
                    .map(|external| parse_remote_external(&external))
                    .collect::<Result<_>>()
                    .with_context(|| {
                        format!("Invalid external for Module Federation remote '{request}'")
                    })?;
                if let Some(&index) = remote_indexes.get(&request) {
                    let previous = &mut config.remotes[index];
                    if previous.manifest.is_some() || manifest.is_some() {
                        bail!(
                            "Module Federation remote '{request}' cannot repeat a manifest alias"
                        );
                    }
                    if previous.share_scope != remote_share_scope {
                        bail!("Module Federation remote '{request}' uses conflicting share scopes");
                    }
                    previous.external.extend(external);
                } else {
                    remote_indexes.insert(request.clone(), config.remotes.len());
                    config.remotes.push(ModuleFederationRemote {
                        request,
                        external,
                        manifest,
                        share_scope: remote_share_scope,
                    });
                }
            }
        }

        if let Some(exposes) = self.exposes {
            for (request, expose) in exposes.into_entries() {
                let (imports, chunk_name) = match expose {
                    UnnormalizedModuleFederationExpose::String(import) => (vec![import], None),
                    UnnormalizedModuleFederationExpose::Strings(imports) => (imports, None),
                    UnnormalizedModuleFederationExpose::Options(options) => {
                        (options.import.into_vec(), options.name)
                    }
                };
                config.exposes.push(ModuleFederationExpose {
                    request,
                    imports,
                    chunk_name,
                });
            }
        }

        if let Some(shared) = self.shared {
            for (request, shared) in shared.into_entries() {
                let mut shorthand_range = None;
                let options = match shared {
                    UnnormalizedModuleFederationShared::String(import) => {
                        let import = if import != request {
                            if let Some(range) = shared_dependency_range(&import) {
                                shorthand_range = Some(RcStr::from(range));
                                request.clone()
                            } else {
                                if import.trim_start().starts_with(['^', '~', '<', '>', '=']) {
                                    bail!(
                                        "Module Federation shared entry '{request}' has an \
                                         invalid version range"
                                    );
                                }
                                import
                            }
                        } else {
                            import
                        };
                        UnnormalizedModuleFederationSharedOptions {
                            import: Some(ModuleFederationSharedStringOrFalse::String(import)),
                            ..Default::default()
                        }
                    }
                    UnnormalizedModuleFederationShared::Options(options) => options,
                };
                let import = match options.import {
                    Some(ModuleFederationSharedStringOrFalse::String(import)) => Some(import),
                    Some(ModuleFederationSharedStringOrFalse::False(false)) => None,
                    Some(ModuleFederationSharedStringOrFalse::False(true)) => {
                        bail!(
                            "Module Federation shared entry '{request}' import must be a string \
                             or false"
                        )
                    }
                    None => Some(request.clone()),
                };
                let (required_version, required_version_disabled) = match options.required_version {
                    Some(ModuleFederationSharedStringOrFalse::String(version)) => {
                        (Some(version), false)
                    }
                    Some(ModuleFederationSharedStringOrFalse::False(false)) => (None, true),
                    None => (shorthand_range, false),
                    Some(ModuleFederationSharedStringOrFalse::False(true)) => {
                        bail!("Module Federation shared requiredVersion must be a string or false")
                    }
                };
                let version = match options.version {
                    Some(ModuleFederationSharedStringOrFalse::String(version)) => Some(version),
                    // Webpack registers explicitly unversioned providers as "0".
                    Some(ModuleFederationSharedStringOrFalse::False(false)) => Some("0".into()),
                    Some(ModuleFederationSharedStringOrFalse::False(true)) => {
                        bail!("Module Federation shared version must be a string or false")
                    }
                    None => None,
                };
                config.shared.push(ModuleFederationShared {
                    request: request.clone(),
                    import,
                    package_name: options.package_name,
                    required_version,
                    required_version_disabled,
                    share_key: options.share_key.unwrap_or_else(|| request.clone()),
                    share_scope: options.share_scope.unwrap_or_else(|| share_scope.clone()),
                    version,
                    eager: options.eager.unwrap_or(false),
                    singleton: options.singleton.unwrap_or(false),
                    strict_version: options.strict_version.unwrap_or(false),
                });
            }
        }

        config.validate()?;
        Ok(config)
    }
}

/// Match Node's parent-directory lookup for a package, including hoisted workspace installs.
/// Follow pnpm's node_modules symlinks before checking the installed package metadata.
async fn installed_package_path(
    project_path: &FileSystemPath,
    package_name: &str,
) -> Result<Option<FileSystemPath>> {
    let mut current = project_path.clone();
    loop {
        let candidate = current.join("node_modules")?.join(package_name)?;
        if let Ok(path) = candidate.realpath().await? {
            return Ok(Some(path));
        }
        let parent = current.parent();
        if parent == current {
            return Ok(None);
        }
        current = parent;
    }
}

pub(crate) enum RuntimeImplementation {
    Package(RcStr),
    Relative(FileSystemPath),
}

impl ModuleFederationConfig {
    pub fn is_enabled(&self) -> bool {
        !self.remotes.is_empty() || !self.exposes.is_empty() || !self.shared.is_empty()
    }

    pub async fn host_name(&self, project_path: &FileSystemPath) -> Result<RcStr> {
        if let Some(name) = &self.name
            && !name.trim().is_empty()
        {
            return Ok(name.clone());
        }
        let path = project_path.join("package.json")?;
        if let FileContent::Content(file) = &*path.read().await? {
            let package: serde_json::Value = serde_json::from_reader(file.read())?;
            if let Some(name) = package.get("name").and_then(serde_json::Value::as_str)
                && !name.trim().is_empty()
            {
                return Ok(name.into());
            }
        }
        bail!("Module Federation requires a name or a non-empty app package.json name");
    }

    pub(crate) async fn runtime_implementation(
        &self,
        project_path: &FileSystemPath,
    ) -> Result<RuntimeImplementation> {
        self.host_name(project_path).await?;
        if let Some(implementation) = &self.implementation {
            let path = if implementation.starts_with("./") {
                project_path.join(implementation)?.realpath().await?.ok()
            } else {
                installed_package_path(project_path, implementation).await?
            };
            let Some(path) = path else {
                bail!(
                    "Module Federation implementation '{implementation}' could not be resolved \
                     from the project"
                );
            };
            let FileContent::Content(file) = &*path.join("package.json")?.read().await? else {
                bail!(
                    "Module Federation implementation '{implementation}' must have a package.json"
                );
            };
            let package: serde_json::Value = serde_json::from_reader(file.read())?;
            let exports = package
                .get("exports")
                .and_then(serde_json::Value::as_object);
            if !exports.is_some_and(|exports| {
                exports.contains_key("./runtime")
                    && exports.contains_key("./webpack-bundler-runtime")
            }) {
                bail!(
                    "Module Federation implementation '{implementation}' must export ./runtime \
                     and ./webpack-bundler-runtime"
                );
            }
            if implementation.starts_with("./") {
                if !package
                    .get("name")
                    .and_then(serde_json::Value::as_str)
                    .is_some_and(|name| !name.trim().is_empty())
                {
                    bail!(
                        "Module Federation implementation '{implementation}' must have a \
                         non-empty package.json name to resolve its exports"
                    );
                }
                return Ok(RuntimeImplementation::Relative(path));
            }
            return Ok(RuntimeImplementation::Package(
                format!("{implementation}/runtime").into(),
            ));
        }
        let missing_peer = "Module Federation requires @module-federation/runtime-tools@^2.9.0 in \
                            the project. Install it or provide an implementation override";
        let Some(package_dir) =
            installed_package_path(project_path, "@module-federation/runtime-tools").await?
        else {
            bail!("{missing_peer}");
        };
        let path = package_dir.join("package.json")?;
        let FileContent::Content(file) = &*path.read().await? else {
            bail!("{missing_peer}");
        };
        let package: serde_json::Value = serde_json::from_reader(file.read())?;
        let version = package
            .get("version")
            .and_then(serde_json::Value::as_str)
            .and_then(|version| Version::parse(version).ok());
        if !version
            .as_ref()
            .is_some_and(|version| VersionReq::parse("^2.9.0").unwrap().matches(version))
        {
            bail!(
                "Module Federation requires @module-federation/runtime-tools@^2.9.0 in the \
                 project. Install a compatible version or provide an implementation override"
            );
        }
        Ok(RuntimeImplementation::Package(rcstr!(
            "@module-federation/runtime-tools/runtime"
        )))
    }

    pub fn validate(&self) -> Result<()> {
        if self.name.as_deref().is_some_and(str::is_empty) {
            bail!("Module Federation host name must not be empty");
        }
        if !self.exposes.is_empty()
            && self
                .name
                .as_deref()
                .is_none_or(|name| name.trim().is_empty())
        {
            bail!("Module Federation exposes require a non-empty container name");
        }
        for expose in &self.exposes {
            if expose.imports.is_empty() {
                bail!(
                    "Module Federation expose '{}' must have at least one import",
                    expose.request
                );
            }
        }
        if let Some(implementation) = &self.implementation
            && (implementation.trim().is_empty()
                || implementation.starts_with('/')
                || implementation.contains('\\')
                || implementation
                    .split('/')
                    .any(|segment| segment.is_empty() || segment == ".."))
        {
            bail!(
                "Module Federation implementation must be a package name or safe project-relative \
                 directory"
            );
        }
        if let Some(filename) = self.container_filename() {
            validate_output_filename(&filename)?;
        }
        for remote in &self.remotes {
            if remote.request.is_empty() {
                bail!("Module Federation remote request must not be empty");
            }
            if let Some(manifest) = &remote.manifest {
                if !remote.external.is_empty() {
                    bail!(
                        "Module Federation remote '{}' cannot have both external and manifest",
                        remote.request
                    );
                }
                if !is_manifest_url(manifest) {
                    bail!(
                        "Module Federation manifest must be an http(s) URL whose pathname ends in \
                         .json, without credentials"
                    );
                }
                continue;
            }
            if remote.external.is_empty() {
                bail!(
                    "Module Federation remote '{}' must have at least one external",
                    remote.request
                );
            }
            for external in &remote.external {
                if external.global.is_empty() {
                    bail!(
                        "Module Federation remote '{}' has an empty global name",
                        remote.request
                    );
                }
                if external.url.is_empty() {
                    bail!(
                        "Module Federation remote '{}' has an empty script URL",
                        remote.request
                    );
                }
            }
        }
        Ok(())
    }

    /// The effective output filename, including the default for a producer.
    pub fn container_filename(&self) -> Option<RcStr> {
        self.filename.clone().or_else(|| {
            if self.exposes.is_empty() {
                return None;
            }
            self.name.as_ref().map(|name| format!("{name}.js").into())
        })
    }
}

fn is_bare_manifest(value: &str) -> bool {
    value
        .get(..5)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("http:"))
        || value
            .get(..6)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("https:"))
}

fn is_manifest_url(value: &str) -> bool {
    Url::parse(value).is_ok_and(|url| {
        matches!(url.scheme(), "http" | "https")
            && url.has_host()
            && url.username().is_empty()
            && url.password().is_none()
            && url.path().ends_with(".json")
    })
}

fn parse_remote_external(external: &str) -> Result<ModuleFederationRemoteExternal> {
    let Some((global, url)) = external.split_once('@').filter(|(global, url)| {
        !global.is_empty() && !url.is_empty() && !is_bare_manifest(external)
    }) else {
        bail!("Module Federation script remote must use 'globalName@url'");
    };
    Ok(ModuleFederationRemoteExternal {
        global: global.into(),
        url: url.into(),
    })
}

fn validate_dts_ts_config_path(path: &str) -> Result<()> {
    if path.is_empty()
        || path.starts_with(['/', '\\'])
        || path.contains(['\\', ':', '\0', '?', '#'])
        || path.split('/').any(|part| part.is_empty() || part == "..")
        || path.rsplit('/').next() == Some(".")
    {
        bail!(
            "Module Federation dts.generateTypes.tsConfigPath must be a safe relative project path"
        );
    }
    Ok(())
}

pub fn validate_output_filename(filename: &str) -> Result<()> {
    if filename.contains(['\\', ':', '\0', '?', '#'])
        || filename
            .split('/')
            .any(|segment| segment.is_empty() || segment == "..")
        || filename.rsplit('/').next() == Some(".")
    {
        bail!(
            "Module Federation filename must be a safe relative path using '/' separators, \
             without empty or '..' segments, a URL, query, or fragment"
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use crate::module_federation::{
        UnnormalizedModuleFederationConfig, UnnormalizedModuleFederationSharedOptions,
    };

    #[test]
    fn rejects_empty_expose_imports() {
        for exposes in [r#"{"./empty":[]}"#, r#"{"./empty":{"import":[]}}"#] {
            let config: UnnormalizedModuleFederationConfig =
                serde_json::from_str(&format!(r#"{{"name":"remote","exposes":{exposes}}}"#))
                    .unwrap();
            let error = config.normalize().unwrap_err();
            assert_eq!(
                error.to_string(),
                "Module Federation expose './empty' must have at least one import"
            );
        }
    }

    #[test]
    fn merges_duplicate_script_remotes_in_config_order() {
        let input: UnnormalizedModuleFederationConfig = serde_json::from_str(
            r#"{
                "shareScope": "named",
                "remotes": [
                    "catalog@/first.js",
                    {"catalog": ["second@/second.js", "third@/third.js"]},
                    {"catalog": {"external": "fourth@/fourth.js", "shareScope": "named"}}
                ]
            }"#,
        )
        .unwrap();
        let config = input.normalize().unwrap();
        let [remote] = config.remotes.as_slice() else {
            panic!("expected one merged remote");
        };
        assert_eq!(remote.request.as_str(), "catalog");
        assert_eq!(remote.share_scope.as_str(), "named");
        assert_eq!(
            remote
                .external
                .iter()
                .map(|item| item.url.as_str())
                .collect::<Vec<_>>(),
            ["/first.js", "/second.js", "/third.js", "/fourth.js"]
        );
    }

    #[test]
    fn rejects_conflicting_scopes_for_duplicate_script_remotes() {
        let input: UnnormalizedModuleFederationConfig = serde_json::from_str(
            r#"{
                "remotes": [
                    "catalog@/first.js",
                    {"catalog": {"external": "catalog@/second.js", "shareScope": "named"}}
                ]
            }"#,
        )
        .unwrap();
        let error = input.normalize().unwrap_err();
        assert!(
            error
                .to_string()
                .contains("remote 'catalog' uses conflicting share scopes")
        );
    }

    #[test]
    fn normalizes_remote_configuration() {
        let config: UnnormalizedModuleFederationConfig = serde_json::from_str(
            r#"{
                "name": "host",
                "remotes": {
                    "catalog": {
                        "external": [
                            "catalog@https://one.example/remote.js",
                            "fallback@/remote.js",
                            "fileRemote@file:///tmp/remote.js"
                        ],
                        "shareScope": "catalog"
                    }
                }
            }"#,
        )
        .unwrap();
        let config = config.normalize().unwrap();
        assert_eq!(config.name.as_deref(), Some("host"));
        assert_eq!(config.remotes[0].request, "catalog");
        assert_eq!(config.remotes[0].external[1].global, "fallback");
        assert_eq!(config.remotes[0].external[1].url, "/remote.js");
        assert_eq!(config.remotes[0].external[2].url, "file:///tmp/remote.js");
        assert_eq!(config.remotes[0].share_scope, "catalog");
    }

    #[test]
    fn normalizes_manifest_remotes() {
        let config: UnnormalizedModuleFederationConfig = serde_json::from_str(
            r#"{"remotes":{
                "catalog":"https://catalog.example.com/mf-manifest.json?v=1#hash",
                "checkout":{"manifest":"http://checkout.example.com/manifest.json?c=1","shareScope":"feature"},
                "legacy":"legacy@/remoteEntry.js"
            }}"#,
        )
        .unwrap();
        let config = config.normalize().unwrap();
        assert_eq!(
            config.remotes[0].manifest.as_deref(),
            Some("https://catalog.example.com/mf-manifest.json?v=1#hash")
        );
        assert!(config.remotes[0].external.is_empty());
        assert_eq!(
            config.remotes[1].manifest.as_deref(),
            Some("http://checkout.example.com/manifest.json?c=1")
        );
        assert_eq!(config.remotes[1].share_scope, "feature");
        assert_eq!(config.remotes[2].external[0].global, "legacy");
    }

    #[test]
    fn rejects_duplicate_manifest_aliases() {
        for remotes in [
            r#"[{"catalog":"https://example.com/mf.json"},{"catalog":{"manifest":"https://example.com/fallback.json"}}]"#,
            r#"[{"catalog":"https://example.com/mf.json"},"catalog@/fallback.js"]"#,
            r#"["catalog@/first.js",{"catalog":{"manifest":"https://example.com/mf.json"}}]"#,
        ] {
            let input: UnnormalizedModuleFederationConfig =
                serde_json::from_str(&format!(r#"{{"remotes":{remotes}}}"#)).unwrap();
            assert!(
                input
                    .normalize()
                    .unwrap_err()
                    .to_string()
                    .contains("cannot repeat a manifest alias")
            );
        }
    }

    #[test]
    fn distinguishes_bare_script_and_manifest_diagnostics() {
        for (value, diagnostic) in [
            ("no-separator", "globalName@url"),
            ("catalog@", "globalName@url"),
            ("@/remote.js", "globalName@url"),
            (
                "https://remote.example.com/entry.js",
                "must be an http(s) manifest",
            ),
            (
                "HTTPS://user:pass@remote.example.com/manifest.json",
                "must be an http(s) manifest",
            ),
        ] {
            let input: UnnormalizedModuleFederationConfig =
                serde_json::from_str(&format!(r#"{{"remotes":{{"catalog":"{value}"}}}}"#)).unwrap();
            let message = format!("{:#}", input.normalize().unwrap_err());
            assert!(message.contains(diagnostic), "{value}: {message}");
        }
    }

    #[test]
    fn rejects_invalid_manifest_remotes() {
        for json in [
            r#"{"remotes":{"catalog":{"manifest":"file:///tmp/manifest.json"}}}"#,
            r#"{"remotes":{"catalog":{"manifest":"https://remote.example.com/entry.js"}}}"#,
            r#"{"remotes":{"catalog":{"manifest":"https://remote.example.com/mf.json","external":"catalog@/entry.js"}}}"#,
            r#"{"remotes":{"catalog":{}}}"#,
            r#"{"remotes":{"catalog":"https://remote.example.com/entry.js"}}"#,
            r#"{"remotes":{"catalog":"https://user:pass@remote.example.com/mf.json"}}"#,
            r#"{"remotes":{"catalog":{"manifest":"https://user:pass@remote.example.com/mf.json"}}}"#,
        ] {
            let result = serde_json::from_str::<UnnormalizedModuleFederationConfig>(json)
                .and_then(|config| config.normalize().map_err(serde::de::Error::custom));
            assert!(result.is_err(), "{json}");
        }
    }

    #[test]
    fn rejects_unsupported_configuration() {
        assert!(
            serde_json::from_str::<UnnormalizedModuleFederationConfig>(
                r#"{"remoteType":"module"}"#
            )
            .is_err()
        );
        assert!(
            serde_json::from_str::<UnnormalizedModuleFederationConfig>(
                r#"{"library":{"type":"var"}}"#
            )
            .is_err()
        );
        assert!(
            serde_json::from_str::<UnnormalizedModuleFederationConfig>(
                r#"{"remotes":{"catalog":{"external":"catalog@/remote.js","unknown":true}}}"#
            )
            .is_err()
        );
        let empty_url: UnnormalizedModuleFederationConfig =
            serde_json::from_str(r#"{"remotes":{"catalog":"catalog@"}}"#).unwrap();
        assert!(empty_url.normalize().is_err());
    }

    #[test]
    fn deserializes_shared_consumer_options() {
        let options = serde_json::from_str::<UnnormalizedModuleFederationSharedOptions>(
            r#"{"import":"./fallback.js","requiredVersion":"^2.0.0","singleton":true,"strictVersion":true}"#,
        )
        .unwrap();
        assert!(options.singleton.unwrap());
        let disabled = serde_json::from_str::<UnnormalizedModuleFederationConfig>(
            r#"{"shared":{"react":{"requiredVersion":false}}}"#,
        )
        .unwrap()
        .normalize()
        .unwrap();
        assert!(disabled.shared[0].required_version_disabled);
    }

    #[test]
    fn normalizes_enhanced_runtime_options() {
        let config = serde_json::from_str::<UnnormalizedModuleFederationConfig>(
            r#"{
                "name":"host",
                "implementation":"custom-runtime",
                "shareStrategy":"loaded-first",
                "runtimePlugins":["./first.js",["./second.js",{"marker":"loaded"}],["./third.js",[1,"two",null]],["./fourth.js",false]]
            }"#,
        )
        .unwrap()
        .normalize()
        .unwrap();
        assert!(matches!(
            config.share_strategy,
            crate::module_federation::ModuleFederationShareStrategy::LoadedFirst
        ));
        assert_eq!(config.implementation.as_deref(), Some("custom-runtime"));
        assert_eq!(config.runtime_plugins[0].request, "./first.js");
        assert_eq!(config.runtime_plugins[0].params, "{}");
        assert_eq!(config.runtime_plugins[1].params, r#"{"marker":"loaded"}"#);
        assert_eq!(config.runtime_plugins[2].params, r#"[1,"two",null]"#);
        assert_eq!(config.runtime_plugins[3].params, "false");
    }

    #[test]
    fn rejects_invalid_enhanced_runtime_options() {
        for json in [
            r#"{"runtimePlugins":[["./plugin.js",1,2]]}"#,
            r#"{"runtimePlugins":[[123,{}]]}"#,
            r#"{"runtimePlugins":[""]}"#,
            r#"{"shareStrategy":"auto"}"#,
            r#"{"implementation":"  "}"#,
        ] {
            let result = serde_json::from_str::<UnnormalizedModuleFederationConfig>(json)
                .and_then(|config| config.normalize().map_err(serde::de::Error::custom));
            assert!(result.is_err(), "{json}");
        }
    }

    #[test]
    fn distinguishes_share_ranges_from_import_requests() {
        let input: UnnormalizedModuleFederationConfig = serde_json::from_str(
            r#"{
                "remotes": {"catalog": "catalog@/entry.js"},
                "shared": [
                    {"react": "^19.0.0", "pkg": ">=1.2 <2 || 3.x", "wild": "*"},
                    {"alias": "vite", "local": "./local-provider.js", "scoped": "@scope/pkg"},
                    {"explicit": {"import": "vite", "version": "2.1.0"}},
                    "v2-provider"
                ]
            }"#,
        )
        .unwrap();
        let config = input.normalize().unwrap();
        let sharing: Vec<_> = config
            .shared
            .iter()
            .map(|entry| {
                (
                    entry.request.as_str(),
                    entry.import.as_deref(),
                    entry.required_version.as_deref(),
                )
            })
            .collect();
        assert_eq!(
            sharing,
            [
                ("pkg", Some("pkg"), Some(">=1.2 <2 || 3.x")),
                ("react", Some("react"), Some("^19.0.0")),
                ("wild", Some("wild"), Some("*")),
                ("alias", Some("vite"), None),
                ("local", Some("./local-provider.js"), None),
                ("scoped", Some("@scope/pkg"), None),
                ("explicit", Some("vite"), None),
                ("v2-provider", Some("v2-provider"), None),
            ]
        );
        assert_eq!(config.shared[6].version.as_deref(), Some("2.1.0"));

        let invalid: UnnormalizedModuleFederationConfig =
            serde_json::from_str(r#"{"shared":{"react":"^not-a-version"}}"#).unwrap();
        assert!(
            invalid
                .normalize()
                .unwrap_err()
                .to_string()
                .contains("'react' has an invalid version range")
        );
    }

    #[test]
    fn normalizes_only_safe_container_filenames() {
        let config = |filename: &str| {
            let options: UnnormalizedModuleFederationConfig =
                serde_json::from_value(serde_json::json!({
                    "name": "catalog",
                    "filename": filename,
                    "exposes": {"./message": "./message.js"},
                }))
                .unwrap();
            options.normalize()
        };
        let normalize = |json| {
            serde_json::from_value::<UnnormalizedModuleFederationConfig>(json)
                .unwrap()
                .normalize()
        };
        let producer = |name: &str| serde_json::json!({"name": name, "exposes": {"./message": "./message.js"}});
        let default = normalize(producer("nested/catalog")).unwrap();
        assert_eq!(
            default.container_filename().as_deref(),
            Some("nested/catalog.js")
        );
        for name in ["../catalog", "catalog?draft", "catalog#draft"] {
            let error = normalize(producer(name)).unwrap_err();
            assert!(
                error
                    .to_string()
                    .contains("filename must be a safe relative path")
            );
        }
        let mut explicit = producer("catalog#draft");
        explicit["filename"] = serde_json::json!("remoteEntry.js");
        let explicit = normalize(explicit).unwrap();
        assert_eq!(
            explicit.container_filename().as_deref(),
            Some("remoteEntry.js")
        );
        let host = normalize(serde_json::json!({"name": "@scope/catalog"})).unwrap();
        assert!(host.container_filename().is_none());

        for filename in ["remoteEntry.js", "nested/remoteEntry.js"] {
            assert_eq!(
                config(filename).unwrap().filename.as_deref(),
                Some(filename)
            );
        }
        for invalid in [
            "",
            "/remoteEntry.js",
            "../remoteEntry.js",
            "nested//remoteEntry.js",
            "nested/.",
            "nested\\remoteEntry.js",
            "C:/remoteEntry.js",
            "https://example.test/remoteEntry.js",
            "remoteEntry.js?x=1",
            "remoteEntry.js#fragment",
        ] {
            let error = config(invalid).unwrap_err();
            assert!(
                error
                    .to_string()
                    .contains("filename must be a safe relative path"),
                "{error}"
            );
        }
    }

    #[test]
    fn validates_dts_producer_options() {
        for json in [
            r#"{"name":"remote","exposes":{"./Widget":"./src/Widget.tsx"},"dts":{"generateTypes":true}}"#,
            r#"{"name":"remote","exposes":{"./Widget":"./src/Widget.tsx"},"dts":{"generateTypes":{"tsConfigPath":"./configs/tsconfig.json","abortOnError":false,"extractThirdParty":true,"extractRemoteTypes":false}}}"#,
        ] {
            let config = serde_json::from_str::<UnnormalizedModuleFederationConfig>(json)
                .unwrap()
                .normalize()
                .unwrap();
            assert!(config.dts_enabled, "{json}");
        }
        let disabled =
            serde_json::from_str::<UnnormalizedModuleFederationConfig>(r#"{"dts":false}"#)
                .unwrap()
                .normalize()
                .unwrap();
        assert!(!disabled.dts_enabled);

        for json in [
            r#"{"dts":true}"#,
            r#"{"dts":{"generateTypes":true}}"#,
            r#"{"name":"remote","exposes":{},"dts":{"generateTypes":true}}"#,
            r#"{"name":"remote","exposes":{"./A":"./a.ts"},"dts":{"generateTypes":false}}"#,
            r#"{"name":"remote","exposes":{"./A":"./a.ts"},"dts":{"consumeTypes":true,"generateTypes":true}}"#,
            r#"{"name":"remote","exposes":{"./A":"./a.ts"},"dts":{"generateTypes":{"outputDir":"/tmp"}}}"#,
            r#"{"name":"remote","exposes":{"./A":"./a.ts"},"dts":{"generateTypes":{"tsConfigPath":"../secret.json"}}}"#,
            r#"{"name":"remote","exposes":{"./A":"./a.ts"},"dts":{"generateTypes":{"tsConfigPath":"/tmp/tsconfig.json"}}}"#,
            r#"{"name":"remote","exposes":{"./A":"./a.ts"},"dts":{"generateTypes":{"tsConfigPath":"C:\\secret.json"}}}"#,
        ] {
            let result = serde_json::from_str::<UnnormalizedModuleFederationConfig>(json)
                .and_then(|config| config.normalize().map_err(serde::de::Error::custom));
            assert!(result.is_err(), "{json}");
        }
    }

    #[test]
    fn normalizes_provider_versions() {
        for (options, expected) in [
            (r#"{}"#, None),
            (r#"{"version":"7.0.0"}"#, Some("7.0.0")),
            (r#"{"version":false}"#, Some("0")),
        ] {
            let source = format!(r#"{{"shared":{{"react":{options}}}}}"#);
            let config: UnnormalizedModuleFederationConfig = serde_json::from_str(&source).unwrap();
            let shared = &config.normalize().unwrap().shared[0];
            assert_eq!(shared.version.as_deref(), expected);
            assert!(!shared.required_version_disabled);
        }
        let config: UnnormalizedModuleFederationConfig =
            serde_json::from_str(r#"{"shared":{"react":{"version":true}}}"#).unwrap();
        assert!(config.normalize().is_err());
    }
}
