import { ChildProcess, execFile, spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';
import * as vscode from 'vscode';
import { OpenAICompatibleProvider } from '../ModelProviders/OpenAICompatibleProvider';
import { getHardwareSnapshot } from '../HardwareDetection/hardware';
import {
  AgentConfiguration,
  getConfig,
  updateLlamaMmprojPath,
  updateLlamaPort,
  updateLocalModel,
  updateModel,
  updateProvider
} from '../Settings/config';
import { normalizeShardPath } from '../LocalModelSelection/LocalModelDiscovery';
import { LocalModelPicker } from '../LocalModelSelection/LocalModelPicker';
import { ModelDownloadPicker } from '../LocalModelSelection/ModelDownloadPicker';
import { firstFreePort } from './freePort';
import { buildLlamaRuntimeProfile, LlamaRuntimeProfile, parseLlamaServerFlags } from './LlamaRuntimeProfile';
import { resolveServerExecutable } from './LlamaServerLocator';
import { detectMmproj, resolveMmproj, selectMmproj } from './VisionProjector';

/** Promise version of execFile, so external commands can be awaited. */
const execFileAsync = promisify(execFile);

/** Owns the llama.cpp child process: starts it for a model, watches it, and stops it. */
export class LlamaCppRuntime implements vscode.Disposable {
  /** The running llama-server program, when one has been started. */
  private process?: ChildProcess;
  /** The "Vectra · llama.cpp" output panel where the server's log lines are shown. */
  private readonly output = vscode.window.createOutputChannel('Vectra · llama.cpp');
  /** Path of the vision projector file the running server uses ('' when none). */
  private currentMmprojPath = '';
  /** Fingerprint of the last launch command, used to notice that nothing changed. */
  private lastArgsKey = '';
  /** True once the server has answered its health check. */
  private ready = false;
  /** The startup still in progress, so a second caller can wait for the same one. */
  private startupPromise?: Promise<void>;
  /** Timer that unloads the model after a period with no requests. */
  private idleTimer?: ReturnType<typeof setTimeout>;
  /** Remembers which command-line flags each llama-server program supports. */
  private readonly capabilityCache = new Map<string, ReadonlySet<string>>();
  /** The picker that lists local models; it calls back into this runtime to load the chosen one. */
  private readonly modelPicker = new LocalModelPicker(this);
  /** The picker that downloads a new model and then loads it through this runtime. */
  private readonly downloadPicker = new ModelDownloadPicker((modelPath) => this.configureAndStartModel(modelPath));

  /** True while the llama-server program is alive (it may still be loading the model). */
  get isRunning(): boolean { return Boolean(this.process && !this.process.killed); }
  /** True when the server is alive and the model has finished loading. */
  get isReady(): boolean { return this.isRunning && this.ready; }
  /** The port this runtime's own server was started on; the setting is only the preferred one. */
  private activePort: number | undefined;
  /** The local web address that chat requests are sent to. */
  get baseUrl(): string { return `http://127.0.0.1:${this.activePort ?? getConfig().llamaCppPort}/v1`; }
  /** The vision projector file in use, or the one saved in settings. */
  get mmprojPath(): string { return this.currentMmprojPath || getConfig().llamaCppMmprojPath; }
  /** True when a vision projector is set, which lets the model look at images. */
  get visionEnabled(): boolean { return Boolean(this.mmprojPath); }

  /** Opens the local-model picker; the chosen model is loaded through this runtime. */
  async chooseLocalModel(options: { scanEverywhere?: boolean; savedFolderOverride?: string } = {}): Promise<string | undefined> {
    return this.modelPicker.chooseLocalModel(options);
  }

  /** Opens the download picker, downloads the chosen model, and loads it. */
  async downloadAndSelectModel(): Promise<string | undefined> {
    return this.downloadPicker.downloadAndSelectModel();
  }

  /** Lets the user pick a vision projector file by hand and saves it in settings. */
  async selectMmproj(): Promise<string | undefined> {
    return selectMmproj();
  }

  /** Public: also the last step of the local-model picker and the download picker. */
  async configureAndStartModel(selectedPath: string): Promise<string> {
    const config = getConfig();
    // Check that the chosen file is a GGUF model that really exists.
    const modelPath = normalizeShardPath(selectedPath);
    if (!modelPath.toLowerCase().endsWith('.gguf')) {
      throw new Error('Vectra local llama.cpp models must be GGUF files.');
    }
    await fs.access(modelPath);

    // Save the choice, and pair the model with a vision projector file found beside it (if any).
    const previousModel = config.localModelPath;
    await updateLocalModel(modelPath);
    const detectedProjector = await detectMmproj(modelPath);
    if (previousModel !== modelPath) await updateLlamaMmprojPath(detectedProjector ?? '');
    else if (detectedProjector && !getConfig().llamaCppMmprojPath) {
      await updateLlamaMmprojPath(detectedProjector);
    }

    // Start the server, switch Vectra to it, and save the model name the server reports.
    await this.start(modelPath);
    await updateProvider('llamaCpp');
    const provider = new OpenAICompatibleProvider(this.baseUrl);
    let modelId = path.basename(modelPath);
    try {
      const models = await provider.listModels();
      modelId = models[0]?.id || modelId;
    } catch {
      // A single-model llama.cpp server may not expose model metadata.
    }
    await updateModel(modelId);
    return modelId;
  }

  /** Starts the model saved in settings; returns false when none is saved or the file is gone. */
  async startConfiguredModel(): Promise<boolean> {
    const modelPath = getConfig().localModelPath;
    if (!modelPath) return false;
    try {
      await fs.access(modelPath);
    } catch {
      return false;
    }
    await this.start(modelPath);
    return true;
  }

  /** Launches llama-server for a model file and waits until it is ready to answer. */
  async start(modelPath: string): Promise<void> {
    // Find the llama-server program, the vision projector, and the facts needed to tune the launch.
    const executable = await resolveServerExecutable(modelPath);
    const config = getConfig();
    const normalized = normalizeShardPath(modelPath);
    const mmproj = await resolveMmproj(normalized);
    const profile = await this.buildProfile(executable, normalized, config);
    const args = buildServerArgs(normalized, config, profile, mmproj);

    // A model already running with the same executable/args is left alone
    // instead of being stopped and reloaded from disk for no reason.
    const argsKey = JSON.stringify({ executable, args });
    if (this.isRunning && argsKey === this.lastArgsKey) {
      this.output.appendLine('[Vectra] Reusing the already-running local model (unchanged settings).');
      if (this.startupPromise) await this.startupPromise;
      return;
    }
    await this.stop();

    this.activePort = await this.claimPort(config.llamaCppPort, args);
    this.logLaunch(executable, normalized, mmproj, profile, args);
    const child = this.spawnServer(executable, args, mmproj);
    await this.waitForStartup(child, config, mmproj);
  }

  /** Chooses settings (context size, threads, GPU use) that suit this computer and model. */
  private async buildProfile(executable: string, modelPath: string, config: AgentConfiguration): Promise<LlamaRuntimeProfile> {
    const [hardware, modelStat, supportedFlags] = await Promise.all([
      getHardwareSnapshot(),
      fs.stat(modelPath),
      this.probeCapabilities(executable)
    ]);
    return buildLlamaRuntimeProfile({
      hardware,
      modelBytes: modelStat.size,
      requestedContextSize: config.llamaCppContextSize,
      deviceMode: config.deviceMode,
      gpuLayers: config.llamaCppGpuLayers,
      cpuThreads: config.llamaCppThreads,
      threadProfile: config.llamaCppThreadProfile,
      splitMode: config.llamaCppSplitMode,
      cpuMoe: config.llamaCppCpuMoe,
      noMmap: config.llamaCppNoMmap,
      supportedFlags
    });
  }

  /** Returns the port to start on, moving to a free one (and fixing `args`) when the preferred port is taken. */
  private async claimPort(preferredPort: number, args: string[]): Promise<number> {
    // Another model server may already be on this port (one the user started, or
    // a different app). Starting on top of it would leave that server answering,
    // so every request would reach the wrong model. Move to a free port instead.
    const port = await firstFreePort(preferredPort);
    if (port !== preferredPort) {
      args[args.indexOf('--port') + 1] = String(port);
      await updateLlamaPort(port);
      void vscode.window.showInformationMessage(`Port ${preferredPort} is used by another model server, so Vectra started this model on port ${port}.`);
    }
    return port;
  }

  /** Writes what is about to start into the output panel. */
  private logLaunch(executable: string, modelPath: string, mmproj: string | undefined, profile: LlamaRuntimeProfile, args: string[]): void {
    this.output.show(true);
    this.output.appendLine('[Vectra] Starting llama.cpp');
    this.output.appendLine(`[Vectra] Server: ${executable}`);
    this.output.appendLine(`[Vectra] Model: ${modelPath}`);
    if (mmproj) this.output.appendLine(`[Vectra] Vision projector: ${mmproj}`);
    this.output.appendLine(`[Vectra] Endpoint: ${this.baseUrl}`);
    this.output.appendLine(`[Vectra] Adaptive profile: ${profile.summary}`);
    this.output.appendLine(`[Vectra] Args: ${args.map(shellQuote).join(' ')}`);
  }

  /** Starts the server program and remembers what it was started with. */
  private spawnServer(executable: string, args: string[], mmproj: string | undefined): ChildProcess {
    const child = spawn(executable, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    this.process = child;
    this.currentMmprojPath = mmproj || '';
    this.lastArgsKey = JSON.stringify({ executable, args });
    this.ready = false;
    // Copy the server's log into the output panel, and note when it exits.
    child.stdout?.on('data', (data: Buffer) => this.output.append(data.toString()));
    child.stderr?.on('data', (data: Buffer) => this.output.append(data.toString()));
    child.on('exit', (code, signal) => {
      this.output.appendLine(`\n[Vectra] llama-server exited (${code ?? 'no code'}${signal ? `, ${signal}` : ''}).`);
      if (this.process === child) { this.process = undefined; this.ready = false; }
    });
    return child;
  }

  /** Waits for the model to finish loading, then arms the idle-unload timer. */
  private async waitForStartup(child: ChildProcess, config: AgentConfiguration, mmproj: string | undefined): Promise<void> {
    const startup = this.waitUntilHealthy(child, config.llamaCppLoadTimeoutSeconds * 1000);
    this.startupPromise = startup;
    try {
      await startup;
      this.ready = true;
      this.unloadWhenIdle(config.llamaCppIdleUnloadMinutes);
      this.output.appendLine(`[Vectra] Local model is ready${mmproj ? ' with multimodal vision' : ''}.`);
    } finally {
      if (this.startupPromise === startup) this.startupPromise = undefined;
    }
  }

  /** Runs `llama-server --help` once per program and reads which flags it understands. */
  private async probeCapabilities(executable: string): Promise<ReadonlySet<string>> {
    const cached = this.capabilityCache.get(executable);
    if (cached) return cached;
    let output = '';
    try {
      const result = await execFileAsync(executable, ['--help'], { timeout: 10_000, maxBuffer: 4 * 1024 * 1024 });
      output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
    } catch (error) {
      const value = error as { stdout?: string; stderr?: string };
      output = `${value.stdout ?? ''}\n${value.stderr ?? ''}`;
    }
    const flags = parseLlamaServerFlags(output);
    this.capabilityCache.set(executable, flags);
    return flags;
  }

  /** Unload the model after `minutes` without a request so it stops holding RAM/VRAM; the next prompt reloads it. 0 cancels. */
  unloadWhenIdle(minutes: number): void {
    clearTimeout(this.idleTimer);
    if (minutes <= 0 || !this.isRunning) return;
    this.idleTimer = setTimeout(() => {
      this.output.appendLine(`[Vectra] Local model idle for ${minutes} min; unloading it to free memory. It reloads on the next prompt.`);
      void this.stop();
    }, minutes * 60_000);
  }

  /** Stops the server and forgets the loaded model; force-kills it if it has not exited after 3 seconds. */
  async stop(): Promise<void> {
    clearTimeout(this.idleTimer);
    const child = this.process;
    this.process = undefined;
    this.currentMmprojPath = '';
    this.lastArgsKey = '';
    this.ready = false;
    if (!child || child.killed) return;
    child.kill();
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* Process already stopped. */ }
        resolve();
      }, 3_000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  /** Called by VS Code when the extension shuts down: stops the server and closes the output panel. */
  dispose(): void {
    void this.stop();
    this.output.dispose();
  }

  /** Asks the server's /health address every 750 ms until it says OK, the server dies, or time runs out. */
  private async waitUntilHealthy(child: ChildProcess, timeout: number): Promise<void> {
    const healthUrl = `${this.baseUrl.replace(/\/v1$/, '')}/health`;
    const deadline = Date.now() + timeout;
    let lastError = '';
    while (Date.now() < deadline) {
      if (child.exitCode !== null || child.killed) {
        throw new Error('llama-server stopped before the model became ready. See “Vectra · llama.cpp” output.');
      }
      try {
        const response = await fetch(healthUrl);
        if (response.ok) return;
        lastError = `HTTP ${response.status}`;
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
      }
      await delay(750);
    }
    throw new Error(
      `Timed out waiting for llama-server. Large models may need a longer ` +
      `vectra.llamaCppLoadTimeoutSeconds. ${lastError}`.trim()
    );
  }
}

/** Builds the full llama-server command line; extra arguments from settings go last. */
function buildServerArgs(modelPath: string, config: AgentConfiguration, profile: LlamaRuntimeProfile, mmproj: string | undefined): string[] {
  const args = [
    '-m', modelPath,
    '--host', '127.0.0.1',
    '--port', String(config.llamaCppPort),
    ...profile.args
  ];
  if (mmproj) args.push('--mmproj', mmproj);
  if (config.llamaCppExtraArgs.length) args.push(...config.llamaCppExtraArgs);
  return args;
}

/** Pauses for the given number of milliseconds. */
function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/** Puts quotes around an argument that contains spaces, so the logged command line reads correctly. */
function shellQuote(value: string): string {
  return /\s/.test(value) ? JSON.stringify(value) : value;
}
