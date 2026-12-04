/** Isolated live reader. No message database, background pull, or send RPC. */
import { liveIntervals } from './polyfills.js';
import { DurableObject } from 'cloudflare:workers';
import { makeWASocket, DisconnectReason, proto } from '@whiskeysockets/baileys';
import type { WASocket } from '@whiskeysockets/baileys';
import qrcode from 'qrcode-generator';
import { sqliteAuthState } from './auth-state.js';
import { makeScope, select, collect, matchEnvelope, type Scope, type Row } from './live-filter.js';
import { Vault } from './vault.js';
import type { AccountRecord } from './vault.js';
import type { Env } from './index.js';

type Phase = 'idle' | 'connecting' | 'qr' | 'syncing';
export interface SessionResult { reason: string; rows: Row[]; truncated: boolean; history: string; backlogDelivered: boolean }

const PAIR_MAX_MS = 10 * 60_000;
const PAIR_ABANDON_MS = 3 * 60_000;
const PULL_MAX_MS = 60_000;

const silent = () => {
  const l: any = {level:'silent',child:()=>l,trace(){},debug(){},info(){},warn(){},error(){},fatal(){}};
  return l;
};
const initSchema = (sql: SqlStorage) => {
  sql.exec(`CREATE TABLE IF NOT EXISTS account (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS auth (k TEXT PRIMARY KEY, data BLOB NOT NULL);`);
};
const LOCK_AFTER = 5;
const MAX_LOCK_MS = 60 * 60_000;
const b64 = (b: ArrayBuffer) => Buffer.from(b).toString('base64');

interface Unlocked { dek: string; vault: Vault; auth: ReturnType<typeof sqliteAuthState> }

