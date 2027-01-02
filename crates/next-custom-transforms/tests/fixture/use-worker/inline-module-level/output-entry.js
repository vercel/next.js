import * as workerModule from "./input.js?__next_use_worker_module__";
import { exposeWorkerModule as exposeWorkerModule } from "next/dist/client/use-worker/worker";
exposeWorkerModule(workerModule);
