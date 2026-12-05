/* ================= Account e sincronizzazione =================
   Facoltativa: senza account l'app funziona come sempre, con i dati solo sul telefono.
   Con l'account (Google oppure email e password) gli stessi dati sono su tutti i dispositivi.

   Come funziona
   - Il servizio online è Firebase (di Google), creato a nome del titolare: vedi GUIDA-ACCOUNT.md.
     Le sue impostazioni stanno in firebase-config.js. Se mancano, la sezione Account non compare.
   - Ogni scheda (lavoro, preventivo, bolla, fattura, materiale, movimento, nota "Da ordinare")
     è un documento online: users/<utente>/items/<tipo>~<id>. L'intestazione documenti e le
     impostazioni dei promemoria sono il documento "settings~main". Le foto allegate stanno in
     users/<utente>/att/<id>_<n>, divise in pezzi.
   - L'app continua a salvare tutto sul telefono come prima. Dopo ogni salvataggio confronta le
     schede con l'ultima versione inviata (un'impronta per scheda) e manda solo quelle cambiate.
     Senza rete le modifiche restano in attesa e partono appena torna la connessione, anche se
     nel frattempo l'app è stata chiusa (al riavvio il confronto le ritrova).
   - Le modifiche fatte sugli altri dispositivi arrivano da sole (ascolto in tempo reale).
     Se la stessa scheda è stata cambiata anche qui e non ancora inviata, vince quella di qui,
     che viene inviata subito dopo: in pratica vince l'ultima modifica.
   - Una scheda eliminata diventa un "segnaposto eliminato" online, così sparisce anche altrove.
   - Al primo accesso, se telefono e account hanno dati diversi, l'app chiede cosa fare.
     Prima salva da sola una copia dei dati del telefono (ripristinabile dalla sezione Account). */

const SYNC_COLLS = ['jobs', 'quotes', 'todo', 'bolle', 'fatture', 'materials', 'moves'];
const SY = {
  st: null,        // stato salvato sul telefono: { uid, email, h: {docId: impronta}, ts: {s,n}, att: {id:1} }
  user: null, auth: null, fs: null, ready: null, unsub: null,
  busy: false, dirty: false, timer: null, linking: false, status: 'off', err: '', lastOk: 0, pending: 0,
  backupAt: 0, pendingRender: false
};
const syncConfigured = () => !!(window.FB_CONFIG && window.FB_CONFIG.apiKey);
const syncOn = () => !!(SY.st && SY.st.uid);

/* Impronta veloce di un testo (per capire se una scheda è cambiata) */
function syHash(s) {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); h1 = Math.imul(h1 ^ c, 2654435761); h2 = Math.imul(h2 ^ c, 1597334677); }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(36) + (h1 >>> 0).toString(36);
}
const syMemo = new WeakMap(); // scheda → { j, h }: ricalcola l'impronta solo se la scheda è cambiata
function syRecHash(r) {
  const j = JSON.stringify(r), m = syMemo.get(r);
  if (m && m.j === j) return m;
  const v = { j, h: syHash(j) }; syMemo.set(r, v); return v;
}
/* Impostazioni condivise: intestazione documenti (con le firme dei tecnici) e promemoria.
   Restano solo su questo dispositivo: data dell'ultimo backup, avvisi già visti, ecc. */
