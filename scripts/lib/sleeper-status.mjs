// sleeper-status.mjs: map Sleeper league.status onto the HQ schema enum.
// Unknown values fall back to in_season so validate-content does not fail a live sync.

export const STATUS_MAP = {
  pre_draft: 'upcoming',
  drafting: 'upcoming',
  in_season: 'in_season',
  post_season: 'in_season',
  complete: 'complete',
};

export function toStatus(raw, warn = () => {}) {
  if (raw != null && Object.prototype.hasOwnProperty.call(STATUS_MAP, raw)) {
    return STATUS_MAP[raw];
  }
  warn(`unknown Sleeper status ${JSON.stringify(raw)}; falling back to in_season`);
  return 'in_season';
}
