//! Filesystem-aware path comparison for tracked inputs.
use std::{io, path::Path};

use anyhow::{Context, Result};
use same_file::Handle;

fn handle(path: &Path) -> Result<Option<Handle>> {
    match Handle::from_path(path) {
        Ok(handle) => Ok(Some(handle)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => {
            Err(error).with_context(|| format!("checking file identity: {}", path.display()))
        }
    }
}

/// Compare existing file identities, including case, Unicode and hard-link aliases.
/// Identical spellings also match when a tracked input does not exist yet.
pub fn paths_refer_to_same_file(left: &Path, right: &Path) -> Result<bool> {
    if left == right {
        return Ok(true);
    }
    Ok(match (handle(left)?, handle(right)?) {
        (Some(left), Some(right)) => left == right,
        _ => false,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_use_filesystem_identity() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let file = temp.path().join("source");
        let link = temp.path().join("alias");
        std::fs::write(&file, "source")?;
        std::fs::hard_link(&file, &link)?;
        assert!(paths_refer_to_same_file(&file, &link)?);
        assert!(!paths_refer_to_same_file(
            &file,
            &temp.path().join("missing")
        )?);
        assert!(paths_refer_to_same_file(
            &temp.path().join("missing"),
            &temp.path().join("missing")
        )?);
        Ok(())
    }
}