function sySettings() {
  const s = db.settings, n = s.notif ? Object.assign({}, s.notif) : null;
  if (n) { delete n.seen; delete n.shown; }
  return { biz: s.biz || null, notif: n };
}
function syApplySettings(o) {
  if (o.biz) { const b = db.settings.biz || (db.settings.biz = {}); Object.keys(b).forEach(k => delete b[k]); Object.assign(b, o.biz); }
  if (o.notif) {
    const n = db.settings.notif || (db.settings.notif = {}), seen = n.seen, shown = n.shown;
    Object.keys(n).forEach(k => delete n[k]); Object.assign(n, o.notif);
    if (seen) n.seen = seen; if (shown) n.shown = shown;
  }
}
/* Tutte le schede del telefono: docId → { j, h } */
function syLocal() {
  const m = new Map();
  for (const c of SYNC_COLLS) for (const r of db[c] || []) {
    if (!r || typeof r !== 'object') continue;
    if (!r.id) r.id = uid();
    m.set(c + '~' + r.id, syRecHash(r));
  }
  const j = JSON.stringify(sySettings());
  m.set('settings~main', { j, h: syHash(j) });
  return m;
}
const syTsGt = (a, b) => !b || a.seconds > b.s || (a.seconds === b.s && a.nanoseconds > b.n);
const syItems = () => SY.fs.collection('users').doc(SY.st.uid).collection('items');
const syAttCol = () => SY.fs.collection('users').doc(SY.st.uid).collection('att');

/* ---------- Stato salvato sul telefono ---------- */
let syStTimer = null;
function sySaveState(now) {
  clearTimeout(syStTimer);
  const go = () => SY.st ? idbSet('sync', JSON.stringify(SY.st)).catch(() => {}) : idbDel('sync').catch(() => {});
  if (now) return go();
  syStTimer = setTimeout(go, 400);
}

/* ---------- Caricamento di Firebase (solo quando serve) ---------- */
function syScript(src) {
  return new Promise((res, rej) => { const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = () => rej(new Error('script')); document.head.appendChild(s); });
}
function syInit() {
  if (SY.ready) return SY.ready;
  SY.ready = (async () => {
    if (!window.firebase) {
      await syScript('vendor/firebase-app-compat.js');
      await syScript('vendor/firebase-auth-compat.js');
      await syScript('vendor/firebase-firestore-compat.js');
    }
    const app = firebase.apps.length ? firebase.app() : firebase.initializeApp(window.FB_CONFIG);
    SY.auth = app.auth(); SY.fs = app.firestore();
    SY.auth.languageCode = 'it';
    if (window.FB_EMU) { SY.auth.useEmulator('http://127.0.0.1:9099', { disableWarnings: true }); SY.fs.useEmulator('127.0.0.1', 8085); }
    SY.auth.onAuthStateChanged(u => syOnUser(u));
    SY.auth.getRedirectResult().catch(e => syLoginError(e));
  })();
  SY.ready.catch(() => { SY.ready = null; });
  return SY.ready;
}

