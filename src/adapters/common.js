// Small pieces shared by adapters (kept here so adapters never import each other).

// The doorbell is typed into a session's window as if by the user, so it must be
// harmless whatever that window is showing: no "y" or "n" (approve/reject keys
// on confirmation prompts), short, and self-explanatory.
export const DOORBELL = 'crosstalk: read mail';
