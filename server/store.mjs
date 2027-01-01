import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

export class Store {
  constructor(path) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS records(kind TEXT NOT NULL,id TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(kind,id));
      CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY AUTOINCREMENT,at TEXT NOT NULL,level TEXT NOT NULL,kind TEXT NOT NULL,message TEXT NOT NULL,data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS samples(id INTEGER PRIMARY KEY AUTOINCREMENT,account TEXT NOT NULL,at TEXT NOT NULL,session REAL,weekly REAL,epoch TEXT);
      CREATE INDEX IF NOT EXISTS samples_account_at ON samples(account,at);
      CREATE TABLE IF NOT EXISTS usage(thread TEXT NOT NULL,account TEXT NOT NULL,hour TEXT NOT NULL,weekly REAL NOT NULL,worked INTEGER NOT NULL,held INTEGER NOT NULL,PRIMARY KEY(hour,thread,account));`);
  }
  get(kind, id) { const row = this.db.prepare('SELECT data FROM records WHERE kind=? AND id=?').get(kind,id); return row ? JSON.parse(row.data) : null; }
  list(kind) { return this.db.prepare('SELECT data FROM records WHERE kind=? ORDER BY rowid').all(kind).map((r)=>JSON.parse(r.data)); }
  put(kind, data) { this.db.prepare('INSERT INTO records(kind,id,data) VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data').run(kind,data.id,JSON.stringify(data)); return data; }
  remove(kind,id) { this.db.prepare('DELETE FROM records WHERE kind=? AND id=?').run(kind,id); }
  transaction(fn) { this.db.exec('BEGIN IMMEDIATE'); try { const r=fn();this.db.exec('COMMIT');return r; } catch(e){this.db.exec('ROLLBACK');throw e;} }
  // T3 is the account catalog: forget identities it no longer reports.
  keep(kind,ids) { const known=new Set(ids);for(const r of this.list(kind))if(!known.has(r.id))this.remove(kind,r.id); }
  log(kind,message,data={},level='info') { this.db.prepare('INSERT INTO events(at,level,kind,message,data) VALUES(?,?,?,?,?)').run(new Date().toISOString(),level,kind,message,JSON.stringify(data)); this.db.prepare('DELETE FROM events WHERE id < (SELECT COALESCE(MAX(id),0)-3000 FROM events)').run(); }
  events(limit=100) { return this.db.prepare('SELECT * FROM events ORDER BY id DESC LIMIT ?').all(limit).map(r=>({...r,data:JSON.parse(r.data)})); }
  sample(account) { this.db.prepare('INSERT INTO samples(account,at,session,weekly,epoch) VALUES(?,?,?,?,?)').run(account.id,account.checkedAt,account.session?.usedPercent??null,account.weekly?.usedPercent??null,account.weekly?.resetsAt??null); this.db.prepare("DELETE FROM samples WHERE at < datetime('now','-30 days')").run(); }
  // The last reading of every ten minutes, over the last day.
  history(id) { return this.db.prepare('SELECT at,COALESCE(session,weekly) AS used FROM samples WHERE id IN (SELECT MAX(id) FROM samples WHERE account=? AND at>=? GROUP BY substr(at,1,15)) ORDER BY at').all(id,new Date(Date.now()-86400000).toISOString()); }
  // The last weekly reading of every hour, over ten days.
  weekHistory(id) { return this.db.prepare('SELECT at,weekly AS used FROM samples WHERE id IN (SELECT MAX(id) FROM samples WHERE account=? AND at>=? AND weekly IS NOT NULL GROUP BY substr(at,1,13)) ORDER BY at').all(id,new Date(Date.now()-10*86400000).toISOString()); }
  samples(id) { return this.db.prepare('SELECT at,weekly,epoch FROM samples WHERE account=? AND weekly IS NOT NULL ORDER BY at').all(id); }
  // Weekly quota in points, work and holds in milliseconds. An empty thread is unknown work.
  addUsage({thread,account,hour,weekly=0,worked=0,held=0}) { this.db.prepare('INSERT INTO usage VALUES(?,?,?,?,?,?) ON CONFLICT(hour,thread,account) DO UPDATE SET weekly=weekly+excluded.weekly,worked=worked+excluded.worked,held=held+excluded.held').run(thread,account,hour,weekly,worked,held); }
  usage(from='') { return this.db.prepare('SELECT hour,thread,account,weekly,worked,held FROM usage WHERE hour>=? ORDER BY hour').all(from); }
  usageTotals() { return this.db.prepare("SELECT thread,account,SUM(weekly) AS weekly,SUM(worked) AS worked,SUM(held) AS held FROM usage WHERE thread<>'' GROUP BY thread,account").all(); }
  settings() { return this.get('settings','global') || {id:'global',mode:'observe',pollSeconds:60,updatedAt:new Date().toISOString()}; }
  close(){this.db.close();}
}
export const makeId = () => randomUUID();