/* ---------- Accesso / uscita ---------- */
async function syOnUser(u) {
  SY.user = u || null;
  if (!u) { syUnlisten(); if (syncOn()) syStatus('signedout'); else syStatus('off'); return; }
  closeSyEmail();
  if (SY.st && SY.st.uid === u.uid) { syStatus('ok'); syListen(); sySchedule(300); return; }
  if (SY.st && SY.st.uid !== u.uid) { SY.st = null; await sySaveState(true); } // un account diverso da prima
  await syLink(u);
}
const SY_ERR = {
  'auth/invalid-credential': 'Email o password sbagliate.', 'auth/wrong-password': 'Password sbagliata.', 'auth/user-not-found': 'Non esiste un account con questa email: tocca "Crea un nuovo account".',
  'auth/invalid-login-credentials': 'Email o password sbagliate.', 'auth/email-already-in-use': 'Esiste già un account con questa email: tocca "Entra".',
  'auth/weak-password': 'La password deve avere almeno 6 caratteri.', 'auth/invalid-email': 'L\'email non è scritta bene.', 'auth/missing-password': 'Scrivi la password.',
  'auth/network-request-failed': 'Manca la connessione a internet. Riprova quando c\'è campo.', 'auth/too-many-requests': 'Troppi tentativi: aspetta qualche minuto e riprova.',
  'auth/unauthorized-domain': 'Questo indirizzo dell\'app non è autorizzato nel servizio Firebase (vedi la guida, passo "Domini autorizzati").',
  'auth/operation-not-allowed': 'Questo tipo di accesso non è attivo nel servizio Firebase (vedi la guida, passo "Accesso").',
  'auth/user-disabled': 'Questo account è stato disattivato.', 'auth/admin-restricted-operation': 'La creazione di nuovi account è disattivata.',
  'permission-denied': 'Il servizio online ha rifiutato i dati: controlla le regole di sicurezza (vedi la guida).',
  'unavailable': 'Il servizio online non risponde: riprova quando c\'è campo.'
};
const syErr = e => SY_ERR[e && e.code] || SY_ERR[(e && e.code || '').replace('firestore/', '')] || ('Errore: ' + ((e && (e.code || e.message)) || e));
function syLoginError(e) {
  if (!e || ['auth/popup-closed-by-user', 'auth/cancelled-popup-request', 'auth/user-cancelled'].includes(e.code)) return;
  alert(syErr(e));
}
async function syGoogle() {
  if (!SY.auth) { try { await syInit(); } catch (e) { alert(SY_ERR['auth/network-request-failed']); return; } }
  const p = new firebase.auth.GoogleAuthProvider(); p.setCustomParameters({ prompt: 'select_account' });
  try { await SY.auth.signInWithPopup(p); }
  catch (e) {
    // Alcuni iPhone non aprono la finestra di Google dall'app sulla schermata Home: si prova con il reindirizzamento
    if (['auth/popup-blocked', 'auth/operation-not-supported-in-this-environment', 'auth/web-storage-unsupported'].includes(e.code)) {
      try { await SY.auth.signInWithRedirect(p); } catch (e2) { syLoginError(e2); }
    } else syLoginError(e);
  }
}
const closeSyEmail = () => { const el = document.querySelector('.sy-email'); if (el) { el.remove(); document.body.style.overflow = ''; } };
function syEmailForm() {
  syInit().catch(() => {});
  const el = document.createElement('div');
  el.className = 'sheet-wrap sy-email';
  el.innerHTML = `<div class="sheet" role="dialog" aria-label="Accedi con email">
    <div class="sheet-head"><span></span><strong>Accedi con email</strong><button type="button" class="link bold" data-x>Chiudi</button></div>
    <form class="sheet-body" onsubmit="return false">
      <p class="small muted" style="margin:0 0 12px">La prima volta tocca <b>Crea un nuovo account</b>. Sugli altri dispositivi usa la stessa email e password e tocca <b>Entra</b>.</p>
      <label>Email<input name="email" type="email" inputmode="email" autocomplete="username" autocapitalize="off" spellcheck="false"></label>
      <label>Password<input name="pw" type="password" autocomplete="current-password" placeholder="Almeno 6 caratteri"></label>
      <div class="small out" data-err style="margin:-4px 0 10px"></div>
      <button type="button" class="btn solid full" data-in>Entra</button>
      <button type="button" class="btn full" data-new style="margin-top:8px">Crea un nuovo account</button>
      <button type="button" class="link small" data-reset style="display:block;margin:14px auto 0">Ho dimenticato la password</button>
    </form></div>`;
  document.body.appendChild(el); document.body.style.overflow = 'hidden';
  const f = el.querySelector('form'), err = el.querySelector('[data-err]');
  const vals = () => ({ email: f.email.value.trim(), pw: f.pw.value });
  const run = async (fn, btn) => {
    err.textContent = ''; const v = vals();
    if (!v.email) { err.textContent = 'Scrivi l\'email.'; return; }
    btn.disabled = true;
    try { await syInit(); await fn(v); } catch (e) { err.textContent = syErr(e); } finally { btn.disabled = false; }
  };
  el.querySelector('[data-x]').onclick = closeSyEmail;
  el.addEventListener('click', e => { if (e.target === el) closeSyEmail(); });
  el.querySelector('[data-in]').onclick = e => run(v => SY.auth.signInWithEmailAndPassword(v.email, v.pw), e.currentTarget);
  el.querySelector('[data-new]').onclick = e => run(v => {
    if (v.pw.length < 6) throw { code: 'auth/weak-password' };
    return SY.auth.createUserWithEmailAndPassword(v.email, v.pw);
  }, e.currentTarget);
  el.querySelector('[data-reset]').onclick = e => run(async v => {
    await SY.auth.sendPasswordResetEmail(v.email);
    err.textContent = ''; alert(`Ti abbiamo mandato un'email a ${v.email} per scegliere una nuova password. Controlla anche nella posta indesiderata.`);
  }, e.currentTarget);
}
async function syLogout() {
  const n = SY.user ? syChanges().length : 0;
  const msg = (n ? `ATTENZIONE: ${n} modific${n === 1 ? 'a non è ancora stata inviata' : 'he non sono ancora state inviate'} (manca la rete): se esci ora non arriveranno sugli altri dispositivi.\n\n` : '')
    + 'I dati restano su questo dispositivo ma smettono di sincronizzarsi con gli altri.';
  if (!(await askConfirm('Uscire dall\'account?', msg, 'Esci dall\'account', 'Annulla'))) return;
  syUnlisten(); SY.st = null; await sySaveState(true);
  try { if (SY.auth) await SY.auth.signOut(); } catch (e) {}
  syStatus('off'); render(); toast('Sei uscito dall\'account');
}

