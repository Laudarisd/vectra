import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { getConfig, updateLlamaMmprojPath } from '../Settings/config';

/** Lets the user pick a vision projector file by hand and saves it in settings. */
export async function selectMmproj(): Promise<string | undefined> {
  const config = getConfig();
  const modelDirectory = config.localModelPath ? path.dirname(config.localModelPath) : os.homedir();
  const picked = await vscode.window.showOpenDialog({
    title: 'Vectra: Select multimodal projector (mmproj GGUF)',
    defaultUri: vscode.Uri.file(modelDirectory),
    canSelectFiles: true,
    canSelectFolders: false,
    canSelectMany: false,
    filters: { 'GGUF projector': ['gguf'] },
    openLabel: 'Use projector'
  });
  if (!picked?.[0]) return undefined;
  await updateLlamaMmprojPath(picked[0].fsPath);
  return picked[0].fsPath;
}

/** The vision projector to use: the saved one if it still exists, otherwise one found beside the model. */
export async function resolveMmproj(modelPath: string): Promise<string | undefined> {
  const config = getConfig();
  if (config.llamaCppMmprojPath) {
    try {
      await fs.access(config.llamaCppMmprojPath);
      return config.llamaCppMmprojPath;
    } catch {
      // Fall back to automatic detection beside the selected model.
    }
  }
  const detected = await detectMmproj(modelPath);
  if (detected) await updateLlamaMmprojPath(detected);
  return detected;
}

/** Looks in the model's folder for an mmproj*.gguf file of the same vision family and size. */
export async function detectMmproj(modelPath: string): Promise<string | undefined> {
  try {
    const directory = path.dirname(modelPath);
    const modelName = path.basename(modelPath);
    const family = visionFamily(modelName);
    if (!family) return undefined;
    const modelScale = parameterScale(modelName);
    const names = await fs.readdir(directory);
    const candidates = names
      .filter((name) => /^mmproj.*\.gguf$/i.test(name))
      .filter((name) => visionFamily(name) === family)
      .filter((name) => !modelScale || !parameterScale(name) || parameterScale(name) === modelScale)
      .sort((left, right) => scoreMmproj(right) - scoreMmproj(left));
    return candidates[0] ? path.join(directory, candidates[0]) : undefined;
  } catch {
    return undefined;
  }
}

/** Names the vision model family (such as 'llava' or 'qwen3vl') seen in a file name, or '' for none. */
function visionFamily(name: string): string {
  const value = name.toLowerCase().replace(/[_. ]+/g, '-');
  if (/qwen-?3-?vl|qwen3vl/.test(value)) return 'qwen3vl';
  if (/qwen-?2[.-]?5-?vl|qwen2[.-]?5vl/.test(value)) return 'qwen2.5vl';
  if (/qwen-?2-?vl|qwen2vl/.test(value)) return 'qwen2vl';
  if (/minicpm-?v/.test(value)) return 'minicpmv';
  if (/internvl/.test(value)) return 'internvl';
  if (/smolvlm/.test(value)) return 'smolvlm';
  if (/llava/.test(value)) return 'llava';
  if (/pixtral/.test(value)) return 'pixtral';
  if (/moondream/.test(value)) return 'moondream';
  if (/gemma-?3/.test(value)) return 'gemma3';
  if (/phi-?3.*vision/.test(value)) return 'phi3vision';
  if (/lfm-?2.*vl/.test(value)) return 'lfm2vl';
  return '';
}

/** Pulls the model size out of a file name, e.g. "8" from "qwen-8b-instruct"; '' when there is none. */
function parameterScale(name: string): string {
  return name.toLowerCase().match(/(?:^|[-_.])(\d+(?:\.\d+)?)b(?:[-_.]|$)/)?.[1] ?? '';
}

/** Ranks projector files by the precision in their name, so the best one is tried first. */
function scoreMmproj(name: string): number {
  // "bf16" contains "f16", so it has to be tested first to get its own rank.
  return /bf16/i.test(name) ? 2 : /f16/i.test(name) ? 3 : /q8/i.test(name) ? 1 : 0;
}
