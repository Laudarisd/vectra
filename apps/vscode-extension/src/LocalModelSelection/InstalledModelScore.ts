import { HardwareSnapshot } from '../HardwareDetection/hardware';
import { recommendedModelParametersB } from '../MemoryManagement/LocalModelMemoryPolicy';
import { DiscoveredLocalModel } from './LocalModelDiscovery';

/** Choose the strongest already-installed model that stays near the laptop's dynamic size target. */
export function pickBestInstalledModel(models: DiscoveredLocalModel[], hardware: HardwareSnapshot): DiscoveredLocalModel | undefined {
  const target = recommendedModelParametersB(hardware);
  const memoryBudgetBytes = (hardware.maxVramMiB ? Math.min(hardware.maxVramMiB * 0.7, hardware.totalRamMiB * 0.45) : hardware.totalRamMiB * 0.4) * 1024 * 1024;
  const eligible = models.filter((model) => modelSize(model) === undefined || modelSize(model)! <= memoryBudgetBytes);
  const candidates = eligible.length ? eligible : models;
  return [...candidates].sort((a, b) => installedModelScore(b, target) - installedModelScore(a, target))[0];
}

/** Scores a model: bigger is better up to the target size, with small bonuses for good quantization and GGUF. */
function installedModelScore(model: DiscoveredLocalModel, target: number): number {
  const parameters = Number(model.label.toLowerCase().match(/(?:^|[-_. ])(\d+(?:\.\d+)?)b(?:[-_. ]|$)/)?.[1] || 0);
  const sizeGiB = (modelSize(model) || 0) / 1024 / 1024 / 1024;
  const quality = parameters ? (parameters <= target ? parameters * 100 : target * 100 - (parameters - target) * 180) : Math.min(sizeGiB, target) * 60;
  const quantization = /q5[_-]?k[_-]?m/i.test(model.label) ? 18 : /q4[_-]?k[_-]?m/i.test(model.label) ? 15 : /q4|q5/i.test(model.label) ? 10 : 0;
  return quality + quantization + (model.kind === 'gguf' ? 3 : 0);
}

/** The model's size in bytes when known; models on other running servers do not report one. */
function modelSize(model: DiscoveredLocalModel): number | undefined {
  return model.kind === 'runtime' ? undefined : model.size;
}
