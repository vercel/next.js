module.exports = function exitLoader(source) {
  const value = source.trim()
  if (value === 'exit') {
    // Ends only this worker thread, in the middle of the task.
    process.exit(0)
  }

  return `export default ${JSON.stringify(value)}`
}