/* ---------- Primo collegamento di questo dispositivo all'account ---------- */
function syAskMode(nLoc, nRem) {
  return new Promise(resolve => {
    const el = document.createElement('div');
    el.className = 'ask-wrap';
    el.innerHTML = `<div class="ask" role="alertdialog" aria-label="Dati diversi">
      <div class="ask-icon q">?</div><h2>Su questo dispositivo e nell'account ci sono dati diversi</h2>
      <p>Qui: <b>${nLoc}</b> sched${nLoc === 1 ? 'a' : 'e'} · Nell'account: <b>${nRem}</b> sched${nRem === 1 ? 'a' : 'e'}<br>(lavori, preventivi, bolle, fatture, materiali, movimenti, note)</p>
      <p class="small">Ho già salvato una copia di sicurezza dei dati di questo dispositivo.</p>
      <button type="button" class="btn solid full" data-m="merge">Unisci i dati</button>
      <div class="small muted" style="margin:2px 0 10px">Tiene tutto, sia di qui sia dell'account.</div>
      <button type="button" class="btn full" data-m="account">Tieni quelli dell'account</button>
      <div class="small muted" style="margin:2px 0 10px">I dati di questo dispositivo vengono sostituiti.</div>
      <button type="button" class="btn full" data-m="phone">Tieni quelli di questo dispositivo</button>
      <div class="small muted" style="margin:2px 0 10px">L'account (e gli altri dispositivi) diventano uguali a questo.</div>
      <button type="button" class="btn danger full" data-m="">Annulla, non entrare</button></div>`;
    document.body.appendChild(el);
    el.querySelectorAll('[data-m]').forEach(b => b.onclick = async () => {
      const m = b.dataset.m;
      if (m === 'phone' && !(await askConfirm('Sostituire i dati dell\'account?', 'Le schede che sono solo nell\'account verranno eliminate anche dagli altri dispositivi.', 'Sì, tieni quelli di qui', 'Torna indietro'))) return;
      if (m === 'account' && !(await askConfirm('Sostituire i dati di questo dispositivo?', 'Le schede che sono solo qui verranno tolte. Resta comunque la copia di sicurezza, ripristinabile da Riepilogo → Account.', 'Sì, tieni quelli dell\'account', 'Torna indietro'))) return;
      el.remove(); resolve(m);
    });
  });
}
async function syLink(u) {
  SY.linking = true; syStatus('linking');
  const st = { uid: u.uid, email: u.email || '', h: {}, ts: null, att: {} };
  try {
    if (!dbReady) await new Promise(r => { const w = () => dbReady ? r() : setTimeout(w, 200); w(); });
    flushSave();
    // Copia di sicurezza dei dati di questo dispositivo, prima di qualsiasi scelta
    SY.backupAt = Date.now();
    await idbSet('presync', JSON.stringify({ at: SY.backupAt, email: st.email, data: db }));
    SY.st = st; // serve a syItems()
    const snap = await syItems().get({ source: 'server' });
    const rem = new Map();
    snap.forEach(d => { const x = d.data(); if (x.ts && syTsGt(x.ts, st.ts)) st.ts = { s: x.ts.seconds, n: x.ts.nanoseconds }; if (!x.del) rem.set(d.id, x.j); });
    rem.forEach((j, k) => { st.h[k] = syHash(j); });
    const loc = syLocal();
    const nRem = [...rem.keys()].filter(k => !k.startsWith('settings~')).length, nLoc = loc.size - 1;
    let mode;
    if (!nRem) mode = 'phone';
    else if (!nLoc) mode = 'account';
    else {
      const same = nRem === nLoc && [...loc].every(([k, v]) => k.startsWith('settings~') || st.h[k] === v.h);
      mode = same ? 'merge' : await syAskMode(nLoc, nRem);
    }
    if (!mode) { SY.st = null; SY.linking = false; try { await SY.auth.signOut(); } catch (e) {} syStatus('off'); render(); return; }
    const recs = c => [...rem].filter(([k]) => k.startsWith(c + '~')).map(([, j]) => JSON.parse(j));
    if (mode === 'account') {
      for (const c of SYNC_COLLS) db[c] = recs(c);
      if (rem.has('settings~main')) syApplySettings(JSON.parse(rem.get('settings~main')));
    } else if (mode === 'merge') {
      for (const c of SYNC_COLLS) { const have = new Set((db[c] || []).map(r => r.id)); recs(c).forEach(r => { if (!have.has(r.id)) db[c].push(r); }); }
      // impostazioni: se qui l'intestazione è vuota prende quella dell'account
      if (rem.has('settings~main') && !(db.settings.biz && (db.settings.biz.piva || db.settings.biz.name))) syApplySettings(JSON.parse(rem.get('settings~main')));
    }
    // 'phone': si tengono le schede di qui; l'invio successivo aggiorna l'account ed elimina quelle in più
    if (!nRem) st.h = {};
    SY.linking = false;
    await sySaveState(true);
    save(); render();
    toast('Collegato all\'account ✓');
    syListen();
    await syPush();
    syPullMissingAtt();
  } catch (e) {
    SY.linking = false; SY.st = null; await sySaveState(true);
    syStatus('off');
    try { await SY.auth.signOut(); } catch (e2) {}
    alert('Non sono riuscito a collegarmi all\'account. ' + syErr(e) + '\nI dati di questo dispositivo non sono stati toccati.');
    render();
  }
}

