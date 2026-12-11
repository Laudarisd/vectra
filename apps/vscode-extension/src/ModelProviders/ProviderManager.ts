import { ModelInfo, ProviderId, TextProvider } from '../SharedUtilities/types';
import { getConfig } from '../Settings/config';
import { LocalCredentialStore } from './LocalCredentialStore';
import { AnthropicProvider } from './AnthropicProvider';
import { GeminiProvider } from './GeminiProvider';
import { OllamaProvider } from './OllamaProvider';
import { OpenAICompatibleProvider } from './OpenAICompatibleProvider';
import { OpenAIProvider } from './OpenAIProvider';
import { LlamaCppProvider } from './LlamaCppProvider';
import { ChatGPTAuthManager } from '../ChatGPTSignIn';
import { ChatGPTProvider } from './ChatGPTProvider';

/** Picks and builds the right model provider based on the user's settings. */
export class ProviderManager {
  /** Keeps the API key store and the ChatGPT sign-in manager that providers need. */
  constructor(private readonly credentials: LocalCredentialStore, private readonly chatgpt: ChatGPTAuthManager) {}

  /** Creates the provider chosen in settings, filled in with its address, key, and timeouts. */
  async getProvider(): Promise<TextProvider> {
    const config = getConfig();
    switch (config.provider) {
      case 'llamaCpp':
        return new LlamaCppProvider(`http://127.0.0.1:${config.llamaCppPort}/v1`, config.localRequestTimeoutSeconds * 1000);
      case 'ollama':
        return new OllamaProvider(config.ollamaBaseUrl, config.deviceMode, config.ollamaContextSize, config.localRequestTimeoutSeconds * 1000);
      case 'openai':
        return new OpenAIProvider(await this.requireKey('openai'), config.openaiBaseUrl);
      case 'chatgpt':
        return new ChatGPTProvider(this.chatgpt);
      case 'anthropic':
        return new AnthropicProvider(await this.requireKey('anthropic'), config.anthropicBaseUrl);
      case 'gemini':
        return new GeminiProvider(await this.requireKey('gemini'), config.geminiBaseUrl);
      case 'openaiCompatible':
        // Often another local/self-hosted runtime (LM Studio, vLLM, a private
        // gateway), so it gets the same generous local timeout as llama.cpp/Ollama.
        return new OpenAICompatibleProvider(config.openaiCompatibleBaseUrl, await this.credentials.get('openaiCompatible'), false, config.localRequestTimeoutSeconds * 1000, config.openaiCompatibleAllowInsecureTls);
      // Unreachable while every provider has a case above; the compiler checks this.
      default:
        return assertNever(config.provider);
    }
  }

  /** Lists the models of the currently selected provider. */
  async listModels(signal?: AbortSignal): Promise<ModelInfo[]> { return (await this.getProvider()).listModels(signal); }
  /** Checks that the currently selected provider can be reached. */
  async testConnection(signal?: AbortSignal): Promise<string> { return (await this.getProvider()).testConnection(signal); }
  /** True when the provider is ready to use: no key needed, signed in to ChatGPT, or a key is saved. */
  async hasRequiredApiKey(provider: ProviderId): Promise<boolean> {
    if (provider === 'llamaCpp' || provider === 'ollama' || provider === 'openaiCompatible') return true;
    if (provider === 'chatgpt') return this.chatgpt.isSignedIn();
    return this.credentials.has(provider);
  }
  /** Returns the saved key for a provider, or stops with a message telling the user to add one. */
  private async requireKey(provider: ProviderId): Promise<string> {
    const key = await this.credentials.get(provider);
    if (!key) throw new Error(`No ${provider} API key is configured. Click “API Key” in Vectra.`);
    return key;
  }
}
/** Reports a provider name the code does not handle; reaching it means a case is missing. */
function assertNever(value: never): never { throw new Error(`Unsupported provider: ${String(value)}`); }
