import { createPaceGateCloudWorker, PaceGateStateDO } from "./worker.ts";

export { createPaceGateCloudWorker, PaceGateStateDO };

export function createHarnessCloudWorker(upstreamFetch: typeof fetch = fetch) {
  return createPaceGateCloudWorker({ upstreamFetch });
}

export default createPaceGateCloudWorker();