export class WhatsAppStore extends DurableObject<Env> {
  private unlocked: Unlocked | null = null;
  private get auth() { return this.keyed().auth; }
  private keyed(): Unlocked {
    if (!this.unlocked) throw new Error('locked');
    return this.unlocked;
  }
  private session: Promise<SessionResult> | null = null;
  private phase: Phase = 'idle';
  private qr: string | null = null;
  private pairingCode: string | null = null;
  private lastPoll = 0;
  private pairingPending = false;
  private pairingDiagnostic = 'not-started';
  private closeCode: number | null = null;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Avoid issuing schema-write statements on every cold start. Once the free tier's
    // daily row-write allowance is exhausted, even harmless initialization can block
    // otherwise read-only MCP calls. Existing objects already have the schema.
    const ready = ctx.storage.sql
      .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'meta'`)
      .toArray()[0]?.n;
    if (!ready) initSchema(ctx.storage.sql);
  }

  // ---------- accounts and keys (no key needed) ----------

  /** The stored account, and how long a login must wait if there have been too many wrong passwords. */
  account(): { record: AccountRecord | null; retryAfter: number } {
    const sql = this.ctx.storage.sql;
    const row = sql.exec<{ v: string }>(`SELECT v FROM account WHERE k = 'record'`).toArray()[0];
    const until = Number(this.meta('locked_until') ?? 0);
    return { record: row ? JSON.parse(row.v) : null, retryAfter: Math.max(0, until - Date.now()) };
  }

  /** Create the account. False if there already is one, so two signups for the same login can't both win. */
  createAccount(record: AccountRecord, timezone: string): boolean {
    const sql = this.ctx.storage.sql;
    if (sql.exec(`SELECT 1 FROM account WHERE k = 'record'`).toArray().length) return false;
    sql.exec(`INSERT INTO account (k, v) VALUES ('record', ?)`, JSON.stringify(record));
    this.setMeta('tz', timezone);
    return true;
  }

  /** Slow down password guessing: five wrong passwords in a row, then longer and longer waits. */
  noteLogin(ok: boolean) {
    if (ok) { this.setMeta('fails', '0'); this.setMeta('locked_until', '0'); return; }
    const fails = Number(this.meta('fails') ?? 0) + 1;
    this.setMeta('fails', String(fails));
    if (fails >= LOCK_AFTER) this.setMeta('locked_until', String(Date.now() + Math.min(MAX_LOCK_MS, 30_000 * 2 ** (fails - LOCK_AFTER))));
  }

  /** Swap in a new password wrapping for the same key. */
  replaceAccount(record: AccountRecord) {
    this.ctx.storage.sql.exec(`UPDATE account SET v = ? WHERE k = 'record'`, JSON.stringify(record));
  }

  timezone(): string { return this.meta('tz') ?? 'UTC'; }
  /** Is a phone linked? Remembered in the clear because it is asked before there is a key. */
  isPaired(): boolean { return this.meta('paired') === '1'; }

  private meta(k: string): string | null {
    return this.ctx.storage.sql.exec<{ v: string }>(`SELECT v FROM meta WHERE k = ?`, k).toArray()[0]?.v ?? null;
  }
  private setMeta(k: string, v: string) {
    this.ctx.storage.sql.exec(`INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)`, k, v);
  }

  /**
   * Hand this object the user's data key (base64) for the rest of this request and the session it may start.
   * The first call after an upgrade from the plaintext release encrypts what was stored. A wrong key is refused.
   */
  unlock(dek: string) {
    if (this.unlocked?.dek === dek) return;
    const sql = this.ctx.storage.sql;
    const vault = Vault.fromBase64(dek);
    const canary = this.meta('canary');
    if (canary) {
      try { vault.open(Buffer.from(canary, 'base64'), 'canary'); } catch { throw new Error('wrong key'); }
    } else {
      this.setMeta('canary', b64(vault.seal('ok', 'canary')));
    }
    const auth = sqliteAuthState(sql, vault);
    this.unlocked = { dek, vault, auth };
  }


  // The isolated database has only account metadata and encrypted linked-device keys.
  // No chat, message, attachment or conversation tables are created.
  private sock: WASocket | null = null;
  private stateInfo() {
    return { paired: this.isPaired(), messages:0, chats:0, unnamed:0,
      rejected:null, full:false, limits:{messages:0,mb:0}, contact:null };
  }
  pairStatus() {
    this.lastPoll = Date.now();
    let qrSvg: string | null = null;
    if (this.qr) {
      try {
        const q=qrcode(0,'M'); q.addData(this.qr); q.make();
        qrSvg=q.createSvgTag({cellSize:6,margin:2,scalable:true});
      } catch { this.pairingDiagnostic='qr-render-failed'; }
    }
    return {...this.stateInfo(),phase:this.phase,running:Boolean(this.session || this.pairingPending),progress:null,qrSvg,pairingCode:this.pairingCode,diagnostic:this.pairingDiagnostic,closeCode:this.closeCode};
  }
  async startPairing() {
    this.lastPoll=Date.now();
    if (this.isPaired() || this.session || this.pairingPending) return;
    this.pairingPending=true;this.phase='connecting';this.pairingDiagnostic='queued';this.closeCode=null;
    // Start network I/O within the alarm's own request context, not a completed browser RPC.
    try { await this.ctx.storage.setAlarm(Date.now()+50); }
    catch { this.pairingPending=false;this.phase='idle';this.pairingDiagnostic='alarm-failed';throw new Error('pairing could not start'); }
  }
  async alarm() {
    if (!this.pairingPending || !this.unlocked || this.isPaired()) {this.pairingPending=false;return;}
    this.pairingPending=false;this.pairingDiagnostic='opening-socket';
    this.session=this.runSession({pairing:true,maxMs:PAIR_MAX_MS,idleMs:6000})
      .finally(()=>{this.session=null;});
    await this.session.catch(()=>{this.pairingDiagnostic='session-failed';});
  }
  async requestPairingCode(phone:string) {
    await this.startPairing();
    for(let i=0;i<100 && !this.qr && (this.session || this.pairingPending);i++) await new Promise(r=>setTimeout(r,250));
    if(!this.sock || !this.qr) throw new Error('handshake not ready');
    const digits=phone.replace(/\D/g,'');
    if(!/^\d{8,15}$/.test(digits)) throw new Error('invalid phone');
    this.pairingCode=await this.sock.requestPairingCode(digits);
    return this.pairingCode;
  }
  async logout() {
    if(this.session || this.pairingPending) throw new Error('session busy');
    // Only local credentials are removed; unlink the device on the phone as well.
    this.auth.clear();this.setMeta('paired','0');
  }
  async destroy() {
    if(this.session || this.pairingPending) throw new Error('session busy');
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.unlocked=null;
    initSchema(this.ctx.storage.sql);
  }
  linkInfo() {
    const tables=this.ctx.storage.sql.exec<{name:string}>("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").toArray().map(x=>x.name);
    return {...this.stateInfo(),sessionBusy:Boolean(this.session || this.pairingPending),tables,diagnostic:this.pairingDiagnostic,closeCode:this.closeCode};
  }
  debug() { return {phase:this.phase,paired:this.isPaired(),sessionBusy:Boolean(this.session || this.pairingPending),diagnostic:this.pairingDiagnostic,closeCode:this.closeCode}; }
  async readLive(input:{target:string;from:string;until:string;limit:number;history:boolean}) {
    if(!this.isPaired() || !this.auth.isPaired()) throw new Error('not paired');
    if(this.session || this.pairingPending) throw new Error('another request is running; retry later');
    const me=this.auth.state.creds.me as {id?:string;lid?:string}|undefined;
    const scope=makeScope(input.target,input.from,input.until,input.limit,me??{});
    // The scope exists for this RPC only. No global buffer and no stale-cache fallback.
    this.session=this.runSession({pairing:false,maxMs:PULL_MAX_MS,idleMs:5000,scope,history:input.history})
      .finally(()=>{this.session=null;});
    return await this.session;
  }
  private runSession(opts:{pairing:boolean;maxMs:number;idleMs:number;scope?:Scope;history?:boolean}):Promise<SessionResult> {
    const started=Date.now(), intervalsBefore=new Set(liveIntervals);
    this.phase='connecting';this.qr=null;this.pairingCode=null;
    return new Promise(resolve=>{
      let done=false, opened=false, backlogDelivered=false, lastActivity=Date.now(), restarts=0;
      let everQr=false; let reconnectTimer:ReturnType<typeof setTimeout>|undefined;
      let saveTail=Promise.resolve();
      let truncated=false, historyState=opts.history?'no-anchor':'not-requested';
      let anchor:any=null, historyStarted=0;
      const rows=new Map<string,Row>();
      let detach:(()=>void)|undefined;
      const finish=(reason:string)=>{
        if(done)return;
        done=true;clearInterval(timer);if(reconnectTimer)clearTimeout(reconnectTimer);
        if(opts.pairing){this.pairingDiagnostic=reason;if(!this.isPaired()){try{this.auth.clear();}catch{this.pairingDiagnostic='credential-reset-failed';}}}
        try{detach?.();}catch{}
        try{this.sock?.end(undefined);}catch{}
        this.sock=null;this.phase='idle';this.qr=null;this.pairingCode=null;
        for(const id of [...liveIntervals]) if(!intervalsBefore.has(id))clearInterval(id);
        const result=[...rows.values()].sort((a,b)=>a.ts-b.ts);
        rows.clear();anchor=null;
        resolve({reason,rows:result,truncated,history:historyState,backlogDelivered});
      };
      const accept=(messages:any[],historical:boolean)=>{
        if(!opts.scope || done)return;
        for(const m of messages){
          const e=matchEnvelope(m,opts.scope);
          if(!e)continue;
          const row=select(m,opts.scope);
          if(row && !collect(rows,row,opts.scope))truncated=true;
          if(!historical && opts.history && (!anchor || e.ts<anchor.ts)){
            // Hold only the scoped message key and time, never the raw message.
            anchor={key:{remoteJid:m.key.remoteJid,fromMe:m.key.fromMe,id:m.key.id},ts:e.ts,rawTs:m.messageTimestamp};
          }
        }
      };
      const connect=()=>{
        if(done)return;
        try{
          const sock=makeWASocket({
            auth:this.auth.state,logger:silent(),syncFullHistory:false,
            shouldSyncHistoryMessage:(n)=>Boolean(!opts.pairing && opts.history && n.syncType===proto.HistorySync.HistorySyncType.ON_DEMAND),
            markOnlineOnConnect:false,generateHighQualityLinkPreview:false,getMessage:async()=>undefined,
          });
          this.sock=sock;
          // QR and connection events must be handled immediately, independent of history buffering.
          const connection=(u:any)=>{
            if(done || this.sock!==sock)return;
            if(u.qr){this.qr=u.qr;this.phase='qr';everQr=true;this.pairingDiagnostic='qr-ready';}
            if(u.receivedPendingNotifications){backlogDelivered=true;lastActivity=Date.now();}
            if(u.connection==='open'){
              opened=true;this.qr=null;this.phase='syncing';lastActivity=Date.now();
              if(opts.pairing)this.pairingDiagnostic='socket-open';
              // requestPairingCode sets creds.me before actual pairing; only an open connection confirms pairing.
              void saveTail.then(async()=>{if(done || this.sock!==sock)return;await this.auth.saveCreds();if(this.auth.isPaired() && !this.isPaired())this.setMeta('paired','1');}).catch(()=>finish('credential-save-failed'));
            }
            if(u.connection==='close'){
              const raw=u.lastDisconnect?.error?.output?.statusCode;
              const code=typeof raw==='number' && Number.isInteger(raw) && raw>=100 && raw<=599?raw:null;
              if(opts.pairing){this.closeCode=code;this.pairingDiagnostic='socket-closed';}
              this.qr=null;opened=false;backlogDelivered=false;
              if(code===DisconnectReason.loggedOut){try{this.auth.clear();this.setMeta('paired','0');}catch{}finish('logged-out');return;}
              if(code===DisconnectReason.connectionReplaced){finish('replaced');return;}
              if(code===403 || code===405 || code===429 || restarts++>=2){finish('closed');return;}
              try{detach?.();}catch{}
              this.sock=null;this.phase='connecting';
              reconnectTimer=setTimeout(()=>{void saveTail.then(connect).catch(()=>finish('credential-save-failed'));},1500);
            }
          };
          const creds=()=>{if(done || this.sock!==sock)return;saveTail=saveTail.then(()=>this.auth.saveCreds());void saveTail.catch(()=>finish('credential-save-failed'));};
          sock.ev.on('connection.update',connection);
          sock.ev.on('creds.update',creds);
          const unprocess=sock.ev.process(async ev=>{
            if(done || this.sock!==sock)return;
            try{
              if(ev['messages.upsert']){
                lastActivity=Date.now();
                // During pairing, accept() is never called. During reading, reject out-of-scope envelopes before inspecting text.
                if(!opts.pairing)accept(ev['messages.upsert'].messages,false);
              }
              if(ev['messaging-history.set']){
                const h=ev['messaging-history.set'];
                lastActivity=Date.now();
                if(!opts.pairing && historyStarted && h.syncType===proto.HistorySync.HistorySyncType.ON_DEMAND){
                  historyState='response-received-partial';
                  accept(h.messages??[],true);
                }
              }
            }catch{finish('handler-error');}
          });
          detach=()=>{if(typeof unprocess==='function')unprocess();sock.ev.off('connection.update',connection);sock.ev.off('creds.update',creds);};
        }catch{finish('connect-error');}
      };
      const timer=setInterval(()=>{
        if(done)return;
        const now=Date.now();
        if(now-started>opts.maxMs){if(historyState==='requested')historyState='no-response';finish('timeout');return;}
        if(opts.pairing && !this.isPaired() && !everQr && now-started>45000){finish('qr-timeout');return;}
        if(opts.pairing && !this.isPaired() && now-this.lastPoll>PAIR_ABANDON_MS){finish('abandoned');return;}
        if(!this.isPaired() || !opened)return;
        if(opts.pairing){
          if(now-lastActivity>opts.idleMs)finish('pair-complete');
          return;
        }
        if(!backlogDelivered || now-lastActivity<=opts.idleMs)return;
        if(opts.history && anchor && !historyStarted){
          historyStarted=now;historyState='requested';
          // Protocol history request (not a user-visible chat message).
          void this.sock?.fetchMessageHistory(50,anchor.key,anchor.rawTs).catch(()=>{if(!done)historyState='request-failed';});
          return;
        }
        if(historyState==='requested' && now-historyStarted<15000)return;
        if(historyState==='requested')historyState='no-response';
        finish('backlog-complete');
      },1000);
      connect();
    });
  }
}
