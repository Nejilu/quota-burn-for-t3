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
// `perRequest` is known close to the limit: the average cost of the last requests.
// The next one must not go past the limit either.
export const sessionSpent = (session, keep) => !!session && (100 - session.usedPercent <= keep || 100 - session.usedPercent - (session.perRequest || 0) < keep);
// Claude Code can repeat its last reading for 20 minutes or more after a reset.
// Its session has ended by then, so do not wait for the next reading. After an
// hour without one, the quota is unknown again.
const RESET_SETTLE_MS = 60000, RESET_TRUST_MS = 3600000;
export function afterReset(account, now = Date.now()) {
  const elapsed = now - Date.parse(account?.session?.resetsAt);
  if (!(elapsed >= RESET_SETTLE_MS && elapsed < RESET_TRUST_MS)) return account;
  return { ...account, session: { ...account.session, usedPercent: 0, resetsAt: null } };
}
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
      return { code: 'reserve', kind: window.kind, reason: `${window.label}: limit reached.` };
  }
  return null;
}
