// A worker that reports that it could not connect to the parent process, like
// `js/src/child_process/index.ts` does when the connection fails.
// Used to test that connect errors of pre-warmed processes are reported.
process.stderr.write('connect ECONNREFUSED 127.0.0.1\n')
process.exit(69)
