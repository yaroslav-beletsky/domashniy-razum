import { config } from "../config.js";
import { audit } from "../db.js";
import { visionModelReader } from "../openclaw/vision-model.js";
import { readCameraRegistry } from "./camera-registry.js";
import { snapshotClient } from "./capture.js";
import { visionClient } from "./describe.js";
import { scene } from "./scene.js";

function initialize() {
  if (!config.stationSceneEnabled) return null;
  try {
    const v = visionClient(config.litellmBaseUrl, config.litellmApiKey);
    if (!config.stationSceneDahuaToken) throw new Error("missing Dahua token");
    const capture = snapshotClient(config.stationSceneDahuaUrl, config.stationSceneDahuaToken, "/mnt/station-vision-outbox");
    const model = visionModelReader(config.stationSceneSocket);
    return scene({ model, ...v, capture, registry: s => readCameraRegistry("/mnt/station-vision-config/cameras.json", s),
      log: data => { try { audit("station.vision", data); } catch { /* fail closed without leaking errors */ } } });
  } catch {
    audit("station.vision", { alias: null, code: "startup", ms: 0 });
    return null;
  }
}
export const runScene = initialize();
