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
  const held = (state.holds || []).filter(h => mine(h.instanceId));
  const running = (state.t3Threads || []).filter(t => t.busy && mine(t.instanceId) && !held.some(h => h.threadId === t.id))
    .map(t => ({threadId:t.id,title:t.title || 'Conversation',projectId:t.projectId,managed:managed.includes(t.id),pausing:(state.pauses || []).some(p => p.id === t.id)}));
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
