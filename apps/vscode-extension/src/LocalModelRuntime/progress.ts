import * as vscode from 'vscode';
import { formatBytes } from '../LocalModelSelection/LocalModelDiscovery';

/**
 * Each phase (model, then optionally the vision projector) reports its own
 * 0-100% independently — simpler and safer than trying to weight a single
 * combined bar across two differently-sized downloads. VS Code's progress
 * bar visually settles near "full" after phase 1; the message text still
 * accurately reflects phase 2, which is what actually matters here.
 */
export function phaseProgress(
  progress: vscode.Progress<{ increment?: number; message?: string }>,
  label: string
): (bytesDone: number, totalBytes?: number) => void {
  let lastPercent = 0;
  return (bytesDone, totalBytes) => {
    if (!totalBytes) {
      progress.report({ message: `${label}: ${formatBytes(bytesDone)}` });
      return;
    }
    const percent = Math.min(100, Math.floor((bytesDone / totalBytes) * 100));
    progress.report({ increment: Math.max(0, percent - lastPercent), message: `${label}: ${percent}%` });
    lastPercent = percent;
  };
}

/** Gets readable text out of anything that was thrown as an error. */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
