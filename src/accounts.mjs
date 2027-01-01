const providerName = account => account.providerName || (account.driver === 'claudeAgent' ? 'Claude Code' : 'Codex');

function baseLabel(account) {
  const provider = providerName(account);
  const name = account.name?.trim() || provider;
  const identity = account.label?.trim();
  return identity && ![name, provider, `${provider} account`].includes(identity)
    ? `${name} · ${identity}` : name;
}

export function primaryInstance(account) {
  const own = account?.instances?.filter(i => i.installed !== false && !i.shared);
  return own?.find(i => i.id === account.driver) || own?.[0] || null;
}

// What a goal can use: each account, then each profile shared by several accounts.
export function goalProfiles(accounts) {
  const shared = new Map(accounts.flatMap(a => a.instances).filter(i => i.shared).map(i => [i.id,i]));
  return [
    ...accounts.map(a => ({key:a.id,label:accountLabel(a,accounts),instance:primaryInstance(a),ids:a.instances.filter(i => !i.shared).map(i => i.id)})),
    ...[...shared.values()].map(i => ({key:i.id,label:i.name,instance:i.installed === false ? null : i,ids:[i.id]})),
  ];
}
// A goal uses one provider. A shared profile already covers its accounts, so it stands alone.
export function toggleProfile(accounts,selected,profile,checked) {
  if (!checked) return selected.filter(id => !profile.ids.includes(id));
  if (profile.instance.shared) return [profile.instance.id];
  const instance = id => accounts.flatMap(a => a.instances).find(i => i.id === id);
  return [...selected.filter(id => !profile.ids.includes(id) && instance(id)?.driver === profile.instance.driver && !instance(id).shared),profile.instance.id];
}

// Conversations of one profile: those T3 is running, and those a hook keeps waiting.
export function conversations(state,profile,managed = []) {
  const mine = id => profile.ids.includes(id);
  const held = (state.holds || []).filter(h => mine(h.instanceId)).map(h => ({...h,goal:(state.t3Threads || []).find(t => t.id === h.threadId)?.goal || null}));
  const running = (state.t3Threads || []).filter(t => t.busy && mine(t.instanceId) && !held.some(h => h.threadId === t.id))
    .map(t => ({threadId:t.id,title:t.title || 'Conversation',projectId:t.projectId,goal:t.goal || null,managed:managed.includes(t.id),pausing:(state.pauses || []).some(p => p.id === t.id)}));
  return {running,held};
}

export function accountLabel(account, accounts = []) {
  if (!account) return 'Account';
  const label = baseLabel(account);
  const generic = [providerName(account), account.driver, 'Claude'].includes(label);
  const duplicate = accounts.some(other => other.id !== account.id && baseLabel(other) === label);
  if (!generic && !duplicate) return label;
  const profile = primaryInstance(account)?.id || account.instances?.[0]?.id || account.id;
  return profile ? `${label} · ${profile}` : label;
}

const left = window => window ? Math.max(0,100 - window.usedPercent) : null;
// The accounts a T3 profile can use, and the one a shared profile is on now.
export function profileAccounts(state,ids) {
  const using = ids.map(id => state.profiles?.[id]?.using).find(Boolean);
  const shared = ids.some(id => state.profiles?.[id]);
  return state.accounts.filter(a => a.instances.some(i => ids.includes(i.id)))
    .map(a => ({account:a,name:accountLabel(a,state.accounts),session:left(a.session),weekly:left(a.weekly),inUse:shared && a.id === using,shared}));
}
// One sentence for what happens at the limits, the same on every page.
export function atLimit(state,ids,active = false) {
  const profile = ids.map(id => state.profiles?.[id]).find(Boolean);
  if (profile) return `At a limit, continues on the other account. When none has quota left, waits for ${profile.stay ? 'the account in use to start again' : 'the first account to start again'}.`;
  const on = active || profileAccounts(state,ids).some(a => a.account.policy.holdConversations);
  return on ? 'At a limit, waits for the reset, then continues.' : 'At a limit, the provider stops it: automatic pauses are off for this account.';
}
export const limitsText = policy => `${policy.sessionReserve}% of the 5-hour quota or ${policy.weeklyReserve}% of the weekly quota left`;
// T3 lists every conversation. A goal uses one that no other goal uses.
export function conversationChoices(state,item) {
  const groups = state.t3Projects.map(p => ({id:p.id,title:p.title,items:state.t3Threads.filter(t => t.projectId === p.id)
    .sort((a,b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))).map(t => ({...t,taken:!!t.goal && !item?.threadIds?.includes(t.id)}))}));
  return groups.filter(g => g.items.length);
}
