//! Per-OS memory pressure detection.
//!
//! [`memory_sample`] reports how much memory is left under every limit the
//! process is bound by and, on Linux, how much tasks stall waiting on memory.
//! [`memory_pressure`] condenses a sample into a single value in the range
//! `0..=100`, where `0` means no memory pressure and `100` means maximum
//! memory pressure. Platforms that do not expose these signals (or for which
//! the query fails) return `None`.

/// Memory left under one limit: physical memory, or a cgroup's limit.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MemoryHeadroom {
    /// Bytes still available under `limit`.
    pub available: u64,
    /// The limit in bytes.
    pub limit: u64,
}

/// Linux pressure stall information (PSI) for memory: the percentage of the
/// last 10 seconds (`avg10`) in which some (`some`) or all (`full`) tasks were
/// stalled waiting on memory.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct MemoryStall {
    pub some: f64,
    pub full: f64,
}

/// A snapshot of the memory left to the process. See
/// [`super::TurboMalloc::memory_sample`].
#[derive(Debug, Clone, Default, PartialEq)]
pub struct MemorySample {
    /// Every limit the process is bound by: physical memory first, then (on
    /// Linux) each cgroup level with a limit below physical memory, from the
    /// process's own cgroup up to the root.
    pub headroom: Vec<MemoryHeadroom>,
    /// Memory stalls, from the process's cgroup when available (cgroup v2),
    /// otherwise system-wide. `None` where PSI isn't available.
    pub stall: Option<MemoryStall>,
}

impl MemorySample {
    /// The smallest fraction of a limit still available, across all limits.
    /// `None` without any limit.
    pub fn available_fraction(&self) -> Option<f64> {
        self.headroom
            .iter()
            .filter(|h| h.limit > 0)
            .map(|h| (h.available as f64 / h.limit as f64).min(1.0))
            .reduce(f64::min)
    }

    /// Condenses the sample into a value in the range `0..=100`: the `some`
    /// stall percentage when PSI is available, otherwise the percentage of the
    /// tightest limit that is in use.
    pub fn pressure(&self) -> Option<u8> {
        if let Some(stall) = self.stall {
            return Some(clamp_percent(stall.some));
        }
        self.headroom
            .iter()
            .filter(|h| h.limit > 0)
            .map(|h| h.limit.saturating_sub(h.available) as f64 * 100.0 / h.limit as f64)
            .reduce(f64::max)
            .map(clamp_percent)
    }
}

/// See [`super::TurboMalloc::memory_sample`].
pub fn memory_sample() -> Option<MemorySample> {
    platform::memory_sample()
}

/// See [`super::TurboMalloc::memory_pressure`].
pub fn memory_pressure() -> Option<u8> {
    memory_sample()?.pressure()
}

fn clamp_percent(value: f64) -> u8 {
    if !value.is_finite() {
        return 0;
    }
    value.round().clamp(0.0, 100.0) as u8
}

#[cfg(all(target_os = "linux", not(target_family = "wasm"), not(miri)))]
mod platform {
    use std::path::{Component, Path, PathBuf};

    use crate::memory_pressure::{MemoryHeadroom, MemorySample, MemoryStall};

    const CGROUP_V2_ROOT: &str = "/sys/fs/cgroup";
    const CGROUP_V1_MEMORY_ROOT: &str = "/sys/fs/cgroup/memory";

    pub fn memory_sample() -> Option<MemorySample> {
        sample(&|path| std::fs::read_to_string(path).ok())
    }

    /// Reads a file, or `None` when it can't be read.
    pub(super) type ReadFile<'a> = &'a dyn Fn(&Path) -> Option<String>;

