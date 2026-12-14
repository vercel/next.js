//! The live test: Node's keep-alive `http.Agent`, the real client of a native route worker,
//! drives `examples/hello.rs` through `tests/drive.mjs`. The driver asserts every scenario
//! and exits non-zero if one fails. It also measures the p50 latency of 200 sequential
//! keep-alive GETs, which this test prints (run with `-- --nocapture` to see it).

mod common;

use std::process::Command;

#[test]
fn node_drives_the_worker_through_every_scenario_and_it_exits_on_stdin_eof() {
    let driver = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/drive.mjs");
    let output = Command::new("node")
        .arg(driver)
        .arg(common::example_binary())
        .output()
        .expect("run `node` (Node.js must be on PATH for the live test)");
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        output.status.success(),
        "the Node driver failed\n--- stdout ---\n{stdout}\n--- stderr ---\n{stderr}"
    );
    println!("{stdout}");

    // The driver reports `N scenarios passed`; a driver that quietly ran none must not pass.
    let passed: usize = stdout
        .lines()
        .find_map(|line| line.strip_suffix(" scenarios passed"))
        .and_then(|count| count.parse().ok())
        .expect("the driver reports how many scenarios passed");
    assert!(passed >= 15, "only {passed} scenarios ran");

    let p50: f64 = stdout
        .lines()
        .find_map(|line| line.strip_prefix("P50_MS="))
        .and_then(|value| value.parse().ok())
        .expect("the driver reports the p50 latency");
    assert!(p50.is_finite() && p50 > 0.0, "p50 {p50}");
    eprintln!("p50 of 200 sequential keep-alive GETs through Node: {p50} ms");
}
