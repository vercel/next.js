// ---------------------------------------------------------------------------
// Message type constants for parent ↔ child IPC communication.
//
// Child messages (parent → child):
//   INITIALIZE  Load the worker module and optionally call its setup() function.
//   CALL        Invoke an exported method in the worker module.
//   END         Gracefully shut down the worker process.
//
// Parent messages (child → parent):
//   OK           A CALL completed successfully — carries the return value.
//   CLIENT_ERROR A CALL threw an error — carries serialized error details.
//   SETUP_ERROR  The setup() function threw during initialization.
//   CUSTOM       An arbitrary message sent by the worker via process.send().
//   READY        The worker has finished loading its module and running setup().
// ---------------------------------------------------------------------------

/** Load the worker module and optionally call its setup() function */
export const CHILD_MESSAGE_INITIALIZE = 0
/** Invoke an exported method in the worker module */
export const CHILD_MESSAGE_CALL = 1
/** Gracefully shut down the worker process */
export const CHILD_MESSAGE_END = 2

/** A CALL completed successfully — carries the return value */
export const PARENT_MESSAGE_OK = 0
/** A CALL threw an error — carries serialized error details */
export const PARENT_MESSAGE_CLIENT_ERROR = 1
/** The setup() function threw (or isn't a function) during initialization; the module is loaded */
export const PARENT_MESSAGE_SETUP_ERROR = 2
/** An arbitrary message sent by the worker via process.send() */
export const PARENT_MESSAGE_CUSTOM = 3
/** The worker has finished loading its module and running setup() */
export const PARENT_MESSAGE_READY = 4
/** Loading (require) the worker module threw; the worker can't handle CALLs */
export const PARENT_MESSAGE_LOAD_ERROR = 5

/**
 * Set by the fork server in the environment of the workers it spawns (and
 * removed by the worker when it starts). See `worker-process-child.ts`.
 */
export const FORK_SERVER_WORKER_ENV = '__NEXT_PRIVATE_FORK_SERVER_WORKER'

// Parent → Child message types
export type ChildMessageInitialize = [
  type: typeof CHILD_MESSAGE_INITIALIZE,
  workerPath: string,
  setupArgs: unknown[],
]

export type ChildMessageCall = [
  type: typeof CHILD_MESSAGE_CALL,
  requestId: number,
  methodName: string,
  args: unknown[],
]

export type ChildMessageEnd = [type: typeof CHILD_MESSAGE_END]

export type ChildMessage =
  | ChildMessageInitialize
  | ChildMessageCall
  | ChildMessageEnd

// Child → Parent message types
export type ParentMessageOk = [
  type: typeof PARENT_MESSAGE_OK,
  requestId: number,
  result: unknown,
]

/**
 * The `cause` of an error thrown in a worker. `{ value }` is a cause that isn't
 * an `Error` (e.g. a string). Causes are nested up to a fixed depth.
 */
export type SerializedErrorCause =
  | {
      name: string
      message: string
      stack: string | undefined
      properties: Record<string, unknown>
      cause?: SerializedErrorCause | null
    }
  | { value: unknown }

export type ParentMessageClientError = [
  type: typeof PARENT_MESSAGE_CLIENT_ERROR,
  requestId: number,
  errorName: string,
  errorMessage: string,
  errorStack: string | undefined,
  errorProperties: Record<string, unknown> | unknown,
  // `null` (child processes, JSON) or `undefined` when there's no cause.
  errorCause?: SerializedErrorCause | null,
  // The error's `name`, which is usually inherited from its prototype, so it
  // isn't among `errorProperties`. `errorName` is the name of its constructor.
  // `null` or `undefined` when it can't be read.
  errorNameProperty?: string | null,
]

export type ParentMessageSetupError = [
  type: typeof PARENT_MESSAGE_SETUP_ERROR,
  errorName: string,
  errorMessage: string,
  errorStack: string | undefined,
]

export type ParentMessageCustom = [
  type: typeof PARENT_MESSAGE_CUSTOM,
  payload: unknown,
]

export type ParentMessageReady = [type: typeof PARENT_MESSAGE_READY]

export type ParentMessageLoadError = [
  type: typeof PARENT_MESSAGE_LOAD_ERROR,
  errorName: string,
  errorMessage: string,
  errorStack: string | undefined,
]

export type ParentMessage =
  | ParentMessageOk
  | ParentMessageClientError
  | ParentMessageSetupError
  | ParentMessageCustom
  | ParentMessageReady
  | ParentMessageLoadError