    /// Samples memory through `read`, so tests can stub the files.
    ///
    /// Physical memory comes from `/proc/meminfo`: `MemAvailable` already
    /// excludes reclaimable page cache. Each cgroup level is compared with its
    /// own limit, and physical memory caps what a cgroup can still use under
    /// its limit.
    pub(super) fn sample(read: ReadFile) -> Option<MemorySample> {
        let meminfo = read(Path::new("/proc/meminfo"));
        let meminfo_bytes = |key| {
            meminfo
                .as_deref()
                .and_then(|m| read_key(m, key))?
                .checked_mul(1024)
        };
        let total = meminfo_bytes("MemTotal").filter(|&total| total > 0);
        let mem_available = meminfo_bytes("MemAvailable");
        let cgroup = memory_cgroup(read);

        let mut headroom = Vec::new();
        if let Some(total) = total {
            if let Some(available) = mem_available {
                headroom.push(MemoryHeadroom {
                    available,
                    limit: total,
                });
            }
            headroom.extend(
                cgroup_headroom(read, cgroup.as_ref(), total)
                    .into_iter()
                    .map(|h| MemoryHeadroom {
                        available: mem_available.map_or(h.available, |a| h.available.min(a)),
                        limit: h.limit,
                    }),
            );
        }

        // `/proc/pressure/memory` is system-wide even inside a cgroup, so
        // prefer the cgroup's own (cgroup v2 only).
        let stall = cgroup
            .as_ref()
            .filter(|cgroup| cgroup.version == CgroupVersion::V2)
            .and_then(|cgroup| read(&cgroup.dir.join("memory.pressure")))
            .and_then(|content| parse_psi(&content))
            .or_else(|| {
                read(Path::new("/proc/pressure/memory")).and_then(|content| parse_psi(&content))
            });

        if headroom.is_empty() && stall.is_none() {
            return None;
        }
        Some(MemorySample { headroom, stall })
    }

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    enum CgroupVersion {
        V1,
        V2,
    }

    struct MemoryCgroup {
        version: CgroupVersion,
        /// The cgroup's directory, under the controller's mount point.
        dir: PathBuf,
    }