/* ---------- Invio delle modifiche ---------- */
function syChanges() {
  const loc = syLocal(), h = SY.st.h, ops = [];
  loc.forEach((v, k) => { if (h[k] !== v.h) ops.push([k, v]); });
  Object.keys(h).forEach(k => { if (!loc.has(k)) ops.push([k, null]); });
  return ops;
}
function sySchedule(ms) {
  if (!SY.user || !syncOn() || SY.linking) return;
  clearTimeout(SY.timer); SY.timer = setTimeout(syPush, ms);
}
function syncAfterSave() { if (syncOn() && SY.user) sySchedule(2500); }
async function syPush() {
  clearTimeout(SY.timer);
  if (!SY.user || !syncOn() || SY.linking || !dbReady) return;
  if (SY.busy) { SY.dirty = true; return; }
  SY.busy = true; SY.dirty = false;
  const st = SY.st;
  try {
    await syPushAtt();
    const ops = syChanges(), TS = firebase.firestore.FieldValue.serverTimestamp(), col = syItems();
    SY.pending = ops.length;
    if (ops.length) syStatus('sending');
    for (let i = 0; i < ops.length; i += 300) {
      const part = ops.slice(i, i + 300), b = SY.fs.batch();
      part.forEach(([k, v]) => {
        if (v && v.j.length > 1000000) return; // troppo grande per un documento (non succede con schede normali)
        b.set(col.doc(k), v ? { j: v.j, ts: TS, del: false } : { j: '', ts: TS, del: true });
      });
      await b.commit();
      if (SY.st !== st) return; // nel frattempo è uscito dall'account
      part.forEach(([k, v]) => { if (v) st.h[k] = v.h; else delete st.h[k]; });
      SY.pending = Math.max(0, SY.pending - part.length);
      sySaveState();
    }
    SY.lastOk = Date.now(); SY.err = ''; syStatus('ok');
  } catch (e) {
    SY.err = syErr(e); syStatus('error');
    SY.dirty = true; // riprova fra un po'
    clearTimeout(SY.timer); SY.timer = setTimeout(syPush, 30000);
  } finally {
    SY.busy = false;
    if (SY.dirty && SY.st === st) sySchedule(1000);
  }
}
/* Foto allegate alle fatture: divise in pezzi da ~700 KB (un documento online non può superare 1 MB) */
const SY_CHUNK = 700000;
async function syPushAtt() {
  const st = SY.st; st.att = st.att || {};
  for (const f of db.fatture || []) for (const a of f.att || []) {
    if (!a.id || st.att[a.id]) continue;
    let d = null; try { d = await idbGet('att:' + a.id); } catch (e) {}
    if (!d) continue;
    const n = Math.ceil(d.length / SY_CHUNK), b = SY.fs.batch(), col = syAttCol();
    for (let i = 0; i < n; i++) b.set(col.doc(a.id + '_' + i), { d: d.slice(i * SY_CHUNK, (i + 1) * SY_CHUNK), n, i });
    await b.commit();
    if (SY.st !== st) return;
    st.att[a.id] = 1; sySaveState();
  }
}
async function syPullAtt(ids) {
  const st = SY.st; let got = 0;
  for (const id of ids) {
    try {
      if (await idbGet('att:' + id)) { st.att[id] = 1; continue; }
      const col = syAttCol(), d0 = await col.doc(id + '_0').get();
      if (!d0.exists) continue;
      let s = d0.data().d; const n = d0.data().n || 1;
      for (let i = 1; i < n; i++) s += (await col.doc(id + '_' + i).get()).data().d;
      await idbSet('att:' + id, s);
      if (SY.st !== st) return;
      st.att[id] = 1; got++;
    } catch (e) {}
  }
  if (got) sySaveState();
}
function syPullMissingAtt() {
  if (!syncOn()) return;
  const ids = []; for (const f of db.fatture || []) for (const a of f.att || []) if (a.id && !SY.st.att[a.id]) ids.push(a.id);
  if (ids.length) syPullAtt(ids);
}

