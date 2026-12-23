import { loadDistDirForDevServer } from '../server/config'

async function main() {
  const { distDir } = await loadDistDirForDevServer(process.argv[2])
  const send = process.send
  if (!send) throw new Error('Expected a request-insights config subprocess')
  await new Promise<void>((resolve, reject) => {
    send.call(process, distDir, undefined, undefined, (error) => {
      if (error) reject(error)
      else resolve()
    })
  })
}

// Do not leave config handles running if the CLI is interrupted.
process.once('disconnect', () => process.exit(1))

main()
  .catch((error: unknown) => {
    console.error(error)
    process.exitCode = 1
  })
  .finally(async () => {
    // User config may hold the event loop open. Wait for queued diagnostics,
    // but let the parent bound this process if the output cannot be drained.
    await Promise.all([
      new Promise<void>((resolve) => process.stdout.write('', () => resolve())),
      new Promise<void>((resolve) => process.stderr.write('', () => resolve())),
    ])
    process.exit()
  })