    impl MemoryCgroup {
        fn root(&self) -> &'static Path {
            Path::new(match self.version {
                CgroupVersion::V1 => CGROUP_V1_MEMORY_ROOT,
                CgroupVersion::V2 => CGROUP_V2_ROOT,
            })
        }
    }

    /// `<root>/<path>`, with `.` and `..` in `path` resolved lexically. `None`
    /// when `path` leads above `root`: a path relative to a cgroup namespace
    /// can start with `..` when the process is outside that namespace's root.
    fn cgroup_dir(root: &str, path: &str) -> Option<PathBuf> {
        let root = Path::new(root);
        let mut dir = root.to_path_buf();
        for component in Path::new(path).components() {
            match component {
                Component::Normal(part) => dir.push(part),
                Component::ParentDir => {
                    if dir == root {
                        return None;
                    }
                    dir.pop();
                }
                Component::RootDir | Component::CurDir | Component::Prefix(_) => {}
            }
        }
        Some(dir)
    }

    /// The memory cgroup this process belongs to, if any.
    ///
    /// `/proc/self/cgroup` has one `<id>:<controllers>:<path>` line per
    /// hierarchy. A cgroup v1 `memory` controller takes precedence: on hybrid
    /// hosts the unified (`0::`) hierarchy then has no memory controller. The
    /// path is relative to the hierarchy's root, which is where it's mounted
    /// unless the process is in a container without its own cgroup namespace;
    /// then the path doesn't exist under the mount point and we use the mount
    /// point itself (the container's cgroup).
    fn memory_cgroup(read: ReadFile) -> Option<MemoryCgroup> {
        let content = read(Path::new("/proc/self/cgroup"))?;
        let mut v2_path = None;
        for line in content.lines() {
            let mut parts = line.splitn(3, ':');
            let (Some(_id), Some(controllers), Some(path)) =
                (parts.next(), parts.next(), parts.next())
            else {
                continue;
            };
            if controllers.split(',').any(|c| c == "memory") {
                let dir = [
                    cgroup_dir(CGROUP_V1_MEMORY_ROOT, path),
                    Some(PathBuf::from(CGROUP_V1_MEMORY_ROOT)),
                ]
                .into_iter()
                .flatten()
                .find(|dir| read(&dir.join("memory.usage_in_bytes")).is_some())?;
                return Some(MemoryCgroup {
                    version: CgroupVersion::V1,
                    dir,
                });
            }
            if line.starts_with("0::") && v2_path.is_none() {
                v2_path = Some(path.to_string());
            }
        }

        let own = cgroup_dir(CGROUP_V2_ROOT, &v2_path?);
        let root = PathBuf::from(CGROUP_V2_ROOT);
        // The root cgroup has no `memory.current`, but its `memory.pressure`
        // is still useful, so fall back to it either way.
        let dir = own
            .filter(|own| read(&own.join("memory.current")).is_some())
            .unwrap_or(root);
        Some(MemoryCgroup {
            version: CgroupVersion::V2,
            dir,
        })
    }

    /// Memory left under each cgroup limit that is below physical memory: the
    /// process's own cgroup and its ancestors, since any of them can trigger
    /// an OOM kill. Usage counts reclaimable page cache, so subtract inactive
    /// file pages, the same "working set" container tooling uses.
    ///
    /// Ancestors are read up to the controller's mount point. With cgroup v1
    /// an ancestor can be outside the container's view;
    /// `hierarchical_memory_limit` still bounds the own cgroup's usage then.
    fn cgroup_headroom(
        read: ReadFile,
        cgroup: Option<&MemoryCgroup>,
        total: u64,
    ) -> Vec<MemoryHeadroom> {
        let Some(cgroup) = cgroup else {
            return Vec::new();
        };
        let v1 = cgroup.version == CgroupVersion::V1;
        let root = cgroup.root();
        let mut headroom = Vec::new();
        let mut consider = |limit: Option<u64>, usage: Option<u64>, inactive_file: u64| {
            let (Some(limit), Some(usage)) = (limit, usage) else {
                return;
            };
            if limit == 0 || limit >= total {
                return;
            }
            let working_set = usage.saturating_sub(inactive_file);
            headroom.push(MemoryHeadroom {
                available: limit.saturating_sub(working_set),
                limit,
            });
        };

        let mut dir = cgroup.dir.as_path();
        while dir.starts_with(root) {
            let stat = read(&dir.join("memory.stat"));
            let usage = read_number(
                read,
                &dir.join(if v1 {
                    "memory.usage_in_bytes"
                } else {
                    "memory.current"
                }),
            );
            let inactive_file = stat
                .as_deref()
                .and_then(|stat| {
                    read_key(
                        stat,
                        if v1 {
                            "total_inactive_file"
                        } else {
                            "inactive_file"
                        },
                    )
                })
                .unwrap_or(0);
            consider(
                // `max` (cgroup v2) doesn't parse, so it's ignored.
                read_number(
                    read,
                    &dir.join(if v1 {
                        "memory.limit_in_bytes"
                    } else {
                        "memory.max"
                    }),
                ),
                usage,
                inactive_file,
            );
            if v1 && dir == cgroup.dir {
                consider(
                    stat.as_deref()
                        .and_then(|stat| read_key(stat, "hierarchical_memory_limit")),
                    usage,
                    inactive_file,
                );
            }
            if dir == root {
                break;
            }
            let Some(parent) = dir.parent() else {
                break;
            };
            dir = parent;
        }
        headroom
    }

    fn read_number(read: ReadFile, path: &Path) -> Option<u64> {
        read(path)?.trim().parse().ok()
    }

    /// The number after `key` (optionally followed by `:`) at the start of a
    /// line, as in `/proc/meminfo` (`MemTotal: 123 kB`) and `memory.stat`
    /// (`inactive_file 123`).
    fn read_key(content: &str, key: &str) -> Option<u64> {
        content.lines().find_map(|line| {
            let rest = line.strip_prefix(key)?;
            let rest = rest.strip_prefix(':').unwrap_or(rest);
            if !rest.starts_with(|c: char| c.is_ascii_whitespace()) {
                return None;
            }
            rest.split_ascii_whitespace().next()?.parse().ok()
        })
    }

    /// Parses the `avg10` values of the `some` and `full` lines of a PSI file:
    ///   some avg10=0.00 avg60=0.00 avg300=0.00 total=...
    ///   full avg10=0.00 avg60=0.00 avg300=0.00 total=...
    /// `None` without a `some` line; `full` defaults to 0.
    fn parse_psi(content: &str) -> Option<MemoryStall> {
        let avg10 = |kind: &str| {
            content.lines().find_map(|line| {
                line.strip_prefix(kind)?
                    .strip_prefix(' ')?
                    .split_ascii_whitespace()
                    .find_map(|field| field.strip_prefix("avg10="))?
                    .parse::<f64>()
                    .ok()
                    .filter(|value| value.is_finite())
            })
        };
        Some(MemoryStall {
            some: avg10("some")?,
            full: avg10("full").unwrap_or(0.0),
        })
    }

    #[cfg(test)]
    mod tests {
        use std::{collections::HashMap, path::Path};

        use super::{parse_psi, sample};
        use crate::memory_pressure::{MemoryHeadroom, MemorySample, MemoryStall};

        const GIB: u64 = 1024 * 1024 * 1024;
        const TOTAL: u64 = 16 * GIB;

        fn gib(value: f64) -> u64 {
            (value * GIB as f64).round() as u64
        }

        fn meminfo(available: u64) -> String {
            format!(
                "MemTotal: {} kB\nMemFree: 1 kB\nMemAvailable: {} kB\n",
                TOTAL / 1024,
                available / 1024
            )
        }

        fn psi(some: f64, full: f64) -> String {
            format!(
                "some avg10={some:.2} avg60=0.00 avg300=0.00 total=0\nfull avg10={full:.2} \
                 avg60=0.00 avg300=0.00 total=0\n"
            )
        }

        fn sample_from(files: &[(&str, String)]) -> Option<MemorySample> {
            let files: HashMap<&str, &str> = files.iter().map(|(k, v)| (*k, v.as_str())).collect();
            sample(&|path: &Path| files.get(path.to_str()?).map(|v| v.to_string()))
        }

        fn fraction(files: &[(&str, String)]) -> f64 {
            sample_from(files).unwrap().available_fraction().unwrap()
        }

        fn assert_close(actual: f64, expected: f64) {
            assert!(
                (actual - expected).abs() < 1e-3,
                "expected {expected}, got {actual}"
            );
        }

        #[test]
        fn uses_mem_available_without_a_cgroup_limit() {
            let sample = sample_from(&[
                ("/proc/self/cgroup", "0::/\n".into()),
                ("/proc/meminfo", meminfo(4 * GIB)),
                ("/proc/pressure/memory", psi(1.5, 0.5)),
            ])
            .unwrap();
            assert_eq!(
                sample,
                MemorySample {
                    headroom: vec![MemoryHeadroom {
                        available: 4 * GIB,
                        limit: TOTAL
                    }],
                    stall: Some(MemoryStall {
                        some: 1.5,
                        full: 0.5
                    }),
                }
            );
            assert_close(sample.available_fraction().unwrap(), 0.25);
        }

        #[test]
        fn uses_the_cgroup_v2_limit_minus_the_working_set() {
            let sample = sample_from(&[
                ("/proc/self/cgroup", "0::/build\n".into()),
                ("/proc/meminfo", meminfo(10 * GIB)),
                ("/sys/fs/cgroup/build/memory.max", format!("{}\n", 4 * GIB)),
                (
                    "/sys/fs/cgroup/build/memory.current",
                    format!("{}\n", gib(3.8)),
                ),
                (
                    "/sys/fs/cgroup/build/memory.stat",
                    format!("active_file 1\ninactive_file {}\n", gib(0.2)),
                ),
                ("/sys/fs/cgroup/build/memory.pressure", psi(12.0, 3.0)),
                ("/proc/pressure/memory", psi(0.0, 0.0)),
            ])
            .unwrap();
            // The cgroup's own PSI wins over the system-wide one.
            assert_eq!(
                sample.stall,
                Some(MemoryStall {
                    some: 12.0,
                    full: 3.0
                })
            );
            // Each limit is reported against its own size.
            assert_eq!(
                sample.headroom,
                vec![
                    MemoryHeadroom {
                        available: 10 * GIB,
                        limit: TOTAL
                    },
                    MemoryHeadroom {
                        available: 4 * GIB - (gib(3.8) - gib(0.2)),
                        limit: 4 * GIB
                    },
                ]
            );
            assert_close(sample.available_fraction().unwrap(), 0.1);
        }

        #[test]
        fn uses_a_cgroup_v2_ancestor_limit_when_it_is_the_tightest() {
            assert_close(
                fraction(&[
                    ("/proc/self/cgroup", "0::/parent/build\n".into()),
                    ("/proc/meminfo", meminfo(10 * GIB)),
                    ("/sys/fs/cgroup/parent/build/memory.max", "max\n".into()),
                    (
                        "/sys/fs/cgroup/parent/build/memory.current",
                        format!("{GIB}\n"),
                    ),
                    (
                        "/sys/fs/cgroup/parent/build/memory.stat",
                        "inactive_file 0\n".into(),
                    ),
                    ("/sys/fs/cgroup/parent/memory.max", format!("{}\n", 2 * GIB)),
                    (
                        "/sys/fs/cgroup/parent/memory.current",
                        format!("{}\n", gib(1.9)),
                    ),
                    (
                        "/sys/fs/cgroup/parent/memory.stat",
                        "inactive_file 0\n".into(),
                    ),
                ]),
                0.05,
            );
        }

        #[test]
        fn compares_each_cgroup_with_its_own_limit() {
            assert_close(
                fraction(&[
                    ("/proc/self/cgroup", "0::/parent/build\n".into()),
                    ("/proc/meminfo", meminfo(14 * GIB)),
                    // The build's own limit has 50% left...
                    ("/sys/fs/cgroup/parent/build/memory.max", format!("{GIB}\n")),
                    (
                        "/sys/fs/cgroup/parent/build/memory.current",
                        format!("{}\n", gib(0.5)),
                    ),
                    (
                        "/sys/fs/cgroup/parent/build/memory.stat",
                        "inactive_file 0\n".into(),
                    ),
                    // ...but its parent, shared with siblings, has only 6% left.
                    (
                        "/sys/fs/cgroup/parent/memory.max",
                        format!("{}\n", 10 * GIB),
                    ),
                    (
                        "/sys/fs/cgroup/parent/memory.current",
                        format!("{}\n", gib(9.4)),
                    ),
                    (
                        "/sys/fs/cgroup/parent/memory.stat",
                        "inactive_file 0\n".into(),
                    ),
                ]),
                0.06,
            );
        }

        #[test]
        fn ignores_limits_at_or_above_physical_memory() {
            let sample = sample_from(&[
                ("/proc/self/cgroup", "0::/build\n".into()),
                ("/proc/meminfo", meminfo(8 * GIB)),
                ("/sys/fs/cgroup/build/memory.max", format!("{}\n", 32 * GIB)),
                ("/sys/fs/cgroup/build/memory.current", format!("{GIB}\n")),
            ])
            .unwrap();
            assert_eq!(sample.headroom.len(), 1);
        }

        #[test]
        fn caps_cgroup_headroom_by_mem_available() {
            let sample = sample_from(&[
                ("/proc/self/cgroup", "0::/build\n".into()),
                ("/proc/meminfo", meminfo(GIB)),
                ("/sys/fs/cgroup/build/memory.max", format!("{}\n", 8 * GIB)),
                ("/sys/fs/cgroup/build/memory.current", format!("{GIB}\n")),
            ])
            .unwrap();
            assert_eq!(
                sample.headroom[1],
                MemoryHeadroom {
                    available: GIB,
                    limit: 8 * GIB
                }
            );
        }

        #[test]
        fn reads_usage_of_cgroup_v1_ancestors() {
            assert_close(
                fraction(&[
                    ("/proc/self/cgroup", "7:memory:/parent/build\n".into()),
                    ("/proc/meminfo", meminfo(14 * GIB)),
                    (
                        "/sys/fs/cgroup/memory/parent/build/memory.limit_in_bytes",
                        "9223372036854771712\n".into(),
                    ),
                    (
                        "/sys/fs/cgroup/memory/parent/build/memory.usage_in_bytes",
                        format!("{}\n", gib(0.5)),
                    ),
                    (
                        "/sys/fs/cgroup/memory/parent/build/memory.stat",
                        format!(
                            "hierarchical_memory_limit {}\ntotal_inactive_file 0\n",
                            4 * GIB
                        ),
                    ),
                    // Siblings use most of the parent's limit.
                    (
                        "/sys/fs/cgroup/memory/parent/memory.limit_in_bytes",
                        format!("{}\n", 4 * GIB),
                    ),
                    (
                        "/sys/fs/cgroup/memory/parent/memory.usage_in_bytes",
                        format!("{}\n", gib(3.8)),
                    ),
                    (
                        "/sys/fs/cgroup/memory/parent/memory.stat",
                        "total_inactive_file 0\n".into(),
                    ),
                ]),
                0.05,
            );
        }

        #[test]
        fn uses_the_own_cgroup_v1_memory_cgroup_on_hybrid_hosts() {
            let sample = sample_from(&[
                (
                    "/proc/self/cgroup",
                    "12:cpu,cpuacct:/docker/abc\n11:memory:/docker/abc\n0::/docker/abc\n".into(),
                ),
                ("/proc/meminfo", meminfo(10 * GIB)),
                // The controller root has no limit.
                (
                    "/sys/fs/cgroup/memory/memory.limit_in_bytes",
                    "9223372036854771712\n".into(),
                ),
                (
                    "/sys/fs/cgroup/memory/memory.usage_in_bytes",
                    format!("{}\n", 6 * GIB),
                ),
                (
                    "/sys/fs/cgroup/memory/memory.stat",
                    "total_inactive_file 0\n".into(),
                ),
                (
                    "/sys/fs/cgroup/memory/docker/abc/memory.limit_in_bytes",
                    format!("{}\n", 4 * GIB),
                ),
                (
                    "/sys/fs/cgroup/memory/docker/abc/memory.usage_in_bytes",
                    format!("{}\n", gib(3.9)),
                ),
                (
                    "/sys/fs/cgroup/memory/docker/abc/memory.stat",
                    format!(
                        "hierarchical_memory_limit 9223372036854771712\ntotal_inactive_file {}\n",
                        gib(0.1)
                    ),
                ),
                // Unified hierarchy on a hybrid host: no memory controller here.
                ("/sys/fs/cgroup/docker/abc/memory.pressure", psi(50.0, 50.0)),
                ("/proc/pressure/memory", psi(2.0, 1.0)),
            ])
            .unwrap();
            assert_close(sample.available_fraction().unwrap(), 0.05);
            // There's no per-cgroup PSI with cgroup v1.
            assert_eq!(sample.stall.unwrap().some, 2.0);
        }

        #[test]
        fn applies_a_cgroup_v1_hierarchical_limit() {
            assert_close(
                fraction(&[
                    ("/proc/self/cgroup", "5:memory:/job\n".into()),
                    ("/proc/meminfo", meminfo(10 * GIB)),
                    (
                        "/sys/fs/cgroup/memory/job/memory.limit_in_bytes",
                        "9223372036854771712\n".into(),
                    ),
                    (
                        "/sys/fs/cgroup/memory/job/memory.usage_in_bytes",
                        format!("{}\n", gib(1.5)),
                    ),
                    (
                        "/sys/fs/cgroup/memory/job/memory.stat",
                        format!(
                            "hierarchical_memory_limit {}\ntotal_inactive_file 0\n",
                            2 * GIB
                        ),
                    ),
                ]),
                0.25,
            );
        }

        #[test]
        fn falls_back_to_the_cgroup_v1_mount_point_without_a_cgroup_namespace() {
            assert_close(
                fraction(&[
                    ("/proc/self/cgroup", "11:memory:/docker/abc\n".into()),
                    ("/proc/meminfo", meminfo(10 * GIB)),
                    (
                        "/sys/fs/cgroup/memory/memory.limit_in_bytes",
                        format!("{}\n", 2 * GIB),
                    ),
                    (
                        "/sys/fs/cgroup/memory/memory.usage_in_bytes",
                        format!("{GIB}\n"),
                    ),
                    (
                        "/sys/fs/cgroup/memory/memory.stat",
                        "total_inactive_file 0\n".into(),
                    ),
                ]),
                0.5,
            );
        }

        #[test]
        fn falls_back_to_the_cgroup_v2_mount_point_without_a_cgroup_namespace() {
            let sample = sample_from(&[
                (
                    "/proc/self/cgroup",
                    "0::/system.slice/docker-abc.scope\n".into(),
                ),
                ("/proc/meminfo", meminfo(10 * GIB)),
                ("/sys/fs/cgroup/memory.max", format!("{}\n", 2 * GIB)),
                ("/sys/fs/cgroup/memory.current", format!("{}\n", gib(1.5))),
                ("/sys/fs/cgroup/memory.stat", "inactive_file 0\n".into()),
                ("/sys/fs/cgroup/memory.pressure", psi(20.0, 0.0)),
            ])
            .unwrap();
            assert_close(sample.available_fraction().unwrap(), 0.25);
            assert_eq!(sample.stall.unwrap().some, 20.0);
        }

        #[test]
        fn uses_the_root_cgroup_pressure() {
            // The root cgroup has no `memory.current`.
            let sample = sample_from(&[
                ("/proc/self/cgroup", "0::/\n".into()),
                ("/proc/meminfo", meminfo(10 * GIB)),
                ("/sys/fs/cgroup/memory.pressure", psi(7.0, 1.0)),
                ("/proc/pressure/memory", psi(3.0, 0.0)),
            ])
            .unwrap();
            assert_eq!(sample.headroom.len(), 1);
            assert_eq!(sample.stall.unwrap().some, 7.0);
        }

        #[test]
        fn falls_back_to_system_pressure_when_the_cgroup_file_is_unusable() {
            let sample = sample_from(&[
                ("/proc/self/cgroup", "0::/build\n".into()),
                ("/proc/meminfo", meminfo(10 * GIB)),
                ("/sys/fs/cgroup/build/memory.current", format!("{GIB}\n")),
                ("/sys/fs/cgroup/build/memory.pressure", "garbage\n".into()),
                ("/proc/pressure/memory", psi(4.0, 2.0)),
            ])
            .unwrap();
            assert_eq!(
                sample.stall,
                Some(MemoryStall {
                    some: 4.0,
                    full: 2.0
                })
            );
        }

        #[test]
        fn works_without_cgroups_or_psi() {
            let sample = sample_from(&[("/proc/meminfo", meminfo(4 * GIB))]).unwrap();
            assert_eq!(sample.headroom.len(), 1);
            assert_eq!(sample.stall, None);
        }

        #[test]
        fn does_not_invent_physical_headroom_without_mem_available() {
            let meminfo = format!("MemTotal: {} kB\nMemFree: 1 kB\n", TOTAL / 1024);
            // Nothing else to report: no sample at all.
            assert_eq!(sample_from(&[("/proc/meminfo", meminfo.clone())]), None);
            // Cgroup headroom and PSI are still reported, without the cap.
            let sample = sample_from(&[
                ("/proc/self/cgroup", "0::/build\n".into()),
                ("/proc/meminfo", meminfo),
                ("/sys/fs/cgroup/build/memory.max", format!("{}\n", 4 * GIB)),
                ("/sys/fs/cgroup/build/memory.current", format!("{GIB}\n")),
                ("/sys/fs/cgroup/build/memory.pressure", psi(1.0, 0.0)),
            ])
            .unwrap();
            assert_eq!(
                sample.headroom,
                vec![MemoryHeadroom {
                    available: 3 * GIB,
                    limit: 4 * GIB
                }]
            );
            assert_eq!(sample.stall.unwrap().some, 1.0);
        }

        #[test]
        fn falls_back_to_the_mount_point_for_a_path_above_the_namespace_root() {
            // Outside the cgroup namespace's root, the path starts with `..`.
            let sample = sample_from(&[
                ("/proc/self/cgroup", "0::/../../other\n".into()),
                ("/proc/meminfo", meminfo(10 * GIB)),
                ("/sys/fs/cgroup/memory.max", format!("{}\n", 2 * GIB)),
                ("/sys/fs/cgroup/memory.current", format!("{GIB}\n")),
                ("/sys/fs/cgroup/memory.pressure", psi(5.0, 0.0)),
                ("/sys/fs/other/memory.pressure", psi(99.0, 99.0)),
            ])
            .unwrap();
            assert_close(sample.available_fraction().unwrap(), 0.5);
            assert_eq!(sample.stall.unwrap().some, 5.0);

            assert_close(
                fraction(&[
                    ("/proc/self/cgroup", "4:memory:/../job\n".into()),
                    ("/proc/meminfo", meminfo(10 * GIB)),
                    (
                        "/sys/fs/cgroup/memory/memory.limit_in_bytes",
                        format!("{}\n", 2 * GIB),
                    ),
                    (
                        "/sys/fs/cgroup/memory/memory.usage_in_bytes",
                        format!("{}\n", gib(1.5)),
                    ),
                    (
                        "/sys/fs/cgroup/job/memory.usage_in_bytes",
                        format!("{GIB}\n"),
                    ),
                ]),
                0.25,
            );
        }

        #[test]
        fn returns_none_without_any_signal() {
            assert_eq!(sample_from(&[]), None);
        }

        #[test]
        fn parses_psi() {
            assert_eq!(
                parse_psi(
                    "some avg10=12.34 avg60=5.67 avg300=1.00 total=123456\nfull avg10=0.50 \
                     avg60=0.00 avg300=0.00 total=0\n"
                ),
                Some(MemoryStall {
                    some: 12.34,
                    full: 0.5
                })
            );
            assert_eq!(parse_psi(""), None);
            assert_eq!(parse_psi("garbage"), None);
        }
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use std::{
        ffi::{CStr, c_void},
        mem::size_of,
    };

    use crate::memory_pressure::{MemoryHeadroom, MemorySample};

    fn sysctl<T: Default + Copy>(name: &CStr) -> Option<T> {
        let mut value = T::default();
        let mut size: libc::size_t = size_of::<T>() as libc::size_t;
        // Safety: `sysctlbyname` writes up to `size` bytes into `&mut value`;
        // the buffer is `size_of::<T>()` bytes large. We pass a valid,
        // NUL-terminated C string as the first argument.
        let ret = unsafe {
            libc::sysctlbyname(
                name.as_ptr(),
                &mut value as *mut T as *mut c_void,
                &mut size,
                std::ptr::null_mut(),
                0,
            )
        };
        (ret == 0 && size == size_of::<T>() as libc::size_t).then_some(value)
    }

    /// Physical memory (`hw.memsize`) and the `kern.memorystatus_level`
    /// sysctl, the percentage of memory the kernel considers available
    /// (0..=100).
    pub fn memory_sample() -> Option<MemorySample> {
        let total: u64 = sysctl(c"hw.memsize")?;
        let level: libc::c_int = sysctl(c"kern.memorystatus_level")?;
        let level = u64::try_from(level).ok()?.min(100);
        Some(MemorySample {
            headroom: vec![MemoryHeadroom {
                available: total / 100 * level,
                limit: total,
            }],
            stall: None,
        })
    }
}

