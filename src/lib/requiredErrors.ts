// Error codes that mean "this required value is empty". Editors render these
// with the shared required-input style (label asterisk + invalid border)
// instead of a text hint, so no empty-value wording appears inline.
// Keep in sync with tunnelEditorForm.ts / lib/jumpHosts.ts validation codes
// and the backend Msg variants for the jump host library.
export const REQUIRED_ERROR_CODES: ReadonlySet<string> = new Set([
  // Tunnel editor, manual jump host fields.
  "editor.validate.usernameRequired",
  "editor.validate.jumpHostRequired",
  "editor.validate.remoteHostRequired",
  // Tunnel editor, library jump host selection.
  "editor.jumpHostRequired",
  // Jump host editor, frontend validation.
  "jumpHosts.validate.aliasRequired",
  "jumpHosts.validate.userRequired",
  "jumpHosts.validate.hostRequired",
  // Jump host editor, backend Msg codes.
  "jumpHostAliasRequired",
  "jumpHostUserRequired",
  "jumpHostHostRequired",
]);

export function isRequiredError(code: string): boolean {
  return REQUIRED_ERROR_CODES.has(code);
}
