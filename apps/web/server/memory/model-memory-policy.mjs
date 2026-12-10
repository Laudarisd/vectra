// Beginner guide: Picks which local model sizes to recommend for this computer.
/** Dynamic recommendation ceiling. Larger models remain available as explicit quality-first choices. */
export function recommendedModelParametersB(hardware) {
  const budgetMiB = hardware.maxVramMiB
    ? Math.min(hardware.maxVramMiB * 0.65, hardware.totalRamMiB * 0.45)
    : hardware.totalRamMiB * 0.4;
  if (budgetMiB < 3072) return 1;
  if (budgetMiB < 7168) return 4;
  if (budgetMiB < 11264) return 7;
  return 8;
}
