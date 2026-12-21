import fs from 'fs'
import path from 'path'

// The first time this runs in a build worker, the worker kills itself with
// SIGKILL, like the kernel's OOM killer would. The marker file makes the retry
// succeed.
function killWorkerOnce() {
  if (process.env.IS_NEXT_WORKER !== 'true') return
  try {
    fs.writeFileSync(path.join(process.cwd(), 'worker-killed.txt'), '', {
      flag: 'wx',
    })
  } catch (err) {
    // Already killed once.
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return
    throw err
  }
  process.kill(process.pid, 'SIGKILL')
}

export function generateStaticParams() {
  killWorkerOnce()
  return [{ slug: 'a' }, { slug: 'b' }]
}

export default async function Page({
  params,
}: {
  params: Promise<{ slug: string }>
}) {
  const { slug } = await params
  return <p>slug: {slug}</p>
}
