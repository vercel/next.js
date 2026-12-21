// A broken worker that exits immediately without sending the ready signal.
// Used to test the pre_warm error path.
process.exit(1)
