use anyhow::Result;
use turbo_tasks::{ResolvedVc, ValueToString, Vc};
use turbo_tasks_fs::{FileSystemEntryType, FileSystemPath};
use turbopack_core::{
    chunk::{ChunkingType, TracedMode},
    file_source::FileSource,
    module::Module,
    raw_module::RawModule,
    reference::ModuleReference,
    resolve::{ModuleResolveResult, RequestKey},
};

#[turbo_tasks::value]
#[derive(Hash, Clone, Debug, ValueToString)]
#[value_to_string("package.json {package_json}")]
pub struct PackageJsonReference {
    pub package_json: FileSystemPath,
}

#[turbo_tasks::value_impl]
impl PackageJsonReference {
    #[turbo_tasks::function]
    pub fn new(package_json: FileSystemPath) -> Vc<Self> {
        Self::cell(PackageJsonReference { package_json })
    }
}

#[turbo_tasks::value_impl]
impl ModuleReference for PackageJsonReference {
    #[turbo_tasks::plain_function]
    async fn resolve_reference(&self) -> Result<Vc<ModuleResolveResult>> {
        Ok(*ModuleResolveResult::module(ResolvedVc::upcast(
            RawModule::new(Vc::upcast(FileSource::new(self.package_json.clone())))
                .to_resolved()
                .await?,
        )))
    }

    fn chunking_type(&self) -> Option<ChunkingType> {
        Some(ChunkingType::Traced {
            mode: TracedMode::Transitive,
        })
    }
}

/// The `package.json` files that Node.js reads to decide whether the `.js` files another reference
/// resolves to are CommonJS or ESM.
///
/// Used when tracing files that are referenced as plain files (e.g. with
/// `new URL('./file.js', import.meta.url)`), since those aren't analyzed as modules, which would
/// reference their `package.json` (see [`PackageJsonReference`]). When such a file is loaded at
/// runtime, e.g. with `createRequire(import.meta.url)(...)`, Node.js still needs that
/// `package.json`.
#[turbo_tasks::value]
#[derive(Hash, Debug, ValueToString)]
#[value_to_string("package scope of {inner}")]
pub struct PackageScopeReference {
    inner: ResolvedVc<Box<dyn ModuleReference>>,
}

#[turbo_tasks::value_impl]
impl PackageScopeReference {
    #[turbo_tasks::function]
    pub fn new(inner: ResolvedVc<Box<dyn ModuleReference>>) -> Vc<Self> {
        Self::cell(PackageScopeReference { inner })
    }
}

#[turbo_tasks::value_impl]
impl ModuleReference for PackageScopeReference {
    #[turbo_tasks::function]
    async fn resolve_reference(&self) -> Result<Vc<ModuleResolveResult>> {
        let result = self.inner.resolve_reference().await?;
        let mut package_jsons = Vec::new();
        let mut affecting_sources = Vec::new();
        for module in result.primary_modules_raw_iter() {
            let path = module.ident().await?.path.clone();
            if path.extension() != Some("js") {
                continue;
            }
            if let Some((package_json, symlinks)) = package_scope(path.parent()).await? {
                for symlink in symlinks {
                    affecting_sources.push(ResolvedVc::upcast(
                        FileSource::new(symlink).to_resolved().await?,
                    ));
                }
                package_jsons.push((
                    RequestKey::new(package_json.path.clone()),
                    ResolvedVc::upcast(
                        RawModule::new(Vc::upcast(FileSource::new(package_json)))
                            .to_resolved()
                            .await?,
                    ),
                ));
            }
        }
        Ok(*ModuleResolveResult::modules_with_affecting_sources(
            package_jsons,
            affecting_sources,
        ))
    }

    fn chunking_type(&self) -> Option<ChunkingType> {
        Some(ChunkingType::Traced {
            mode: TracedMode::Transitive,
        })
    }
}

/// Returns the package scope `package.json` of a directory, like Node.js looks it up: the closest
/// `package.json`, without looking past a `node_modules` directory. Returns its real path and the
/// symlinks that lead to it.
async fn package_scope(
    mut dir: FileSystemPath,
) -> Result<Option<(FileSystemPath, Box<[FileSystemPath]>)>> {
    loop {
        if dir.file_name() == "node_modules" {
            return Ok(None);
        }
        let realpath = dir.join("package.json")?.realpath_with_links().await?;
        if let Ok(path) = &realpath.path_result
            && *path.get_type().await? == FileSystemEntryType::File
        {
            return Ok(Some((path.clone(), realpath.symlinks.clone())));
        }
        if dir.is_root() {
            return Ok(None);
        }
        dir = dir.parent();
    }
}
