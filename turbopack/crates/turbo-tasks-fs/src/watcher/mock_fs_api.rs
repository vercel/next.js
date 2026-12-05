use std::{
    fs::{canonicalize, metadata},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard, PoisonError, Weak},
};

use rustc_hash::FxHashMap;
use tempfile::TempDir;
use tokio::{runtime::Handle, sync::RwLock};
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{InvalidationReason, NonLocalValue, TransientInstance, TurboTasksApi};

use crate::{
    invalidator_map::InvalidatorMap,
    watcher::{DiskFileSystemWatcherApi, DiskWatcher, DiskWatcherConfig},
};

/// A stand-in for [`DiskFileSystemInner`], carrying only the state [`DiskWatcher`] touches.
pub struct MockFileSystem {
    pub name: RcStr,
    pub root_path: PathBuf,
    pub watcher: DiskWatcher,
    pub turbo_tasks: Weak<dyn TurboTasksApi>,
    pub tokio_handle: Handle,
    pub invalidator_map: InvalidatorMap,
    pub dir_invalidator_map: InvalidatorMap,
    pub metadata_invalidator_map: InvalidatorMap,
    pub invalidation_lock: RwLock<()>,
    pub invalidation_apply_lock: Mutex<()>,
    pub run_counts: Mutex<FxHashMap<Arc<PathBuf>, u64>>,
    /// Tracked reads wait for a read lock on this before reading. Tests can hold the write lock to
    /// delay re-executions of invalidated reads, e.g. to simulate a filesystem change happening
    /// before a dependent task has re-registered its read.
    pub read_gate: RwLock<()>,
    transient_handle: TransientInstance<MockFsHandle>,
    _temp_dir: TempDir,
}

struct MockFsHandle(Weak<MockFileSystem>);

unsafe impl NonLocalValue for MockFsHandle {}

impl MockFileSystem {
    pub fn new(config: DiskWatcherConfig) -> Arc<MockFileSystem> {
        let temp_dir = TempDir::new().unwrap();
        let root_path = canonicalize(temp_dir.path()).unwrap();
        Arc::new_cyclic(|weak| MockFileSystem {
            name: rcstr!("mock"),
            root_path,
            watcher: DiskWatcher::new(config),
            turbo_tasks: turbo_tasks::turbo_tasks_weak(),
            tokio_handle: Handle::current(),
            invalidator_map: InvalidatorMap::new(),
            dir_invalidator_map: InvalidatorMap::new(),
            metadata_invalidator_map: InvalidatorMap::new(),
            invalidation_lock: RwLock::new(()),
            invalidation_apply_lock: Mutex::new(()),
            run_counts: Mutex::new(FxHashMap::default()),
            read_gate: RwLock::new(()),
            transient_handle: TransientInstance::new(MockFsHandle(weak.clone())),
            _temp_dir: temp_dir,
        })
    }

    pub async fn tracked_read_strongly_consistent(self: &Arc<Self>, path: &Path) -> u64 {
        #[turbo_tasks::function(operation, root)]
        async fn tracked_read_operation(fs: TransientInstance<MockFsHandle>, path: RcStr) {
            let fs = fs.0.upgrade().unwrap();
            let path = Arc::new(PathBuf::from(&*path));
            let _gate = fs.read_gate.read().await;

            if metadata(&*path).unwrap().is_dir() {
                fs.dir_invalidator_map
                    .insert(path.clone(), turbo_tasks::get_invalidator().unwrap());
                fs.watcher
                    .ensure_watched_dir(&path, &fs.root_path)
                    .await
                    .unwrap();
            } else {
                fs.invalidator_map
                    .insert(path.clone(), turbo_tasks::get_invalidator().unwrap());
                fs.watcher
                    .ensure_watched_file(&path, &fs.root_path)
                    .await
                    .unwrap();
            };

            let mut run_counts = fs.run_counts.lock().unwrap();
            let count = run_counts.entry(path).or_default();
            *count += 1;
        }

        tracked_read_operation(
            self.transient_handle.clone(),
            RcStr::from(path.to_str().unwrap()),
        )
        .read_strongly_consistent()
        .await
        .unwrap();
        *self
            .run_counts
            .lock()
            .unwrap()
            .get(&Arc::new(path.to_owned()))
            .unwrap()
    }
}

impl DiskFileSystemWatcherApi for MockFileSystem {
    fn name(&self) -> &RcStr {
        &self.name
    }

    fn root_path(&self) -> &Path {
        &self.root_path
    }

    fn watcher(&self) -> &DiskWatcher {
        &self.watcher
    }

    fn turbo_tasks(&self) -> Option<Arc<dyn TurboTasksApi>> {
        self.turbo_tasks.upgrade()
    }

    fn tokio_handle(&self) -> &Handle {
        &self.tokio_handle
    }

    fn invalidator_map(&self) -> &InvalidatorMap {
        &self.invalidator_map
    }

    fn dir_invalidator_map(&self) -> &InvalidatorMap {
        &self.dir_invalidator_map
    }

    fn metadata_invalidator_map(&self) -> &InvalidatorMap {
        &self.metadata_invalidator_map
    }

    fn invalidation_lock(&self) -> &RwLock<()> {
        &self.invalidation_lock
    }

    fn lock_invalidation_apply(&self) -> MutexGuard<'_, ()> {
        self.invalidation_apply_lock
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }

    fn invalidate_all(&self) {}

    fn invalidate_all_with_reason<R: InvalidationReason + Clone>(
        &self,
        _reason: impl Fn(&Path) -> R + Sync,
    ) {
    }
}
