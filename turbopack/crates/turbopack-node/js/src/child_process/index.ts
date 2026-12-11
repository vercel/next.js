import { closeSync, openSync } from 'node:fs'
import { Socket } from 'node:net'
import { devNull } from 'node:os'
import { Writable } from 'node:stream'
import { structuredError } from '../error'
import { PacketReader } from './packet-reader'

export type Ipc<TIncoming, TOutgoing> = {
  recv(): Promise<TIncoming>
  send(message: TOutgoing): Promise<void>
  sendError(error: Error | string): Promise<never>
  sendReady(): Promise<void>
}

/**
 * Names the file descriptor of the channel to the parent.
 *
 * Keep in sync with `IPC_FD_ENV` in `process_pool/child_channel.rs`.
 */
const IPC_FD_ENV = 'TURBOPACK_IPC_FD'

/**
 * Opens the bidirectional channel that the parent passes us: a socket pair on
 * Unix, and a duplex named pipe on Windows (see `process_pool/child_channel.rs`).
 * Unlike a loopback TCP connection, this works in sandboxes that block local
 * networking, and is private to this process.
 */
function openChannel(): Socket {
  const fd = Number(process.env[IPC_FD_ENV])
  // Processes we spawn don't get the channel, so they shouldn't see this.
  delete process.env[IPC_FD_ENV]
  if (!Number.isInteger(fd) || fd < 0) {
    throw new Error(
      `${IPC_FD_ENV} must be set to the file descriptor of the channel to the parent process`
    )
  }

  const socket = new Socket({ fd, readable: true, writable: true })

  if (fd === 0) {
    // On Windows the channel is our stdin, the only handle we can inherit
    // besides stdout and stderr. libuv now reads from a private, non-inheritable
    // duplicate of it, so replace fd 0 with the null device. Processes that
    // code we run (e.g. a loader) spawns with inherited stdin then get the null
    // device as well, rather than the channel.
    closeSync(0)
    openSync(devNull, 'r')
  }

  return socket
}

function createIpc<TIncoming, TOutgoing>(): Ipc<TIncoming, TOutgoing> {
  const socket = openChannel()

  /**
   * A writable stream that writes to the socket.
   * We don't write directly to the socket because we need to
   * handle backpressure and wait for the socket to be drained
   * before writing more data.
   */
  const socketWritable = new Writable({
    write(chunk, _enc, cb) {
      if (socket.write(chunk)) {
        cb()
      } else {
        socket.once('drain', cb)
      }
    },
    final(cb) {
      socket.end(cb)
    },
  })

  const reader = new PacketReader<TIncoming>()
  socket.on('data', (chunk) => reader.push(chunk))
  // When the socket is closed, this process is no longer needed.
  // This might happen e. g. when parent process is killed or
  // node.js pool is garbage collected.
  socket.once('close', () => {
    process.exit(0)
  })

  // TODO(lukesandberg): some of the messages being sent are very large and contain lots
  //  of redundant information.  Consider adding gzip compression to our stream.
  function doSend(message: string): Promise<void> {
    return new Promise((resolve, reject) => {
      // Reserve 4 bytes for our length prefix, we will over-write after encoding.
      const packet = Buffer.from('0000' + message, 'utf8')
      packet.writeUInt32BE(packet.length - 4, 0)
      socketWritable.write(packet, (err) => {
        process.stderr.write(`TURBOPACK_OUTPUT_D\n`)
        process.stdout.write(`TURBOPACK_OUTPUT_D\n`)
        if (err != null) {
          reject(err)
        } else {
          resolve()
        }
      })
    })
  }

  function send(message: any): Promise<void> {
    return doSend(JSON.stringify(message))
  }
  function sendReady(): Promise<void> {
    return doSend('')
  }

  return {
    recv() {
      return reader.recv()
    },

    send(message: TOutgoing) {
      return send(message)
    },

    sendReady,

    async sendError(error: Error): Promise<never> {
      let failed = false
      try {
        await send({
          type: 'error',
          ...structuredError(error),
        })
      } catch (err) {
        // There's nothing we can do about errors that happen after this point, we can't tell anyone
        // about them.
        console.error('failed to send error back to rust:', err)
        failed = true
      }
      await new Promise<void>((res) => socket.end(() => res()))
      process.exit(failed ? 1 : 0)
    },
  }
}

export const IPC = createIpc<unknown, unknown>()

process.on('uncaughtException', (err) => {
  IPC.sendError(err)
})

process.on('unhandledRejection', (reason) => {
  IPC.sendError(reason instanceof Error ? reason : new Error(String(reason)))
})

const improveConsole = (name: string, stream: string, addStack: boolean) => {
  // @ts-ignore
  const original = console[name]
  // @ts-ignore
  const stdio = process[stream]
  // @ts-ignore
  console[name] = (...args: any[]) => {
    stdio.write(`TURBOPACK_OUTPUT_B\n`)
    original(...args)
    if (addStack) {
      const stack = new Error().stack?.replace(/^.+\n.+\n/, '') + '\n'
      stdio.write('TURBOPACK_OUTPUT_S\n')
      stdio.write(stack)
    }
    stdio.write('TURBOPACK_OUTPUT_E\n')
  }
}

improveConsole('error', 'stderr', true)
improveConsole('warn', 'stderr', true)
improveConsole('count', 'stdout', true)
improveConsole('trace', 'stderr', false)
improveConsole('log', 'stdout', true)
improveConsole('group', 'stdout', true)
improveConsole('groupCollapsed', 'stdout', true)
improveConsole('table', 'stdout', true)
improveConsole('debug', 'stdout', true)
improveConsole('info', 'stdout', true)
improveConsole('dir', 'stdout', true)
improveConsole('dirxml', 'stdout', true)
improveConsole('timeEnd', 'stdout', true)
improveConsole('timeLog', 'stdout', true)
improveConsole('timeStamp', 'stdout', true)
improveConsole('assert', 'stderr', true)
