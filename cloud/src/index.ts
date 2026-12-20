import { createPaceHelmCloudWorker } from "./worker.ts";

export { createPaceHelmCloudWorker };
export { PaceHelmStateDO, PaceHelmStateDO as PaceGateStateDO } from "./worker.ts";

export function createHarnessCloudWorker(upstreamFetch: typeof fetch = fetch) {
  return createPaceHelmCloudWorker({ upstreamFetch });
}

export default createPaceHelmCloudWorker();
