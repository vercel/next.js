export const TEXT_ENCODER = new TextEncoder()
export const TEXT_DECODER = new TextDecoder()

export interface TaskMessage {
  taskId: number
  data: Uint8Array
}

export interface Binding {
  /** Resolves to `null` once this worker was terminated. */
  recvTaskMessageInWorker(workerId: number): Promise<TaskMessage | null>
  /**
   * Sends a message of a task to Rust. This is synchronous: it used to be
   * async, but ran into napi-rs#3357.
   */
  sendTaskMessage(msg: TaskMessage): void
  workerCreated(workerId: number): void
}