/* ---------- Ricezione delle modifiche dagli altri dispositivi ---------- */
function syUnlisten() { if (SY.unsub) { SY.unsub(); SY.unsub = null; } }
function syListen() {
  syUnlisten();
  if (!SY.user || !syncOn()) return;
  let q = syItems();
  if (SY.st.ts) q = q.where('ts', '>', new firebase.firestore.Timestamp(SY.st.ts.s, SY.st.ts.n));
  const st = SY.st;
  SY.unsub = q.onSnapshot(snap => { if (SY.st === st) syApply(snap.docChanges().filter(c => c.type !== 'removed').map(c => c.doc)); },
    e => { SY.err = syErr(e); syStatus('error'); SY.unsub = null; setTimeout(() => { if (SY.st === st && !SY.unsub) syListen(); }, 30000); });
}
function syApply(docs) {
  if (!docs.length) return;
  if (!dbReady) { setTimeout(() => syApply(docs), 300); return; }
  const st = SY.st, h = st.h, idx = {}, needAtt = [];
  for (const c of SYNC_COLLS) idx[c] = new Map((db[c] || []).map(r => [r.id, r]));
  let changed = 0;
  for (const d of docs) {
    if (d.metadata.hasPendingWrites) continue; // è un nostro invio non ancora confermato
    const x = d.data(), k = d.id;
    if (x.ts && syTsGt(x.ts, st.ts)) st.ts = { s: x.ts.seconds, n: x.ts.nanoseconds };
    const sep = k.indexOf('~'), c = k.slice(0, sep), id = k.slice(sep + 1);
    if (c === 'settings') {
      if (x.del) continue;
      const rh = syHash(x.j); if (rh === h[k]) continue;
      const lj = JSON.stringify(sySettings()), lh = syHash(lj);
      if (lh !== rh && h[k] !== undefined && lh !== h[k]) continue; // cambiate anche qui e non ancora inviate: vincono quelle di qui
      if (lh !== rh) { syApplySettings(JSON.parse(x.j)); changed++; }
      h[k] = rh; continue;
    }
    if (!idx[c]) continue;
    const cur = idx[c].get(id), lh = cur ? syRecHash(cur).h : null;
    if (x.del) {
      if (!cur) { delete h[k]; continue; }
      if (h[k] !== undefined && lh !== h[k]) continue; // modificata qui dopo: resta (e verrà rinviata)
      db[c] = db[c].filter(r => r !== cur); idx[c].delete(id); delete h[k]; changed++;
      continue;
    }
    const rh = syHash(x.j);
    if (rh === h[k]) continue;            // già nostra
    if (lh === rh) { h[k] = rh; continue; } // identica
    if (h[k] !== undefined && lh !== h[k]) continue; // modificata (o eliminata) qui e non ancora inviata
    const r = JSON.parse(x.j);
    if (cur) { Object.keys(cur).forEach(kk => delete cur[kk]); Object.assign(cur, r); }
    else { db[c].push(r); idx[c].set(id, r); }
    h[k] = rh; changed++;
    if (c === 'fatture') for (const a of r.att || []) if (a.id && !st.att[a.id]) needAtt.push(a.id);
  }
  sySaveState();
  if (changed) {
    save();
    if (document.querySelector('.sheet-wrap, .ask-wrap')) SY.pendingRender = true; else render();
  }
  if (needAtt.length) syPullAtt(needAtt);
}

