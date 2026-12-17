use anyhow::Result;
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks_fs::{FileContent, FileSystemPath};
use turbopack_core::resolve::{parse::Request, pattern::Pattern};

/// Use the installed package's version unless the provider explicitly supplies one.
/// A local file or a package without a version is registered as `0`, as in webpack.
pub async fn infer_provider_version(project_path: &FileSystemPath, import: RcStr) -> Result<RcStr> {
    let request = Request::parse_string(import).await?;
    let Request::Module {
        module: Pattern::Constant(package_name),
        ..
    } = &*request
    else {
        return Ok(rcstr!("0"));
    };

    let mut directory = project_path.clone();
    loop {
        let candidate = directory
            .join("node_modules")?
            .join(package_name.as_str())?;
        if let Ok(package_dir) = candidate.realpath().await? {
            let manifest = package_dir.join("package.json")?;
            if let FileContent::Content(file) = &*manifest.read().await? {
                let manifest: serde_json::Value = serde_json::from_reader(file.read())?;
                return Ok(manifest
                    .get("version")
                    .and_then(serde_json::Value::as_str)
                    .map_or_else(|| rcstr!("0"), RcStr::from));
            }
        }
        let parent = directory.parent();
        if parent == directory {
            return Ok(rcstr!("0"));
        }
        directory = parent;
    }
}