#[cfg(windows)]
mod platform {
    use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};

    use crate::memory_pressure::{MemoryHeadroom, MemorySample};

    /// Reads available and total physical memory from `MEMORYSTATUSEX`.
    pub fn memory_sample() -> Option<MemorySample> {
        let mut status: MEMORYSTATUSEX = unsafe { std::mem::zeroed() };
        status.dwLength = std::mem::size_of::<MEMORYSTATUSEX>() as u32;
        // Safety: `status` is a properly sized and initialized MEMORYSTATUSEX.
        let ok = unsafe { GlobalMemoryStatusEx(&mut status) };
        if ok == 0 || status.ullTotalPhys == 0 {
            return None;
        }
        Some(MemorySample {
            headroom: vec![MemoryHeadroom {
                available: status.ullAvailPhys.min(status.ullTotalPhys),
                limit: status.ullTotalPhys,
            }],
            stall: None,
        })
    }
}

#[cfg(not(any(
    all(target_os = "linux", not(target_family = "wasm"), not(miri)),
    target_os = "macos",
    windows,
)))]
mod platform {
    use crate::memory_pressure::MemorySample;

    pub fn memory_sample() -> Option<MemorySample> {
        None
    }
}

#[cfg(test)]
mod tests {
    use crate::memory_pressure::{MemoryHeadroom, MemorySample, MemoryStall};

