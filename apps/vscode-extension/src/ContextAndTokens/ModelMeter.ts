import { RunUsage, TextProvider, ToolActivity } from '../SharedUtilities/types';
import { safeJson, truncateMiddle } from '../SharedUtilities/text';

/**
 * Count model calls and estimate tokens for the work log. Providers do not
 * report usage uniformly, so tokens are estimated at about 4 characters each.
 */
export function meterProvider(provider: TextProvider, usage: RunUsage, onActivity?: (event: ToolActivity) => void): TextProvider {
  // Small helpers: estimate a token count, and shorten large numbers to a form like 1.2k.
  const tokens = (text: string) => Math.ceil(text.length / 4);
  const compact = (value: number) => (value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value));
  // Keep the tool-calling method only when this provider has one.
  const withTools = provider.completeWithTools?.bind(provider);
  // A local model is identified by its file path; the file name is what the user recognises.
  const modelName = usage.model.split(/[/\\]/).pop() || usage.model;
  /**
   * Counts one model call and gives it a work-log row: the newest thing the
   * model was sent, what it replied, and which tools it asked for.
   */
  const metered = async <T>(
    prompt: string,
    latestInput: string,
    call: () => Promise<T>,
    read: (result: T) => { text: string; toolCalls: Array<{ name: string; args: unknown }> }
  ): Promise<T> => {
    // Count the call and its input tokens, then announce it in the work log.
    const runId = `model-${++usage.calls}`;
    const inputTokens = tokens(prompt);
    usage.inputTokens += inputTokens;
    onActivity?.({ event: 'started', runId, tool: 'model_call', label: `Model call ${usage.calls} · ${modelName}`, input: truncateMiddle(latestInput, 1_200) });
    try {
      // Run the call, then log the output size and any tools the model asked for.
      const result = await call();
      const { text, toolCalls } = read(result);
      const outputTokens = tokens(text + (toolCalls.length ? JSON.stringify(toolCalls) : ''));
      usage.outputTokens += outputTokens;
      onActivity?.({
        event: 'finished', runId, tool: 'model_call',
        summary: `≈${compact(inputTokens)} tokens in · ≈${compact(outputTokens)} out · ` +
          (toolCalls.length ? `asked for ${toolCalls.map((item) => item.name).join(', ')}` : 'replied with text'),
        output: [
          ...toolCalls.map((item) => `TOOL ${item.name} ${truncateMiddle(safeJson(item.args), 400)}`),
          truncateMiddle(text, 1_200)
        ].filter(Boolean).join('\n')
      });
      return result;
    } catch (error) {
      onActivity?.({ event: 'failed', runId, tool: 'model_call', error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  };
  // Return a provider with the same methods, with each model call routed through the meter.
  return {
    id: provider.id,
    listModels: (signal) => provider.listModels(signal),
    testConnection: (signal) => provider.testConnection(signal),
    complete: (request) => metered(
      request.systemPrompt + request.userPrompt, request.userPrompt,
      () => provider.complete(request), (text) => ({ text, toolCalls: [] })
    ),
    completeWithTools: withTools && ((request) => metered(
      JSON.stringify([request.messages, request.tools]), request.messages[request.messages.length - 1]?.content ?? '',
      () => withTools(request), (result) => ({ text: result.text, toolCalls: result.toolCalls })
    ))
  };
}
