export declare function readCurrentTime(): string
export declare function BlockingWidget(): string
export declare function runCallback<T>(callback: () => T): T
export declare function runAsyncCallback<T>(callback: () => T): Promise<T>
export declare function readCurrentTimeInMicrotask(): Promise<string>
export declare const queueCallback: typeof queueMicrotask
