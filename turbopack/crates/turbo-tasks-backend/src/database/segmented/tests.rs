use std::fs::OpenOptions;

use crate::{
    backend::{TrackOutcome, storage_schema::TaskStorageAccessors},
    data::{AggregationNumber, OutputValue},
    database::segmented::{segment::SEGMENT_TASKS, *},
    utils::test_temp_dir::test_temp_dir,
};

const TEST_OPTS: BackingStorageOptions = BackingStorageOptions {
    is_ci: false,
    is_short_session: true,
    skip_compaction: false,
};

struct Untracked(TaskStorage);
impl TaskStorageAccessors for Untracked {
    fn typed(&self) -> &TaskStorage {
        &self.0
    }
    fn typed_mut(&mut self) -> &mut TaskStorage {
        &mut self.0
    }
    fn track_modification(
        &mut self,
        _category: SpecificTaskDataCategory,
        _name: &str,
    ) -> TrackOutcome {
        TrackOutcome::NoChange
    }
    fn undo_track_modification(&mut self, _outcome: TrackOutcome) {}
    fn check_access(&self, _category: SpecificTaskDataCategory) {}
}

fn agg_base(storage: TaskStorage) -> u32 {
    Untracked(storage)
        .get_aggregation_number()
        .map_or(0, |a| a.base)
}

fn has_out_dep(storage: TaskStorage, dep: TaskId) -> bool {
    Untracked(storage).iter_output_dependent().any(|t| t == dep)
}

fn encoded_storage(seed: u32, category: SpecificTaskDataCategory) -> Box<[u8]> {
    let mut task = Untracked(TaskStorage::new());
    task.set_aggregation_number(AggregationNumber {
        base: seed,
        distance: 0,
        effective: seed,
    });
    task.set_output(OutputValue::Output(tid(seed + 1)));
    assert!(task.add_children(tid(seed + 100)));
    task.push_output_dependent(tid(seed + 200));

    let mut buf = turbo_bincode::TurboBincodeBuffer::new();
    task.0
        .encode(
            category,
            &mut turbo_bincode::new_turbo_bincode_encoder(&mut buf),
        )
        .unwrap();
    buf.to_vec().into_boxed_slice()
}

/// Produces a >8 KiB encoded `TaskData` storage to exercise standalone large-value spill.
fn encoded_large_data_storage(seed: u32) -> Box<[u8]> {
    let mut task = Untracked(TaskStorage::new());
    for k in 0u32..5000 {
        task.push_output_dependent(tid(seed + 10_000 + k * 200));
    }
    let mut buf = turbo_bincode::TurboBincodeBuffer::new();
    task.0
        .encode(
            SpecificTaskDataCategory::Data,
            &mut turbo_bincode::new_turbo_bincode_encoder(&mut buf),
        )
        .unwrap();
    assert!(
        buf.len() > segment::MAX_INLINE_VALUE_SIZE,
        "expected >4 KiB payload, got {} B",
        buf.len()
    );
    buf.to_vec().into_boxed_slice()
}

fn encoded_empty_storage(category: SpecificTaskDataCategory) -> Box<[u8]> {
    let storage = TaskStorage::new();
    let mut buf = turbo_bincode::TurboBincodeBuffer::new();
    storage
        .encode(
            category,
            &mut turbo_bincode::new_turbo_bincode_encoder(&mut buf),
        )
        .unwrap();
    buf.to_vec().into_boxed_slice()
}

fn tid(n: u32) -> TaskId {
    TaskId::try_from(n).unwrap()
}

fn ttl(n: u64) -> TtlCounter {
    TtlCounter::FirstStale(n)
}

