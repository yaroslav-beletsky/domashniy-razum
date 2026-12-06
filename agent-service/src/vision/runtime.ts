import { config } from "../config.js";
import { audit } from "../db.js";
import { visionModelReader } from "../openclaw/vision-model.js";
import { readCameraRegistry, REGISTRY_PATH } from "./camera-registry.js";
import { snapshotClient } from "./capture.js";
import { visionClient } from "./describe.js";
import { sceneRunners, type SceneDirectRunner, type SceneRunner } from "./scene.js";

function initialize(): { runScene: SceneRunner | null; runSceneDirect: SceneDirectRunner | null } {
  if (!config.stationSceneEnabled) return { runScene: null, runSceneDirect: null };
  try {
    const v = visionClient(config.litellmBaseUrl, config.litellmApiKey);
    if (!config.stationSceneDahuaToken) throw new Error("missing Dahua token");
    const capture = snapshotClient(config.stationSceneDahuaUrl, config.stationSceneDahuaToken, "/mnt/station-vision-outbox");
    const model = visionModelReader(config.stationSceneSocket);
    // Оба адаптера делят один busy-lock: один захват на процесс в любой путь.
    const runners = sceneRunners({ model, ...v, capture,
      registry: s => readCameraRegistry(REGISTRY_PATH, s),
      log: data => { try { audit("station.vision", data); } catch { /* fail closed without leaking errors */ } } });
    return { runScene: runners.tool, runSceneDirect: runners.direct };
  } catch {
    audit("station.vision", { alias: null, code: "startup", ms: 0 });
    return { runScene: null, runSceneDirect: null };
  }
}
const initialized = initialize();
export const runScene = initialized.runScene;
export const runSceneDirect = initialized.runSceneDirect;
