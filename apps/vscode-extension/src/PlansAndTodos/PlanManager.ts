import { PlanState } from '../AgentManagement/AgentSession';
import { Plan } from '../SharedUtilities/types';

/**
 * Owns the single active plan for the session. Mirrors EditProposalManager's
 * propose-then-decide shape: propose() never blocks, and the decision is
 * delivered asynchronously to whoever is awaiting waitForDecision().
 */
export class PlanManager extends PlanState<Plan> {
  /** Drops blank and repeated steps (ignoring bullets, case and end punctuation) before proposing. */
  override propose(stepTexts: readonly string[], reason?: string): Plan {
    const seen = new Set<string>();
    const uniqueSteps = stepTexts.filter((text) => {
      const key = String(text)
        .trim()
        .replace(/^(?:[-*]|\d+[.)])\s+/, '')
        .replace(/[.!:;]+$/, '')
        .replace(/\s+/g, ' ')
        .toLocaleLowerCase();
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    return super.propose(uniqueSteps, reason);
  }
}