/* ---------- Stato mostrato in Riepilogo ---------- */
function syStatus(s) {
  SY.status = s;
  const box = document.getElementById('syncBox');
  if (box) box.innerHTML = syncBoxInner();
}
function syStatusText() {
  const hm = t => new Date(t).toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' });
  if (SY.status === 'linking') return ['muted', 'Collegamento all\'account in corso…'];
  if (SY.status === 'signedout') return ['out', 'L\'accesso è scaduto: entra di nuovo con lo stesso account per riprendere la sincronizzazione.'];
  if (!SY.user) return ['muted', navigator.onLine === false ? 'Senza rete: la sincronizzazione riparte quando torna la connessione.' : 'Collegamento in corso…'];
  if (SY.status === 'error') return ['out', 'Problema di sincronizzazione: ' + SY.err + ' Riprovo da solo.'];
  if (SY.status === 'sending' && SY.pending) return navigator.onLine === false
    ? ['amber', `Senza rete: ${SY.pending} modific${SY.pending === 1 ? 'a verrà inviata' : 'he verranno inviate'} appena torna la connessione.`]
    : ['muted', `Invio di ${SY.pending} modific${SY.pending === 1 ? 'a' : 'he'}…`];
  return ['in', 'Sincronizzato ✓' + (SY.lastOk ? ' alle ' + hm(SY.lastOk) : '')];
}
function syncBoxInner() {
  if (!syncOn()) return `<div class="small muted">Entra con un account per avere <b style="color:var(--text)">gli stessi dati su telefono, iPad e computer</b>, sempre aggiornati. È facoltativo: senza account l'app funziona come adesso.</div>
    <button class="btn solid full" data-a="syGoogle" style="margin-top:10px">Accedi con Google</button>
    <button class="btn full" data-a="syEmail" style="margin-top:8px">Accedi con email</button>`;
  const [cls, txt] = syStatusText();
  const relog = SY.status === 'signedout' ? `<button class="btn solid full" data-a="syGoogle" style="margin-top:10px">Accedi con Google</button><button class="btn full" data-a="syEmail" style="margin-top:8px">Accedi con email</button>` : '';
  return `<div class="kv"><span>Account</span><span><b>${esc(SY.st.email || 'collegato')}</b></span></div>
    <div class="small ${cls === 'amber' ? '' : cls}" ${cls === 'amber' ? 'style="color:var(--amber)"' : ''}>${esc(txt)}</div>${relog}
    ${SY.user ? '<button class="btn full" data-a="syNow" style="margin-top:10px">Sincronizza adesso</button>' : ''}
    <button class="btn full" data-a="syLogout" style="margin-top:8px">Esci dall'account</button>`;
}
function syncCard() {
  if (!syncConfigured()) return '';
  if (!SY.ready && !syncOn()) setTimeout(() => syInit().catch(() => {}), 0); // così "Accedi con Google" apre subito la finestra
  const bk = SY.backupAt ? `<div class="card"><div class="small muted">Copia dei dati di questo dispositivo fatta prima del collegamento all'account (${new Date(SY.backupAt).toLocaleString('it-IT', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}).</div>
    <button class="btn full" data-a="syRestorePre" style="margin-top:8px">Ripristina i dati di prima dell'accesso</button></div>` : '';
  return `<div class="sec">Account e sincronizzazione</div><div class="card" id="syncBox">${syncBoxInner()}</div>${bk}`;
}

