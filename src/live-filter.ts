/** Request-local filter; no storage, logs, network or message body access before scope checks. */
export type Scope = { jids: string[]; from: number; until: number; limit: number };
export type Row = { id: string; ts: number; fromMe: boolean; kind: string; text?: string; truncated?: boolean };
export function jid(s: unknown): string {
  if (typeof s !== 'string') return '';
  const m = /^(\d+)(?::\d+)?@(s\.whatsapp\.net|lid)$/.exec(s);
  return m ? m[1] + '@' + m[2] : '';
}
export function makeScope(target: string, from: string, until: string, limit: number, me: {id?: string; lid?: string}): Scope {
  const a = Date.parse(from), b = Date.parse(until);
  if (!/T.*(?:Z|[+-]\d\d:\d\d)$/.test(from) || !/T.*(?:Z|[+-]\d\d:\d\d)$/.test(until) ||
    !Number.isFinite(a) || !Number.isFinite(b) || a >= b || b-a > 31*86400000 ||
    !Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('invalid bounded interval or limit');
  const ids = target === 'self' ? [jid(me.id), jid(me.lid)] :
    [jid(/^\+\d{8,15}$/.test(target) ? target.slice(1)+'@s.whatsapp.net' : target)];
  const jids = [...new Set(ids.filter(Boolean))];
  if (!jids.length) throw new Error('use self, exact E.164 number or exact private JID');
  return { jids, from: a, until: b, limit };
}
export function matchEnvelope(m: any, s: Scope): {id:string; ts:number; fromMe:boolean} | null {
  const k=m?.key;
  const primary=jid(k?.remoteJid);
  if (!primary || ![primary,jid(k?.remoteJidAlt)].some(x=>x && s.jids.includes(x))) return null;
  const ts=Number(m.messageTimestamp)*1000;
  if (!Number.isFinite(ts) || ts < s.from || ts >= s.until || typeof k.id !== 'string' || !k.id) return null;
  return {id:k.id,ts,fromMe:k.fromMe===true};
}
export function select(m: any, s: Scope): Row | null {
  const e=matchEnvelope(m,s);
  if (!e) return null;
  const v=m.message;
  // Never unwrap view-once or ephemeral media; no download in this version.
  if (!v || typeof v !== 'object') return null;
  const body=typeof v.conversation==='string' ? v.conversation : v.extendedTextMessage?.text;
  if (typeof body === 'string') return {...e,kind:'text',text:body.slice(0,12000),...(body.length>12000?{truncated:true}:{})};
  for (const [field,kind] of [['audioMessage','audio'],['documentMessage','document'],['imageMessage','image'],['videoMessage','video']]) {
    if (v[field]) return {...e,kind:kind+'-not-downloaded'};
  }
  return null;
}
export function collect(rows: Map<string,Row>, row:Row, scope:Scope): boolean {
  if (rows.has(row.id)) return true;
  if (rows.size>=scope.limit || [...rows.values()].reduce((n,x)=>n+(x.text?.length??0),0)+(row.text?.length??0)>100000) return false;
  rows.set(row.id,row);return true;
}
