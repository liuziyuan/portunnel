/**
 * Export is allowed when there is at least one tunnel OR one jump host.
 * Only when both are zero does the UI block with a warning.
 */
export function canExport(tunnelCount: number, jumpHostCount: number): boolean {
  return tunnelCount > 0 || jumpHostCount > 0;
}
