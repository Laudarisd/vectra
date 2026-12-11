import * as vscode from 'vscode';
import { getConfig } from '../Settings/config';
import { normalizeAgentPath } from '../WorkspaceAccess/path';
import { WorkspaceTools } from '../WorkspaceAccess/WorkspaceTools';
import { changeRequestText } from './TaskIntent';
import { GUIDED_EDIT_FILE_SHARE, GUIDED_EDIT_SYSTEM, describedFileChange, editTarget, firstCodeBlock, guidedEditPrompt, looksLikeWholeFile } from './ClaimRescue';
import { AgentServices, RunLoopOptions } from './RunContext';

/**
 * Turns "I updated the file, here is its content" into a real proposal when
 * the answer names one file and shows the whole file in one code block.
 */
export async function rescueDescribedChange(services: AgentServices, answer: string, opts: RunLoopOptions): Promise<string | undefined> {
  const change = describedFileChange(answer);
  if (!change) return undefined;
  try {
    if (!looksLikeWholeFile(change.content, await services.tools.readWholeFile(change.path))) return undefined;
    return await proposeRecovered(services, change.path, change.content, 'so Vectra took the file content from its answer', opts);
  } catch {
    return undefined;
  }
}

/**
 * Asks the model for the whole updated file in one plain request, and
 * proposes what comes back. Used when a model claims an edit it never made:
 * choosing and filling a tool call is hard for a small model, returning a
 * file is not.
 */
export async function guidedEdit(services: AgentServices, answer: string, opts: RunLoopOptions): Promise<string | undefined> {
  const request = changeRequestText(opts.task, opts.history);
  const name = editTarget(request, answer);
  if (!name) return undefined;
  try {
    const filePath = await locateFile(services.tools, name);
    const current = await services.tools.readWholeFile(filePath);
    if (current.content.length > opts.contextCharBudget * GUIDED_EDIT_FILE_SHARE) return undefined;
    opts.onProgress?.(`Asking the model for the updated ${filePath} directly…`);
    const reply = await opts.provider.complete({
      systemPrompt: GUIDED_EDIT_SYSTEM,
      userPrompt: guidedEditPrompt(request, filePath, current),
      model: opts.config.model,
      structured: false,
      signal: opts.signal
    });
    const content = firstCodeBlock(reply);
    if (!content || content.trim() === current.content.trim() || !looksLikeWholeFile(content, current)) return undefined;
    return await proposeRecovered(services, filePath, content, 'so Vectra asked it for the updated file directly', opts);
  } catch {
    return undefined;
  }
}

/** The workspace path for a file the user named, found by name when it is not at the root. */
export async function locateFile(tools: WorkspaceTools, name: string): Promise<string> {
  if (name.includes('/') || (await tools.readWholeFile(name)).exists) return name;
  const matches = await vscode.workspace.findFiles(`**/${name}`, getConfig().excludeGlob, 2);
  return matches.length === 1 ? normalizeAgentPath(vscode.workspace.asRelativePath(matches[0], false)) : name;
}

/** Proposes recovered file content like any other edit, so it still goes through the user's review. */
async function proposeRecovered(services: AgentServices, filePath: string, content: string, how: string, opts: RunLoopOptions): Promise<string> {
  const proposal = await services.patches.proposeFile(filePath, content, 'Recovered edit: the model described it without applying it');
  opts.proposalIds.add(proposal.id);
  if (opts.permissionMode === 'full') await services.patches.accept(proposal.id);
  opts.onProposalsChanged?.();
  return `I prepared the change to ${proposal.path}${opts.permissionMode === 'full' ? ' and applied it' : ' for your review'}. ` +
    `The model did not use the edit tools, ${how}. Check the diff carefully.`;
}
