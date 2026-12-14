// Minimal Node.js worker that implements the turbopack-node pool wire protocol.
// Used by pool.rs integration tests.
//
// Wire protocol:
//   - Messages are exchanged over a bidirectional channel, whose file
//     descriptor the parent passes in TURBOPACK_IPC_FD (like
//     js/src/child_process/index.ts)
//   - Messages are framed as [u32 BE length][payload bytes]
//   - The ready signal is a 0-length message
//   - After each send, write "TURBOPACK_OUTPUT_D\n" to both stdout and stderr
//     to signal the Rust side that console output for this operation is done.
//
// Messages with a `type` are evaluated like js/src/child_process/evaluate.ts:
// `{type: 'evaluate', args: [mode, tag]}` starts an evaluation, which sends an
// `info` message first if mode is 'info-then-request', then a request, and ends
// with `{tag, pid}` once the request has a `result`. Further evaluations are
// queued until the running one ends. Other messages are echoed.

const childProcess = require('node:child_process')
const fs = require('node:fs')
const net = require('node:net')
const os = require('node:os')

const fd = Number(process.env.TURBOPACK_IPC_FD)
delete process.env.TURBOPACK_IPC_FD
const socket = new net.Socket({ fd, readable: true, writable: true })
if (fd === 0) {
  // Windows: the channel is stdin, see js/src/child_process/index.ts.
  fs.closeSync(0)
  fs.openSync(os.devNull, 'r')
}

// Send empty ready signal (0-length message).
const readyBuf = Buffer.alloc(4)
readyBuf.writeUInt32BE(0, 0)
socket.write(readyBuf)
signalOutputDone()

// When the socket closes, exit cleanly.
socket.once('close', () => {
  process.exit(0)
})

function signalOutputDone() {
  process.stdout.write('TURBOPACK_OUTPUT_D\n')
  process.stderr.write('TURBOPACK_OUTPUT_D\n')
}

function sendMessage(obj) {
  const json = JSON.stringify(obj)
  const payload = Buffer.from(json, 'utf8')
  const header = Buffer.alloc(4)
  header.writeUInt32BE(payload.length, 0)
  socket.write(Buffer.concat([header, payload]))
  signalOutputDone()
}

// --- Receive loop ---
// Read framed messages: 4-byte BE length prefix, then payload.
let recvBuf = Buffer.alloc(0)

socket.on('data', (chunk) => {
  recvBuf = Buffer.concat([recvBuf, chunk])
  drainMessages()
})

function drainMessages() {
  while (true) {
    if (recvBuf.length < 4) return
    const len = recvBuf.readUInt32BE(0)
    if (recvBuf.length < 4 + len) return
    const payload = recvBuf.subarray(4, 4 + len)
    recvBuf = recvBuf.subarray(4 + len)
    handleMessage(JSON.parse(payload.toString('utf8')))
  }
}

function handleMessage(msg) {
  if (msg && msg.type) {
    handleEvaluationMessage(msg)
    return
  }
  if (msg && msg.readInheritedStdin) {
    // Like a loader running a tool with inherited stdin. Reading to EOF only
    // finishes if that stdin isn't the channel.
    const length = childProcess.execFileSync(
      process.execPath,
      [
        '-e',
        "process.stdout.write(String(require('fs').readFileSync(0).length))",
      ],
      { stdio: ['inherit', 'pipe', 'inherit'] }
    )
    sendMessage({ echo: Number(length), pid: process.pid })
    return
  }
  if (msg && msg.exitKeepingChannelOpen) {
    // Exit without replying, while a process we spawned keeps the channel open.
    childProcess
      .spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], {
        detached: true,
        stdio: ['ignore', 'ignore', 'ignore', fd],
      })
      .unref()
    process.exit(0)
  }
  // Echo the message back along with this worker's PID so tests can verify
  // whether the same process was reused across operations.
  sendMessage({ echo: msg, pid: process.pid })
}

let nextRequestId = 1
const requests = new Map()
let isEvaluating = false
const evaluationQueue = []

async function evaluate([mode, tag]) {
  if (mode === 'info-then-request') {
    sendMessage({ type: 'info', data: { tag } })
  }
  const id = nextRequestId++
  const result = new Promise((resolve) => requests.set(id, resolve))
  sendMessage({ type: 'request', id, data: { tag } })
  await result
  sendMessage({ type: 'end', data: JSON.stringify({ tag, pid: process.pid }) })
  if (evaluationQueue.length > 0) {
    evaluate(evaluationQueue.shift())
  } else {
    isEvaluating = false
  }
}

function handleEvaluationMessage(msg) {
  if (msg.type === 'evaluate') {
    if (isEvaluating) {
      evaluationQueue.push(msg.args)
    } else {
      isEvaluating = true
      evaluate(msg.args)
    }
  } else if (msg.type === 'result') {
    const resolve = requests.get(msg.id)
    requests.delete(msg.id)
    resolve?.()
  }
}
