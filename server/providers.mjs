// Provider-specific defaults are estimates, never guaranteed subscription ratios.
export const providers = Object.freeze({
  codex: { name: 'Codex', windowWeeklyPoints: 16, resetAdapter: 'codex' },
  claudeAgent: { name: 'Claude Code', windowWeeklyPoints: 13, resetAdapter: 'claude', readingCacheMs: 300000 },
  antigravity: { name: 'Antigravity', windowWeeklyPoints: 16, resetAdapter: null },
});
export const driverOf = account => account?.driver || account?.instances?.[0]?.driver || 'codex';
export const providerOf = account => providers[driverOf(account)];
// T3 may keep a reading for some time before it asks the provider again.
export const readingMaxAge = (account, ms) => ms + (providerOf(account)?.readingCacheMs || 0);
// A provider reports no reset date for a window that no request has opened yet.
export const unstarted = window => !!window && window.usedPercent === 0 && window.resetsAt == null;
// Antigravity meters Gemini and Claude/GPT models separately. Goals use Gemini only.
export const antigravityWindow = window => !/^3p-/.test(window.id) && !/claude|gpt/i.test(window.label || '');
export const antigravityModel = model => /^gemini/i.test(model.slug || '') || /^gemini/i.test(model.name || '');
export function extraQuotaBlock(account, policy, now = Date.now()) {
  for (const window of account.extraWindows || []) {
    if (unstarted(window)) continue;
    if (!Number.isFinite(window.usedPercent) || window.usedPercent < 0 || window.usedPercent > 100 || !Number.isFinite(Date.parse(window.resetsAt)) || Date.parse(window.resetsAt) <= now)
      return { code: 'stale', reason: `${window.label}: a fresh quota reading is required.` };
    const reserve = window.kind === 'session' ? policy.sessionReserve : policy.weeklyReserve;
    if (100 - window.usedPercent <= reserve)
      return { code: 'reserve', kind: window.kind, reason: `${window.label}: reserve reached.` };
  }
  return null;
}
