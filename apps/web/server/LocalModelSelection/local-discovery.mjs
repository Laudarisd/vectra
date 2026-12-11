import { createRequire } from 'node:module';

// Lets this ES module load the shared core package, which uses the older require() style.
const require = createRequire(import.meta.url);
// The shared core package that does the actual searching for local runtimes and model files.
const core = require('../../core');

// Re-export the core's discovery functions and model-folder lists under the names the server uses.
export const discoverLocalRuntimes = core.discoverLocalRuntimes;
export const discoverInstalledModels = core.discoverInstalledModels;
export const searchGgufModels = core.searchGgufModels;
export const storageModelRoots = core.storageModelDirectories;
export const defaultModelRoots = core.defaultModelRoots;