fn put_item(
    task_id: TaskId,
    meta: Option<Box<[u8]>>,
    data: Option<Box<[u8]>>,
    task_type_hash: Option<[u8; 8]>,
) -> SnapshotItem {
    SnapshotItem::Put {
        task_id,
        meta,
        data,
        task_type_hash,
        #[cfg(feature = "print_cache_item_size")]
        stats: Default::default(),
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn full_lifecycle() -> Result<()> {
    let dir = test_temp_dir()?;
    let path = dir.path().to_path_buf();

    // 1. Cold write across 2 segments (including >4 KiB spilled large value at tid(10) and
    //    tid(SEGMENT_TASKS + 5))
    let seg1_tid = tid(SEGMENT_TASKS as u32 + 5);
    {
        let db = SegmentedDatabase::new(path.clone(), TEST_OPTS)?;
        assert!(db.is_empty());
        assert_eq!(db.next_free_task_id()?, tid(1));
        assert!(db.roots()?.is_empty());

        let mut items: Vec<SnapshotItem> = (1u32..=100)
            .map(|i| {
                let data = if i == 10 {
                    encoded_large_data_storage(10)
                } else {
                    encoded_storage(i, SpecificTaskDataCategory::Data)
                };
                put_item(
                    tid(i),
                    Some(encoded_storage(i, SpecificTaskDataCategory::Meta)),
                    Some(data),
                    Some((i as u64 * 0x1000_0001).to_le_bytes()),
                )
            })
            .collect();
        items.push(put_item(
            seg1_tid,
            Some(encoded_storage(9001, SpecificTaskDataCategory::Meta)),
            Some(encoded_large_data_storage(9001)),
            Some(0xF123_4567_89AB_CDEFu64.to_le_bytes()),
        ));
        let meta =
            db.save_snapshot(Some(vec![(tid(1), ttl(5)), (tid(2), ttl(10))]), vec![items])?;
        assert_eq!(meta.meta_items, 101);
        assert_eq!(meta.data_items, 101);
        assert!(path.join(MANIFEST_FILE).exists());
        assert!(
            path.join(segment_file_name(0, 1, SegmentKind::Data))
                .exists()
        );
        assert!(
            path.join(segment_file_name(1, 1, SegmentKind::Data))
                .exists()
        );
    }

    // 2. Reopen, verify small & large values across both segments, then apply delta updates ONLY in
    //    segment 0.
    {
        let db = SegmentedDatabase::new(path.clone(), TEST_OPTS)?;
        assert!(!db.is_empty());
        assert_eq!(db.next_free_task_id()?, tid(*seg1_tid + 1));
        assert_eq!(db.roots()?, vec![(tid(1), ttl(5)), (tid(2), ttl(10))]);
        assert_eq!(
            db.lookup_hash_candidates(42u64 * 0x1000_0001)?.as_slice(),
            &[tid(42)]
        );
        assert_eq!(
            db.lookup_hash_candidates(0xF123_4567_89AB_CDEFu64)?
                .as_slice(),
            &[seg1_tid]
        );
        assert!(has_out_dep(
            db.lookup_data(tid(10), SpecificTaskDataCategory::Data)?
                .unwrap(),
            tid(10 + 10_000 + 4999 * 200)
        ));
        assert!(has_out_dep(
            db.lookup_data(seg1_tid, SpecificTaskDataCategory::Data)?
                .unwrap(),
            tid(9001 + 10_000 + 4999 * 200)
        ));

        let items = vec![
            put_item(
                tid(5),
                Some(encoded_storage(500, SpecificTaskDataCategory::Meta)),
                None,
                None,
            ),
            put_item(
                tid(6),
                None,
                Some(encoded_storage(600, SpecificTaskDataCategory::Data)),
                None,
            ),
            SnapshotItem::Delete {
                task_id: tid(7),
                task_type_hash: (7u64 * 0x1000_0001).to_le_bytes(),
            },
            put_item(
                tid(8),
                Some(encoded_empty_storage(SpecificTaskDataCategory::Meta)),
                None,
                None,
            ),
            put_item(
                tid(101),
                Some(encoded_storage(101, SpecificTaskDataCategory::Meta)),
                Some(encoded_large_data_storage(101)),
                Some((101u64 * 0x1000_0001).to_le_bytes()),
            ),
        ];
        db.save_snapshot(None, vec![items])?;

        assert_eq!(
            agg_base(
                db.lookup_data(tid(5), SpecificTaskDataCategory::Meta)?
                    .unwrap()
            ),
            500
        );
        assert!(has_out_dep(
            db.lookup_data(tid(5), SpecificTaskDataCategory::Data)?
                .unwrap(),
            tid(205)
        ));
        assert!(
            db.lookup_data(tid(7), SpecificTaskDataCategory::Meta)?
                .is_none()
        );
        assert!(db.lookup_hash_candidates(7u64 * 0x1000_0001)?.is_empty());
        assert!(
            db.lookup_data(tid(8), SpecificTaskDataCategory::Meta)?
                .is_some()
        );
    }

    // 3. Reopen, reuse deleted TaskId 7 with meta-only, batch lookup, and selective compact!
    {
        let db = SegmentedDatabase::new(path.clone(), TEST_OPTS)?;
        let items = vec![put_item(
            tid(7),
            Some(encoded_storage(777, SpecificTaskDataCategory::Meta)),
            None,
            Some(0xDEAD_BEEF_CAFE_BABEu64.to_le_bytes()),
        )];
        db.save_snapshot(Some(vec![(tid(101), ttl(1))]), vec![items])?;

        assert_eq!(
            agg_base(
                db.lookup_data(tid(7), SpecificTaskDataCategory::Meta)?
                    .unwrap()
            ),
            777
        );
        assert!(
            db.lookup_data(tid(7), SpecificTaskDataCategory::Data)?
                .is_none()
        );
        assert!(db.lookup_hash_candidates(7u64 * 0x1000_0001)?.is_empty());
        assert_eq!(
            db.lookup_hash_candidates(0xDEAD_BEEF_CAFE_BABEu64)?
                .as_slice(),
            &[tid(7)]
        );

        // Batch lookup across delta + base seg 0 + base seg 1 + large + missing
        let query_ids = [
            tid(5),
            tid(6),
            tid(7),
            tid(8),
            tid(10),
            tid(42),
            tid(101),
            seg1_tid,
            tid(999),
        ];
        let results: Vec<Mutex<Option<Option<u32>>>> =
            (0..query_ids.len()).map(|_| Mutex::new(None)).collect();
        db.batch_lookup_data(&query_ids, SpecificTaskDataCategory::Meta, |idx, st| {
            *results[idx].lock() = Some(st.map(agg_base));
            Ok(())
        })?;
        let got: Vec<Option<u32>> = results.iter().map(|m| m.lock().unwrap()).collect();
        assert_eq!(
            got,
            vec![
                Some(500),
                Some(6),
                Some(777),
                Some(0),
                Some(10),
                Some(42),
                Some(101),
                Some(9001),
                None,
            ]
        );

        // Selective compaction: ONLY segment 0 should advance to gen 2; segment 1 stays gen 1!
        let stats = db.force_compact()?.expect("should compact pending deltas");
        assert!(stats.bytes_written > 0);
        let m = db.manifest.lock().clone();
        assert_eq!(m.meta_seg_gens[0], 2);
        assert_eq!(m.data_seg_gens[0], 2);
        assert_eq!(
            m.meta_seg_gens[1], 1,
            "untouched segment 1 meta must not be rewritten"
        );
        assert_eq!(
            m.data_seg_gens[1], 1,
            "untouched segment 1 data must not be rewritten"
        );
    }

    // 4. Reopen after selective compaction and verify every invariant (including raw-copied large
    //    value at tid(10) and newly-spilled large value at tid(101)!)
    {
        let db = SegmentedDatabase::new(path.clone(), TEST_OPTS)?;
        assert_eq!(db.roots()?, vec![(tid(101), ttl(1))]);
        assert_eq!(
            agg_base(
                db.lookup_data(tid(5), SpecificTaskDataCategory::Meta)?
                    .unwrap()
            ),
            500
        );
        assert!(has_out_dep(
            db.lookup_data(tid(5), SpecificTaskDataCategory::Data)?
                .unwrap(),
            tid(205)
        ));
        assert_eq!(
            agg_base(
                db.lookup_data(tid(7), SpecificTaskDataCategory::Meta)?
                    .unwrap()
            ),
            777
        );
        assert!(
            db.lookup_data(tid(7), SpecificTaskDataCategory::Data)?
                .is_none()
        );
        assert!(db.lookup_hash_candidates(7u64 * 0x1000_0001)?.is_empty());
        assert_eq!(
            db.lookup_hash_candidates(0xDEAD_BEEF_CAFE_BABEu64)?
                .as_slice(),
            &[tid(7)]
        );
        assert!(
            db.lookup_data(tid(8), SpecificTaskDataCategory::Meta)?
                .is_some()
        );
        assert!(has_out_dep(
            db.lookup_data(tid(10), SpecificTaskDataCategory::Data)?
                .unwrap(),
            tid(10 + 10_000 + 4999 * 200)
        ));
        assert!(has_out_dep(
            db.lookup_data(tid(101), SpecificTaskDataCategory::Data)?
                .unwrap(),
            tid(101 + 10_000 + 4999 * 200)
        ));
        assert!(has_out_dep(
            db.lookup_data(seg1_tid, SpecificTaskDataCategory::Data)?
                .unwrap(),
            tid(9001 + 10_000 + 4999 * 200)
        ));
    }

    Ok(())
}

#[tokio::test(flavor = "multi_thread")]
async fn auto_compaction_and_torn_delta_tail_recovery() -> Result<()> {
    let dir = test_temp_dir()?;
    let path = dir.path().to_path_buf();

    // Cold base with 200 tasks
    {
        let db = SegmentedDatabase::new(path.clone(), TEST_OPTS)?;
        let items: Vec<SnapshotItem> = (1u32..=200)
            .map(|i| {
                put_item(
                    tid(i),
                    Some(encoded_storage(i, SpecificTaskDataCategory::Meta)),
                    Some(encoded_storage(i, SpecificTaskDataCategory::Data)),
                    Some((i as u64 * 0x9E37_79B9).to_le_bytes()),
                )
            })
            .collect();
        db.save_snapshot(None, vec![items])?;
    }

    // Append > DELTA_COMPACT_MAX_RECORDS to trigger automatic selective compaction, then do 2
    // more delta appends and corrupt the delta tail.
    let active_delta_gen: u32;
    {
        let db = SegmentedDatabase::new(path.clone(), TEST_OPTS)?;
        db.save_snapshot(
            None,
            vec![vec![SnapshotItem::Delete {
                task_id: tid(2),
                task_type_hash: (2u64 * 0x9E37_79B9).to_le_bytes(),
            }]],
        )?;
        for step in 1u32..=20 {
            db.save_snapshot(
                None,
                vec![vec![put_item(
                    tid(1),
                    Some(encoded_storage(1000 + step, SpecificTaskDataCategory::Meta)),
                    None,
                    None,
                )]],
            )?;
        }
        active_delta_gen = db.manifest.lock().delta_gen;
        // Automatic compaction should have rotated delta_gen past 1
        assert!(active_delta_gen > 1);
        // Write one more valid delta record on the new delta generation
        db.save_snapshot(
            None,
            vec![vec![put_item(
                tid(3),
                Some(encoded_storage(333, SpecificTaskDataCategory::Meta)),
                None,
                None,
            )]],
        )?;
    }

    // Append garbage bytes simulating a torn crash
    {
        let delta_path = path.join(delta_file_name(active_delta_gen));
        let mut f = OpenOptions::new().append(true).open(&delta_path)?;
        f.write_all(&[0xDE, 0xAD, 0xBE, 0xEF, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06])?;
    }

    // Reopen in File (pread) mode: torn tail truncated, all live state preserved
    {
        let db = SegmentedDatabase::new(path.clone(), TEST_OPTS)?;
        assert_eq!(
            agg_base(
                db.lookup_data(tid(1), SpecificTaskDataCategory::Meta)?
                    .unwrap()
            ),
            1020
        );
        assert!(has_out_dep(
            db.lookup_data(tid(1), SpecificTaskDataCategory::Data)?
                .unwrap(),
            tid(201)
        ));
        assert!(
            db.lookup_data(tid(2), SpecificTaskDataCategory::Meta)?
                .is_none()
        );
        assert!(db.lookup_hash_candidates(2u64 * 0x9E37_79B9)?.is_empty());
        assert_eq!(
            agg_base(
                db.lookup_data(tid(3), SpecificTaskDataCategory::Meta)?
                    .unwrap()
            ),
            333
        );
        assert_eq!(
            agg_base(
                db.lookup_data(tid(150), SpecificTaskDataCategory::Meta)?
                    .unwrap()
            ),
            150
        );
    }

    Ok(())
}

#[tokio::test(flavor = "multi_thread")]
async fn corrupt_segment_surfaces_cache_file_unreadable() -> Result<()> {
    let dir = test_temp_dir()?;
    let path = dir.path().to_path_buf();

    {
        let db = SegmentedDatabase::new(path.clone(), TEST_OPTS)?;
        let items = vec![put_item(
            tid(1),
            Some(encoded_storage(1, SpecificTaskDataCategory::Meta)),
            Some(encoded_storage(1, SpecificTaskDataCategory::Data)),
            Some(0x1234_5678u64.to_le_bytes()),
        )];
        db.save_snapshot(None, vec![items])?;
    }

    // Flip a byte inside the compressed block payload of seg-0000-00000001.meta
    {
        let seg_path = path.join(segment_file_name(0, 1, SegmentKind::Meta));
        let mut bytes = fs::read(&seg_path)?;
        bytes[64] ^= 0xFF;
        fs::write(&seg_path, bytes)?;
    }

    let db = SegmentedDatabase::new(path, TEST_OPTS)?;
    let err = db
        .lookup_data(tid(1), SpecificTaskDataCategory::Meta)
        .expect_err("corrupt block CRC must fail");
    assert!(
        CacheFileUnreadable::find(&err).is_some(),
        "expected CacheFileUnreadable error, got: {err:?}"
    );
    Ok(())
}

#[tokio::test(flavor = "multi_thread")]
async fn concurrent_reads_during_delta_and_compaction_stress() -> Result<()> {
    let dir = test_temp_dir()?;
    let path = dir.path().to_path_buf();
    let db = Arc::new(SegmentedDatabase::new(path, TEST_OPTS)?);

    // Seed 256 tasks (including >4 KiB large values)
    let init: Vec<SnapshotItem> = (1u32..=256)
        .map(|i| {
            let data = if i % 32 == 0 {
                encoded_large_data_storage(i)
            } else {
                encoded_storage(i, SpecificTaskDataCategory::Data)
            };
            put_item(
                tid(i),
                Some(encoded_storage(i, SpecificTaskDataCategory::Meta)),
                Some(data),
                Some((i as u64 * 0x517C_C1B7).to_le_bytes()),
            )
        })
        .collect();
    db.save_snapshot(None, vec![init])?;

    let done = Arc::new(AtomicBool::new(false));
    let mut readers = Vec::new();
    for t in 0..4u32 {
        let db = db.clone();
        let done = done.clone();
        readers.push(std::thread::spawn(move || -> Result<()> {
            let mut iter = 0u32;
            while !done.load(Ordering::Acquire) {
                let id_num = ((iter.wrapping_mul(37) + t * 13) % 256) + 1;
                let m = db
                    .lookup_data(tid(id_num), SpecificTaskDataCategory::Meta)?
                    .expect("task meta must remain readable");
                assert!(agg_base(m) >= id_num);
                let d = db
                    .lookup_data(tid(id_num), SpecificTaskDataCategory::Data)?
                    .expect("task data must remain readable");
                if id_num % 32 == 0 {
                    assert!(has_out_dep(d, tid(id_num + 10_000 + 4999 * 200)));
                } else {
                    assert!(has_out_dep(d, tid(id_num + 200)));
                }
                let cands = db.lookup_hash_candidates(id_num as u64 * 0x517C_C1B7)?;
                assert_eq!(cands.as_slice(), &[tid(id_num)]);
                iter = iter.wrapping_add(1);
            }
            Ok(())
        }));
    }

    // Hammer concurrent delta appends and forced compactions while 4 threads read continuously.
    for round in 1u32..=24 {
        let updates: Vec<SnapshotItem> = (1u32..=16)
            .map(|k| {
                let id_num = ((round * 7 + k) % 256) + 1;
                put_item(
                    tid(id_num),
                    Some(encoded_storage(
                        id_num + round * 1000,
                        SpecificTaskDataCategory::Meta,
                    )),
                    None,
                    None,
                )
            })
            .collect();
        db.save_snapshot(None, vec![updates])?;
        if round % 4 == 0 {
            db.force_compact()?;
        }
    }

    done.store(true, Ordering::Release);
    for handle in readers {
        handle.join().expect("reader thread panicked")?;
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread")]
async fn gc_emptying_segment_deletes_segment_file() -> Result<()> {
    let dir = test_temp_dir()?;
    let path = dir.path().to_path_buf();
    let seg1_tid = tid(SEGMENT_TASKS as u32 + 10);

    // Seed tasks in segment 0 (ids 1..=64) and segment 1 (seg1_tid).
    {
        let db = SegmentedDatabase::new(path.clone(), TEST_OPTS)?;
        let mut items: Vec<SnapshotItem> = (1u32..=64)
            .map(|i| {
                put_item(
                    tid(i),
                    Some(encoded_storage(i, SpecificTaskDataCategory::Meta)),
                    Some(encoded_storage(i, SpecificTaskDataCategory::Data)),
                    Some((i as u64 * 0x1111_2222).to_le_bytes()),
                )
            })
            .collect();
        items.push(put_item(
            seg1_tid,
            Some(encoded_storage(7777, SpecificTaskDataCategory::Meta)),
            Some(encoded_storage(7777, SpecificTaskDataCategory::Data)),
            Some(0xCAFE_BABE_1234_5678u64.to_le_bytes()),
        ));
        db.save_snapshot(None, vec![items])?;
        assert!(
            path.join(segment_file_name(0, 1, SegmentKind::Meta))
                .exists()
        );
        assert!(
            path.join(segment_file_name(0, 1, SegmentKind::Data))
                .exists()
        );
        assert!(
            path.join(segment_file_name(1, 1, SegmentKind::Meta))
                .exists()
        );
        assert!(
            path.join(segment_file_name(1, 1, SegmentKind::Data))
                .exists()
        );
    }

    // Delete EVERY task in segment 0 and force compact.
    {
        let db = SegmentedDatabase::new(path.clone(), TEST_OPTS)?;
        let deletes: Vec<SnapshotItem> = (1u32..=64)
            .map(|i| SnapshotItem::Delete {
                task_id: tid(i),
                task_type_hash: (i as u64 * 0x1111_2222).to_le_bytes(),
            })
            .collect();
        db.save_snapshot(None, vec![deletes])?;
        db.force_compact()?;
        let m = db.manifest.lock().clone();
        assert_eq!(
            m.meta_seg_gens[0], 0,
            "empty segment 0 meta must be dropped"
        );
        assert_eq!(
            m.data_seg_gens[0], 0,
            "empty segment 0 data must be dropped"
        );
        assert_eq!(
            m.meta_seg_gens[1], 1,
            "segment 1 meta must remain untouched"
        );
        assert_eq!(
            m.data_seg_gens[1], 1,
            "segment 1 data must remain untouched"
        );
    }

    // Segment 0 files should be unlinked; segment 1 remains intact on reopen.
    assert!(
        !path
            .join(segment_file_name(0, 1, SegmentKind::Meta))
            .exists()
    );
    assert!(
        !path
            .join(segment_file_name(0, 1, SegmentKind::Data))
            .exists()
    );
    let db = SegmentedDatabase::new(path, TEST_OPTS)?;
    assert!(
        db.lookup_data(tid(1), SpecificTaskDataCategory::Meta)?
            .is_none()
    );
    assert!(db.lookup_hash_candidates(0x1111_2222)?.is_empty());
    assert_eq!(
        agg_base(
            db.lookup_data(seg1_tid, SpecificTaskDataCategory::Meta)?
                .unwrap()
        ),
        7777
    );
    assert_eq!(
        db.lookup_hash_candidates(0xCAFE_BABE_1234_5678u64)?
            .as_slice(),
        &[seg1_tid]
    );
    Ok(())
}

#[tokio::test(flavor = "multi_thread")]
async fn per_segment_threshold_carries_cold_segment_forward() -> Result<()> {
    let dir = test_temp_dir()?;
    let path = dir.path().to_path_buf();
    let seg1_base = SEGMENT_TASKS as u32;

    // Seed segment 0 (5000 tasks) and segment 1 (5000 tasks, so seg 1 is >100 KiB and a 1-task
    // update stays well below the 12.5% / 4096-task / 4 MiB compaction thresholds).
    {
        let db = SegmentedDatabase::new(path.clone(), TEST_OPTS)?;
        let mut items = Vec::with_capacity(10_000);
        for i in 1u32..=5_000 {
            items.push(put_item(
                tid(i),
                Some(encoded_storage(i, SpecificTaskDataCategory::Meta)),
                Some(encoded_storage(i, SpecificTaskDataCategory::Data)),
                Some((i as u64 * 0x2222_3333).to_le_bytes()),
            ));
        }
        for i in 1u32..=5_000 {
            let id = tid(seg1_base + i);
            items.push(put_item(
                id,
                Some(encoded_storage(100_000 + i, SpecificTaskDataCategory::Meta)),
                Some(encoded_storage(100_000 + i, SpecificTaskDataCategory::Data)),
                Some(((seg1_base + i) as u64 * 0x2222_3333).to_le_bytes()),
            ));
        }
        db.save_snapshot(None, vec![items])?;
    }

    // Touch 1 tiny task in segment 1, then trigger non-forced compaction via >16 delta records
    // touching 4500 tasks in segment 0.
    {
        let db = SegmentedDatabase::new(path.clone(), TEST_OPTS)?;
        db.save_snapshot(
            None,
            vec![vec![put_item(
                tid(seg1_base + 1),
                Some(encoded_storage(999_999, SpecificTaskDataCategory::Meta)),
                None,
                None,
            )]],
        )?;
        // 16 small appends in segment 0, then one batch of 4200 updates in segment 0 to fire
        // auto-compaction with segment 0 above SEG_COMPACT_MIN_DIRTY_TASKS and segment 1 far
        // below all thresholds.
        for step in 1u32..=15 {
            db.save_snapshot(
                None,
                vec![vec![put_item(
                    tid(step),
                    Some(encoded_storage(
                        50_000 + step,
                        SpecificTaskDataCategory::Meta,
                    )),
                    None,
                    None,
                )]],
            )?;
        }
        let big_seg0: Vec<SnapshotItem> = (1u32..=4_200)
            .map(|i| {
                put_item(
                    tid(i),
                    Some(encoded_storage(60_000 + i, SpecificTaskDataCategory::Meta)),
                    None,
                    None,
                )
            })
            .collect();
        db.save_snapshot(None, vec![big_seg0])?;

        let m = db.manifest.lock().clone();
        assert_eq!(m.meta_seg_gens[0], 2, "hot segment 0 must be compacted");
        assert_eq!(
            m.meta_seg_gens[1], 1,
            "cold segment 1 with 1 tiny update must NOT be rewritten"
        );
        assert_eq!(
            m.data_seg_gens[1], 1,
            "cold segment 1 data must NOT be rewritten"
        );
        assert!(
            !db.snapshot.load().delta.is_empty(),
            "cold segment 1 update must be carried forward in rotated delta"
        );
    }

    // Reopen and verify BOTH compacted segment 0 and carried-forward segment 1 survive!
    {
        let db = SegmentedDatabase::new(path, TEST_OPTS)?;
        assert_eq!(
            agg_base(
                db.lookup_data(tid(100), SpecificTaskDataCategory::Meta)?
                    .unwrap()
            ),
            60_100
        );
        assert_eq!(
            agg_base(
                db.lookup_data(tid(seg1_base + 1), SpecificTaskDataCategory::Meta)?
                    .unwrap()
            ),
            999_999
        );
        assert!(has_out_dep(
            db.lookup_data(tid(seg1_base + 1), SpecificTaskDataCategory::Data)?
                .unwrap(),
            tid(100_001 + 200)
        ));
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread")]
async fn write_error_sets_unrecoverable_and_blocks_future_writes() -> Result<()> {
    let dir = test_temp_dir()?;
    let path = dir.path().to_path_buf();
    let db = SegmentedDatabase::new(path.clone(), TEST_OPTS)?;
    assert!(!db.has_unrecoverable_write_error());

    // Seed a base segment so the next snapshot goes through the delta-append path.
    let items: Vec<SnapshotItem> = (1u32..=32)
        .map(|i| {
            put_item(
                tid(i),
                Some(encoded_storage(i, SpecificTaskDataCategory::Meta)),
                Some(encoded_storage(i, SpecificTaskDataCategory::Data)),
                Some((i as u64 * 17).to_le_bytes()),
            )
        })
        .collect();
    db.save_snapshot(None, vec![items])?;

    // Replace the next delta log path with a directory so opening it for append fails.
    let delta_gen = db.manifest.lock().delta_gen;
    fs::create_dir(path.join(delta_file_name(delta_gen)))?;

    let err = db.save_snapshot(
        None,
        vec![vec![put_item(
            tid(1),
            Some(encoded_storage(999, SpecificTaskDataCategory::Meta)),
            None,
            None,
        )]],
    );
    assert!(err.is_err());
    assert!(db.has_unrecoverable_write_error());

    // Even after restoring the directory, subsequent writes must remain disabled.
    fs::remove_dir(path.join(delta_file_name(delta_gen)))?;
    let second = db.save_snapshot(
        None,
        vec![vec![put_item(
            tid(2),
            Some(encoded_storage(1000, SpecificTaskDataCategory::Meta)),
            None,
            None,
        )]],
    );
    assert!(second.is_err());
    assert!(db.force_compact().is_err());
    Ok(())
}

#[tokio::test(flavor = "multi_thread")]
async fn hash_tag_collision_and_partial_delete() -> Result<()> {
    let dir = test_temp_dir()?;
    let path = dir.path().to_path_buf();

    // Two distinct hashes that share the exact same top 4 shard bits AND 33-bit HT tag
    // (differing only in the low 27 bits), plus a third task with the identical 64-bit hash.
    let h_a: u64 = 0x5A12_3456_7800_0001;
    let h_b: u64 = 0x5A12_3456_7800_0002; // same shard (0x5) & same 33-bit tag!
    assert_eq!(ht_shard_index(h_a), ht_shard_index(h_b));
    assert_eq!(h_a >> 27, h_b >> 27);

    {
        let db = SegmentedDatabase::new(path.clone(), TEST_OPTS)?;
        db.save_snapshot(
            None,
            vec![vec![
                put_item(
                    tid(1),
                    Some(encoded_storage(1, SpecificTaskDataCategory::Meta)),
                    None,
                    Some(h_a.to_le_bytes()),
                ),
                put_item(
                    tid(2),
                    Some(encoded_storage(2, SpecificTaskDataCategory::Meta)),
                    None,
                    Some(h_b.to_le_bytes()),
                ),
                put_item(
                    tid(3),
                    Some(encoded_storage(3, SpecificTaskDataCategory::Meta)),
                    None,
                    Some(h_a.to_le_bytes()),
                ),
            ]],
        )?;

        // All 3 share the same 37-bit (shard, tag), so both hashes return all 3 candidates
        // (callers verify full task identity against TaskMeta).
        let mut cands: Vec<u32> = db
            .lookup_hash_candidates(h_a)?
            .into_iter()
            .map(|t| *t)
            .collect();
        cands.sort_unstable();
        assert_eq!(cands, vec![1, 2, 3]);

        // Delete tid(1) in delta, verify tid(2) and tid(3) survive both in delta and after
        // compaction + reopen.
        db.save_snapshot(
            None,
            vec![vec![SnapshotItem::Delete {
                task_id: tid(1),
                task_type_hash: h_a.to_le_bytes(),
            }]],
        )?;
        let mut after_del: Vec<u32> = db
            .lookup_hash_candidates(h_a)?
            .into_iter()
            .map(|t| *t)
            .collect();
        after_del.sort_unstable();
        assert_eq!(after_del, vec![2, 3]);

        db.force_compact()?;
    }

    let db = SegmentedDatabase::new(path, TEST_OPTS)?;
    let mut reopened: Vec<u32> = db
        .lookup_hash_candidates(h_b)?
        .into_iter()
        .map(|t| *t)
        .collect();
    reopened.sort_unstable();
    assert_eq!(reopened, vec![2, 3]);
    Ok(())
}

#[tokio::test(flavor = "multi_thread")]
async fn orphan_sweep_and_corrupt_ht_or_delta_surface_unreadable() -> Result<()> {
    let dir = test_temp_dir()?;
    let path = dir.path().to_path_buf();
    let h1: u64 = 0x3000_1234_5678_9ABC;

    {
        let db = SegmentedDatabase::new(path.clone(), TEST_OPTS)?;
        // Seed enough tasks so a subsequent update lands in delta-00000001.log.
        let cold: Vec<SnapshotItem> = (1u32..=32)
            .map(|i| {
                put_item(
                    tid(i),
                    Some(encoded_storage(i, SpecificTaskDataCategory::Meta)),
                    Some(encoded_storage(i, SpecificTaskDataCategory::Data)),
                    Some((if i == 1 { h1 } else { i as u64 * 0x9E37_79B9 }).to_le_bytes()),
                )
            })
            .collect();
        db.save_snapshot(None, vec![cold])?;

        // Append a large compressed delta payload for tid(1) so corrupting it fails
        // decompression/decode cleanly.
        db.save_snapshot(
            None,
            vec![vec![put_item(
                tid(1),
                None,
                Some(encoded_large_data_storage(42)),
                None,
            )]],
        )?;
    }

    // 1. Simulate a crash right before manifest rename: plant orphaned files.
    let orphans = [
        path.join("seg-0000-00000099.meta"),
        path.join("ht-03-00000099.bin"),
        path.join("delta-00000099.log"),
        path.join("manifest.tmp"),
    ];
    for orphan in &orphans {
        fs::write(orphan, b"orphan bytes from interrupted compaction")?;
    }

    {
        let db = SegmentedDatabase::new(path.clone(), TEST_OPTS)?;
        for orphan in &orphans {
            assert!(
                !orphan.exists(),
                "orphan file {} must be swept on reopen",
                orphan.display()
            );
        }
        assert_eq!(db.lookup_hash_candidates(h1)?.as_slice(), &[tid(1)]);
        assert!(
            db.lookup_data(tid(1), SpecificTaskDataCategory::Data)?
                .is_some()
        );
    }

    // 2. Corrupt the delta blob payload in place and verify CacheFileUnreadable.
    let (delta_blob_off, delta_blob_len) = {
        let db = SegmentedDatabase::new(path.clone(), TEST_OPTS)?;
        let loc = *db.snapshot.load().delta.locs.get(&tid(1)).unwrap();
        (
            loc.data_abs_off as usize,
            (loc.data_len_raw & compression::BLOCK_LEN_MASK) as usize,
        )
    };
    let delta_path = path.join(delta_file_name(1));
    let mut delta_bytes = fs::read(&delta_path)?;
    assert!(delta_blob_len >= 8);
    for b in &mut delta_bytes[delta_blob_off..delta_blob_off + 8] {
        *b ^= 0xFF;
    }
    fs::write(&delta_path, &delta_bytes)?;

    {
        let db = SegmentedDatabase::new(path.clone(), TEST_OPTS)?;
        let err = db
            .lookup_data(tid(1), SpecificTaskDataCategory::Data)
            .expect_err("corrupt delta blob must fail");
        assert!(
            CacheFileUnreadable::find(&err).is_some(),
            "expected CacheFileUnreadable for corrupt delta blob, got: {err:?}"
        );
    }

    // 3. Corrupt the active HT shard (shard 0x3) and verify CacheFileUnreadable on lookup.
    let ht_path = path.join(ht_file_name(ht_shard_index(h1), 1));
    let mut ht_bytes = fs::read(&ht_path)?;
    ht_bytes[32] ^= 0xFF; // inside packed slot table, covered by table_crc32
    fs::write(&ht_path, &ht_bytes)?;

    {
        let db = SegmentedDatabase::new(path, TEST_OPTS)?;
        let err = db
            .lookup_hash_candidates(h1)
            .expect_err("corrupt HT shard must fail CRC check");
        assert!(
            CacheFileUnreadable::find(&err).is_some(),
            "expected CacheFileUnreadable for corrupt HT shard, got: {err:?}"
        );
    }
    Ok(())
}