Object.assign(A, {
  syGoogle: () => syGoogle(),
  syEmail: () => syEmailForm(),
  syLogout: () => syLogout(),
  syNow: () => { syListen(); syPush(); syPullMissingAtt(); toast('Sincronizzazione avviata'); },
  syRestorePre: async () => {
    let p = null; try { p = JSON.parse(await idbGet('presync') || 'null'); } catch (e) {}
    if (!p || !p.data) { alert('Copia non trovata.'); return; }
    const d = normalize(p.data);
    if (!(await askConfirm('Ripristinare i dati di prima dell\'accesso?', `Tornano i dati che c'erano su questo dispositivo il ${new Date(p.at).toLocaleString('it-IT')} (${d.jobs.length} lavori, ${d.fatture.length} fatture).`
      + (syncOn() ? ' Essendo collegato all\'account, anche gli altri dispositivi diventeranno uguali a questi.' : ''), 'Ripristina', 'Annulla'))) return;
    const keep = { lastBackup: db.settings.lastBackup, hideInstall: db.settings.hideInstall };
    db = d; Object.assign(db.settings, keep); save(); render(); toast('Dati ripristinati');
  }
});

/* ---------- Avvio ---------- */
window.addEventListener('online', () => { if (syncOn()) { syStatus(SY.status); sySchedule(500); } });
window.addEventListener('offline', () => syStatus(SY.status));
document.addEventListener('visibilitychange', () => { if (!document.hidden && syncOn() && SY.user) sySchedule(800); });
// dopo la chiusura di un modulo, se nel frattempo erano arrivate modifiche
document.addEventListener('click', () => { if (SY.pendingRender && !document.querySelector('.sheet-wrap, .ask-wrap')) { SY.pendingRender = false; setTimeout(render, 0); } }, true);
(async () => {
  if (!syncConfigured()) return;
  try { SY.st = JSON.parse(await idbGet('sync') || 'null'); } catch (e) { SY.st = null; }
  try { const p = JSON.parse(await idbGet('presync') || 'null'); if (p && p.at && Date.now() - p.at < 30 * 864e5) SY.backupAt = p.at; } catch (e) {}
  if (syncOn()) { syStatus('starting'); if (S.tab === 'riepilogo') render(); syInit().catch(() => syStatus('off')); }
})();
