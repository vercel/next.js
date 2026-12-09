// Run PostCSS in the Node.js child process so the test exercises worker IPC.
module.exports = { plugins: [require('./ipc-postcss-plugin')] }