    fn headroom(available: u64, limit: u64) -> MemoryHeadroom {
        MemoryHeadroom { available, limit }
    }

    #[test]
    fn pressure_prefers_stalls() {
        let sample = MemorySample {
            headroom: vec![headroom(1, 100)],
            stall: Some(MemoryStall {
                some: 12.4,
                full: 0.0,
            }),
        };
        assert_eq!(sample.pressure(), Some(12));
    }

    #[test]
    fn pressure_uses_the_tightest_limit_without_stalls() {
        let sample = MemorySample {
            headroom: vec![headroom(75, 100), headroom(10, 40)],
            stall: None,
        };
        assert_eq!(sample.available_fraction(), Some(0.25));
        assert_eq!(sample.pressure(), Some(75));
    }

    #[test]
    fn pressure_rounds_the_used_percentage_of_bytes() {
        let sample = MemorySample {
            headroom: vec![headroom(1, 3)],
            stall: None,
        };
        assert_eq!(sample.pressure(), Some(67));
        // Exactly half used rounds up, as before the sample existed.
        let half = MemorySample {
            headroom: vec![headroom(500, 1000)],
            stall: None,
        };
        assert_eq!(half.pressure(), Some(50));
        let point_five = MemorySample {
            headroom: vec![headroom(995, 2000)],
            stall: None,
        };
        assert_eq!(point_five.pressure(), Some(50));
    }

    #[test]
    fn pressure_is_clamped() {
        let stalled = |some| MemorySample {
            headroom: vec![],
            stall: Some(MemoryStall { some, full: 0.0 }),
        };
        assert_eq!(stalled(150.0).pressure(), Some(100));
        assert_eq!(stalled(-1.0).pressure(), Some(0));
        let over = MemorySample {
            headroom: vec![headroom(200, 100)],
            stall: None,
        };
        assert_eq!(over.pressure(), Some(0));
    }

    #[test]
    fn pressure_without_signals_is_none() {
        assert_eq!(MemorySample::default().pressure(), None);
        let zero_limit = MemorySample {
            headroom: vec![headroom(0, 0)],
            stall: None,
        };
        assert_eq!(zero_limit.pressure(), None);
    }
}
