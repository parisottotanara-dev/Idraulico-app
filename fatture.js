'use strict';
/* =====================================================================
   FATTURE (dopo la bolla di lavoro)
   - L'app prepara la fattura e genera due file: XML FatturaPA (FPR12) e PDF di cortesia.
   - L'app NON trasmette nulla: il tecnico scarica i file (o il pacchetto ZIP) e li invia
     tramite commercialista / intermediario / canale di trasmissione.
   - Numerazione progressiva per anno, assegnata alla generazione: niente doppioni né buchi.
   - Stati: Bozza → Generata → Scaricata → Inviata al commercialista → Emessa (solo dopo
     l'esito positivo dello SdI, confermato a mano). Se lo SdI la scarta si può correggere.
   - Una fattura emessa non si modifica: si corregge con una nota di credito (TD04).
   - L'archivio dell'app NON è conservazione digitale a norma.
   ===================================================================== */
const INV_STATI = {
  bozza: ['Bozza', ''], generata: ['Generata', 'blue'], scaricata: ['Scaricata', 'blue'],
  commercialista: ['Inviata al commercialista', 'amber'], emessa: ['Emessa', 'green'], scartata: ['Scartata dallo SdI', 'red']
};
const INV_IVA = [['22', 'IVA 22%'], ['10', 'IVA 10%'], ['4', 'IVA 4%'],
  ['N2.2', '0% – regime forfettario (N2.2)'], ['N6.3', '0% – inversione contabile, subappalto edile (N6.3)'], ['N1', '0% – escluso art. 15 (N1)']];
const NATURA_RIF = {
  'N2.2': "Operazione in franchigia da IVA ai sensi dell'art. 1, commi 54-89, L. 190/2014",
  'N6.3': "Inversione contabile - art. 17, c. 6, lett. a), DPR 633/1972",
  'N1': 'Escluso art. 15 DPR 633/1972'
};
const MOD_PAG = [['MP05', 'Bonifico'], ['MP01', 'Contanti'], ['MP08', 'Carta / POS'], ['MP02', 'Assegno']];
const isNatura = v => /^N/.test(v);
const ivaRateOf = v => isNatura(v) ? 0 : num(v);
const getInv = id => db.fatture.find(f => f.id === id);
const bollaInv = b => db.fatture.find(f => f.bollaId === b.id && f.tipoDoc !== 'TD04');
const invYear = f => (f.date || today()).slice(0, 4);
const invLabel = f => f.num ? `${f.num}/${invYear(f)}` : 'Bozza';
const locked = f => ['commercialista', 'emessa'].includes(f.status);
const r2 = n => Math.round((n + Number.EPSILON) * 100) / 100;

/* ---------- Calcoli ---------- */
function invTotals(f) {
  const groups = {};
  (f.lines || []).filter(l => (l.desc || '').trim()).forEach(l => {
    const k = l.iva || f.ivaDef || '22', tot = r2(num(l.qty || 1) * num(l.price));
    (groups[k] = groups[k] || { iva: k, imp: 0 }).imp = r2(groups[k].imp + tot);
  });
  if (f.bollo) (groups['N1'] = groups['N1'] || { iva: 'N1', imp: 0 }).imp = r2(groups['N1'].imp + 2);
  const rows = Object.values(groups).map(g => ({ ...g, imposta: r2(g.imp * ivaRateOf(g.iva) / 100) }));
  const imp = r2(sum(rows.map(r => r.imp))), iva = r2(sum(rows.map(r => r.imposta)));
  return { rows, imp, iva, tot: r2(imp + iva), exempt: r2(sum(rows.filter(r => isNatura(r.iva)).map(r => r.imp))) };
}
function nextInvNum(year, except) {
  const n = db.fatture.filter(f => f !== except && f.num && invYear(f) === year).map(f => +f.num);
  return (n.length ? Math.max(...n) : 0) + 1;
}

/* ---------- Controlli fiscali ---------- */
function pivaOk(p) {
  if (!/^\d{11}$/.test(p)) return false;
  let s = 0;
  for (let i = 0; i < 11; i++) { let c = +p[i]; if (i % 2) { c *= 2; if (c > 9) c -= 9; } s += c; }
  return s % 10 === 0;
}
function cfOk(cf) {
  cf = (cf || '').toUpperCase();
  if (/^\d{11}$/.test(cf)) return pivaOk(cf); // codice fiscale numerico (ditte, società)
  if (!/^[A-Z]{6}[0-9LMNPQRSTUV]{2}[A-Z][0-9LMNPQRSTUV]{2}[A-Z][0-9LMNPQRSTUV]{3}[A-Z]$/.test(cf)) return false;
  const odd = { 0: 1, 1: 0, 2: 5, 3: 7, 4: 9, 5: 13, 6: 15, 7: 17, 8: 19, 9: 21, A: 1, B: 0, C: 5, D: 7, E: 9, F: 13, G: 15, H: 17, I: 19, J: 21, K: 2, L: 4, M: 18, N: 20, O: 11, P: 3, Q: 6, R: 8, S: 12, T: 14, U: 16, V: 10, W: 22, X: 25, Y: 24, Z: 23 };
  let s = 0;
  for (let i = 0; i < 15; i++) { const c = cf[i]; s += i % 2 === 0 ? odd[c] : (/\d/.test(c) ? +c : c.charCodeAt(0) - 65); }
  return String.fromCharCode(65 + s % 26) === cf[15];
}
/** Elenco dei problemi che impediscono di generare la fattura (errori) o da controllare (avvisi) */
function invCheck(f) {
  const B = biz(), err = [], warn = [];
  // emittente
  if (B.tipoSogg === 'societa' ? !B.ragione : !(B.nome && B.cognome)) err.push('Intestazione: manca ' + (B.tipoSogg === 'societa' ? 'la ragione sociale' : 'nome e cognome del titolare'));
  if (!pivaOk(B.piva || '')) err.push('Intestazione: partita IVA mancante o non valida');
  if (B.tipoSogg !== 'societa' && !cfOk(B.cf || '')) err.push('Intestazione: codice fiscale mancante o non valido');
  if (!B.via || !/^\d{5}$/.test(B.cap || '') || !B.comune || !/^[A-Z]{2}$/.test(B.prov || '')) err.push('Intestazione: indirizzo incompleto (via, CAP di 5 cifre, comune, provincia di 2 lettere)');
  // cliente
  if (f.clTipo === 'azienda' ? !f.clRagione : !(f.clNome && f.clCognome)) err.push('Cliente: manca ' + (f.clTipo === 'azienda' ? 'la ragione sociale' : 'nome e cognome'));
  if (f.clTipo === 'azienda') { if (!pivaOk(f.clPiva || '')) err.push('Cliente: partita IVA mancante o non valida'); if (f.clCf && !cfOk(f.clCf)) err.push('Cliente: codice fiscale non valido'); }
  else if (!cfOk(f.clCf || '')) err.push('Cliente: codice fiscale mancante o non valido');
  if (!f.clVia || !/^\d{5}$/.test(f.clCap || '') || !f.clComune || !/^[A-Z]{2}$/.test(f.clProv || '')) err.push('Cliente: indirizzo incompleto (via, CAP di 5 cifre, comune, provincia di 2 lettere)');
  const cd = (f.clSdi || '').toUpperCase();
  if (cd && !/^[A-Z0-9]{7}$/.test(cd)) err.push('Cliente: il codice destinatario deve avere 7 caratteri');
  if (f.clPec && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(f.clPec)) err.push('Cliente: indirizzo PEC non valido');
  if (f.clTipo === 'azienda' && (!cd || cd === '0000000') && !f.clPec) warn.push('Cliente azienda senza codice destinatario né PEC: la fattura sarà disponibile nella sua area riservata dell\'Agenzia delle Entrate');
  // documento
  const lines = (f.lines || []).filter(l => (l.desc || '').trim());
  if (!lines.length) err.push('Aggiungi almeno una riga con descrizione');
  if (lines.some(l => num(l.price) < 0 || num(l.qty || 1) <= 0)) err.push('Righe: quantità e prezzi devono essere positivi (per stornare usa una nota di credito)');
  if (!f.date) err.push('Manca la data della fattura');
  if (f.date > today()) err.push('La data della fattura non può essere nel futuro');
  if (f.tipoDoc === 'TD04' && !(f.ref && f.ref.num)) err.push('Nota di credito: manca la fattura collegata');
  if (f.num) { // numero già assegnato: doppioni e ordine delle date
    const same = db.fatture.filter(x => x !== f && x.num && invYear(x) === invYear(f) && +x.num === +f.num);
    if (same.length) err.push(`Il numero ${f.num}/${invYear(f)} è già usato da un'altra fattura`);
  }
  const yr = invYear(f), n = +(f.num || nextInvNum(yr, f));
  const prevLater = db.fatture.filter(x => x !== f && x.num && invYear(x) === yr && +x.num < n && x.date > f.date).sort((a, b) => b.date.localeCompare(a.date))[0];
  if (prevLater) err.push(`Date fuori ordine: la fattura n. ${invLabel(prevLater)} ha data ${fmtD(prevLater.date)}. Questa fattura (n. ${n}/${yr}) deve avere una data uguale o successiva`);
  const nextEarlier = db.fatture.filter(x => x !== f && x.num && invYear(x) === yr && +x.num > n && x.date < f.date).sort((a, b) => a.date.localeCompare(b.date))[0];
  if (nextEarlier) err.push(`Date fuori ordine: la fattura n. ${invLabel(nextEarlier)} ha data ${fmtD(nextEarlier.date)}, precedente a questa (n. ${n}/${yr})`);
  if (f.nameCheck) warn.push('Controlla nome e cognome (o ragione sociale) del cliente: sono stati presi dalla bolla');
  const strani = [invClientName(f), f.clVia, f.clComune, f.causale, ...(f.lines || []).map(l => l.desc)].join(' ').match(/[^\x00-\xFF€‘’“”–—…]/gu);
  if (strani) warn.push(`Caratteri non ammessi nella fattura elettronica (${[...new Set(strani)].join(' ')}): verranno sostituiti con la lettera più vicina o tolti`);
  const T = invTotals(f);
  if (T.exempt > 77.47 && !f.bollo) warn.push('Operazioni senza IVA oltre 77,47 €: di norma serve la marca da bollo da 2 € (opzione "Imposta di bollo")');
  if (B.regime === 'RF19' && lines.some(l => (l.iva || f.ivaDef) !== 'N2.2')) warn.push('Regime forfettario: di solito tutte le righe vanno senza IVA (N2.2)');
  if (f.pay === 'MP05' && !B.iban) warn.push('Pagamento con bonifico ma nell\'intestazione manca l\'IBAN');
  return { err, warn };
}

/* ---------- XML FatturaPA ---------- */
// La FatturaPA accetta solo caratteri latini di base: si convertono quelli "tipografici"
const xTx = s => translit(s).replace(/[’‘`´]/g, "'").replace(/[“”«»]/g, '"').replace(/[–—]/g, '-').replace(/…/g, '...').replace(/€/g, 'EUR')
  .replace(/[  ]/g, ' ').replace(/[^\x20-\x7E\xA0-\xFF\n]/g, '').replace(/\s+/g, ' ').trim();
const xE = s => xTx(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
const xN = (n, d = 2) => (Math.round(num(n) * 10 ** d) / 10 ** d).toFixed(d);
const xP = n => { const v = num(n); for (let d = 2; d <= 8; d++) if (Math.abs(Math.round(v * 10 ** d) / 10 ** d - v) < 1e-9) return v.toFixed(d); return v.toFixed(8); };
function telXml(p) { let t = String(p || '').replace(/\D/g, ''); if (t.startsWith('0039')) t = t.slice(4); else if (t.length > 10 && t.startsWith('39')) t = t.slice(2); return t.length >= 5 && t.length <= 12 ? t : ''; }
const tag = (t, v) => v === undefined || v === null || v === '' ? '' : `<${t}>${v}</${t}>`;
const cut = (s, n) => xTx(s).slice(0, n);
function sedeXml(via, civico, cap, comune, prov) {
  return `<Sede>${tag('Indirizzo', xE(cut(via, 60)))}${tag('NumeroCivico', xE(cut(civico, 8)))}${tag('CAP', cap)}${tag('Comune', xE(cut(comune, 60)))}${tag('Provincia', prov)}<Nazione>IT</Nazione></Sede>`;
}
function invXml(f) {
  const B = biz(), T = invTotals(f);
  const cd = (f.clSdi || '').toUpperCase() || '0000000';
  const lines = (f.lines || []).filter(l => (l.desc || '').trim()).map(l => ({ ...l, iva: l.iva || f.ivaDef || '22' }));
  if (f.bollo) lines.push({ desc: 'Imposta di bollo assolta in modo virtuale', qty: 1, unit: '', price: 2, iva: 'N1' });
  const anagEm = B.tipoSogg === 'societa' ? tag('Denominazione', xE(cut(B.ragione, 80))) : tag('Nome', xE(cut(B.nome, 60))) + tag('Cognome', xE(cut(B.cognome, 60)));
  const anagCl = f.clTipo === 'azienda' ? tag('Denominazione', xE(cut(f.clRagione, 80))) : tag('Nome', xE(cut(f.clNome, 60))) + tag('Cognome', xE(cut(f.clCognome, 60)));
  const idCl = (f.clTipo === 'azienda' && f.clPiva ? `<IdFiscaleIVA><IdPaese>IT</IdPaese><IdCodice>${f.clPiva}</IdCodice></IdFiscaleIVA>` : '') + tag('CodiceFiscale', (f.clCf || '').toUpperCase());
  const causale = xTx(f.causale || '');
  const causali = causale ? causale.match(/.{1,200}/g).map(c => tag('Causale', xE(c))).join('') : '';
  const linee = lines.map((l, i) => `<DettaglioLinee><NumeroLinea>${i + 1}</NumeroLinea>${tag('Descrizione', xE(cut(l.desc, 1000)))}`
    + `<Quantita>${xP(l.qty || 1)}</Quantita>${l.unit ? tag('UnitaMisura', xE(cut(l.unit, 10))) : ''}`
    + `<PrezzoUnitario>${xP(l.price)}</PrezzoUnitario><PrezzoTotale>${xN(r2(num(l.qty || 1) * num(l.price)))}</PrezzoTotale>`
    + `<AliquotaIVA>${xN(ivaRateOf(l.iva))}</AliquotaIVA>${isNatura(l.iva) ? tag('Natura', l.iva) : ''}</DettaglioLinee>`).join('');
  const riep = T.rows.map(r => `<DatiRiepilogo><AliquotaIVA>${xN(ivaRateOf(r.iva))}</AliquotaIVA>${isNatura(r.iva) ? tag('Natura', r.iva) : ''}`
    + `<ImponibileImporto>${xN(r.imp)}</ImponibileImporto><Imposta>${xN(r.imposta)}</Imposta>`
    + `${isNatura(r.iva) ? '' : '<EsigibilitaIVA>I</EsigibilitaIVA>'}${isNatura(r.iva) ? tag('RiferimentoNormativo', xE(NATURA_RIF[r.iva])) : ''}</DatiRiepilogo>`).join('');
  const pag = f.pay ? `<DatiPagamento><CondizioniPagamento>TP02</CondizioniPagamento><DettaglioPagamento><ModalitaPagamento>${f.pay}</ModalitaPagamento>`
    + `${tag('DataScadenzaPagamento', f.scadenza || '')}<ImportoPagamento>${xN(T.tot)}</ImportoPagamento>${f.pay === 'MP05' && B.iban ? tag('IBAN', B.iban.replace(/\s/g, '')) : ''}</DettaglioPagamento></DatiPagamento>` : '';
  const coll = f.tipoDoc === 'TD04' && f.ref ? `<DatiFattureCollegate><IdDocumento>${xE(f.ref.num)}</IdDocumento>${tag('Data', f.ref.date)}</DatiFattureCollegate>` : '';
  return `<?xml version="1.0" encoding="UTF-8"?>
<p:FatturaElettronica versione="FPR12" xmlns:ds="http://www.w3.org/2000/09/xmldsig#" xmlns:p="http://ivaservizi.agenziaentrate.gov.it/docs/xsd/fatture/v1.2" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="http://ivaservizi.agenziaentrate.gov.it/docs/xsd/fatture/v1.2 http://www.fatturapa.gov.it/export/fatturazione/sdi/fatturapa/v1.2/Schema_del_file_xml_FatturaPA_versione_1.2.xsd">
<FatturaElettronicaHeader>
<DatiTrasmissione><IdTrasmittente><IdPaese>IT</IdPaese><IdCodice>${(B.cf || B.piva || '').toUpperCase()}</IdCodice></IdTrasmittente><ProgressivoInvio>${f.prog || '00001'}</ProgressivoInvio><FormatoTrasmissione>FPR12</FormatoTrasmissione><CodiceDestinatario>${cd}</CodiceDestinatario>${cd === '0000000' && f.clPec ? tag('PECDestinatario', xE(f.clPec)) : ''}</DatiTrasmissione>
<CedentePrestatore><DatiAnagrafici><IdFiscaleIVA><IdPaese>IT</IdPaese><IdCodice>${B.piva}</IdCodice></IdFiscaleIVA>${tag('CodiceFiscale', (B.cf || '').toUpperCase())}<Anagrafica>${anagEm}</Anagrafica><RegimeFiscale>${B.regime || 'RF01'}</RegimeFiscale></DatiAnagrafici>${sedeXml(B.via, B.civico, B.cap, B.comune, B.prov)}${B.phone || B.email ? `<Contatti>${tag('Telefono', telXml(B.phone))}${tag('Email', xE(cut(B.email, 256)))}</Contatti>` : ''}</CedentePrestatore>
<CessionarioCommittente><DatiAnagrafici>${idCl}<Anagrafica>${anagCl}</Anagrafica></DatiAnagrafici>${sedeXml(f.clVia, f.clCivico, f.clCap, f.clComune, f.clProv)}</CessionarioCommittente>
</FatturaElettronicaHeader>
<FatturaElettronicaBody>
<DatiGenerali><DatiGeneraliDocumento><TipoDocumento>${f.tipoDoc || 'TD01'}</TipoDocumento><Divisa>EUR</Divisa><Data>${f.date}</Data><Numero>${xE(invLabel(f))}</Numero>${f.bollo ? '<DatiBollo><BolloVirtuale>SI</BolloVirtuale><ImportoBollo>2.00</ImportoBollo></DatiBollo>' : ''}<ImportoTotaleDocumento>${xN(T.tot)}</ImportoTotaleDocumento>${causali}</DatiGeneraliDocumento>${coll}</DatiGenerali>
<DatiBeniServizi>${linee}${riep}</DatiBeniServizi>
${pag}
</FatturaElettronicaBody>
</p:FatturaElettronica>
`;
}
const invXmlName = f => `IT${biz().piva}_${f.prog || '00001'}.xml`;
const invPdfName = f => pdfTx(`${f.tipoDoc === 'TD04' ? 'Nota di credito' : 'Fattura'} ${invLabel(f).replace('/', '-')}${invClientName(f) ? ' ' + invClientName(f) : ''}`).replace(/[\\/:*?"<>|]+/g, '').trim() + '.pdf';
const invClientName = f => f.clTipo === 'azienda' ? (f.clRagione || '') : [f.clNome, f.clCognome].filter(Boolean).join(' ');
/** Progressivo del file (5 caratteri, diverso a ogni generazione) */
function nextProg() { const s = db.settings; s.invProg = (s.invProg || 0) + 1; return s.invProg.toString(36).toUpperCase().padStart(5, '0'); }

/* ---------- PDF (copia di cortesia) ---------- */
function invPdf(f, jspdf) {
  const { jsPDF } = jspdf, doc = new jsPDF({ unit: 'mm', format: 'a4' });
  const B = biz(), T = invTotals(f), M = 15, R = 195, BOTTOM = 270, ACC = [11, 99, 206];
  let y = M;
  const font = (st, sz, c) => { doc.setFont('helvetica', st); doc.setFontSize(sz); doc.setTextColor(...(Array.isArray(c) ? c : [c, c, c])); };
  const wrap = (s, w) => doc.splitTextToSize(pdfTx(s), w);
  const need = h => { if (y + h > BOTTOM) { doc.addPage(); y = M + 4; return true; } return false; };
  const emName = B.tipoSogg === 'societa' ? B.ragione : [B.nome, B.cognome].filter(Boolean).join(' ');
  // intestazione
  font('bold', 15, 20); doc.text(wrap(B.name || emName || '', 110), M, y + 6);
  font('normal', 9, 80); let hy = y + 12;
  [B.name && emName && B.name !== emName ? emName : '', fmtAddr(B), 'P.IVA ' + (B.piva || '') + (B.cf ? '  ·  C.F. ' + B.cf : ''), [B.phone && 'Tel. ' + B.phone, B.email].filter(Boolean).join('  ·  ')]
    .filter(Boolean).forEach(l => { doc.text(pdfTx(l), M, hy); hy += 4.3; });
  font('bold', 18, ACC); doc.text(f.tipoDoc === 'TD04' ? 'NOTA DI CREDITO' : 'FATTURA', R, y + 6, { align: 'right' });
  font('normal', 10, 40); doc.text(pdfTx(`N. ${invLabel(f)}`), R, y + 12, { align: 'right' }); doc.text('Data: ' + fmtD(f.date), R, y + 17, { align: 'right' });
  y = Math.max(hy, y + 20) + 3; doc.setDrawColor(...ACC); doc.setLineWidth(0.7); doc.line(M, y, R, y); y += 7;
  // cliente
  const cl = [[invClientName(f), 'bold'], [fmtAddr({ via: f.clVia, civico: f.clCivico, cap: f.clCap, comune: f.clComune, prov: f.clProv })],
    [f.clPiva ? 'P.IVA ' + f.clPiva : ''], [f.clCf ? 'C.F. ' + f.clCf.toUpperCase() : ''],
    [(f.clSdi && f.clSdi !== '0000000' ? 'Cod. destinatario ' + f.clSdi.toUpperCase() : '') + (f.clPec ? (f.clSdi && f.clSdi !== '0000000' ? '  ·  ' : '') + 'PEC ' + f.clPec : '')]].filter(x => x[0]);
  const bh = 9 + cl.length * 5 + 2;
  doc.setFillColor(243, 245, 249); doc.roundedRect(105, y, R - 105, bh, 2, 2, 'F');
  font('bold', 7.5, 120); doc.text('SPETT.LE', 109, y + 5);
  let cy = y + 10.5; cl.forEach(([t, st]) => { font(st || 'normal', 10, 25); doc.text(wrap(t, R - 113)[0], 109, cy); cy += 5; });
  if (f.tipoDoc === 'TD04' && f.ref) { font('normal', 9.5, 60); doc.text(pdfTx(`Rif. fattura n. ${f.ref.num} del ${fmtD(f.ref.date)}`), M, y + 6); }
  if (f.causale) { font('normal', 9.5, 60); doc.text(wrap(f.causale, 80).slice(0, 4), M, y + (f.tipoDoc === 'TD04' ? 12 : 6)); }
  y += bh + 8;
  // righe
  const lines = (f.lines || []).filter(l => (l.desc || '').trim()).map(l => ({ ...l, iva: l.iva || f.ivaDef || '22' }));
  if (f.bollo) lines.push({ desc: 'Imposta di bollo assolta in modo virtuale', qty: 1, unit: '', price: 2, iva: 'N1' });
  const X = { d: M + 2, q: 122, u: 125, p: 155, i: 168, t: R - 2 };
  const head = () => { doc.setFillColor(...ACC); doc.rect(M, y, R - M, 7.5, 'F'); font('bold', 8.5, 255);
    doc.text('DESCRIZIONE', X.d, y + 5); doc.text('Q.TÀ', X.q, y + 5, { align: 'right' }); doc.text('U.M.', X.u, y + 5); doc.text('PREZZO', X.p, y + 5, { align: 'right' }); doc.text('IVA', X.i, y + 5, { align: 'right' }); doc.text('IMPORTO', X.t, y + 5, { align: 'right' }); y += 7.5; };
  head();
  lines.forEach((l, i) => {
    font('normal', 9.5, 25); const dl = wrap(l.desc, 100), h = dl.length * 4.4 + 3.4;
    if (need(h)) head();
    if (i % 2) { doc.setFillColor(248, 249, 252); doc.rect(M, y, R - M, h, 'F'); }
    font('normal', 9.5, 25); doc.text(dl, X.d, y + 4.8);
    doc.text(pdfTx(numIn(num(l.qty || 1)) || '1'), X.q, y + 4.8, { align: 'right' }); doc.text(pdfTx(l.unit || ''), X.u, y + 4.8);
    doc.text(pdfMoney(l.price), X.p, y + 4.8, { align: 'right' }); doc.text(isNatura(l.iva) ? l.iva : l.iva + '%', X.i, y + 4.8, { align: 'right' });
    doc.text(pdfMoney(r2(num(l.qty || 1) * num(l.price))), X.t, y + 4.8, { align: 'right' }); y += h;
  });
  doc.setDrawColor(210); doc.setLineWidth(0.3); doc.line(M, y, R, y); y += 6;
  // riepilogo IVA e totale
  need(18 + T.rows.length * 5);
  font('bold', 8.5, 110); doc.text('RIEPILOGO IVA', M, y); doc.text('IMPONIBILE', 80, y, { align: 'right' }); doc.text('IMPOSTA', 105, y, { align: 'right' }); y += 5;
  T.rows.forEach(r => { font('normal', 9.5, 40); doc.text(isNatura(r.iva) ? 'Senza IVA (' + r.iva + ')' : 'IVA ' + r.iva + '%', M, y); doc.text(pdfMoney(r.imp), 80, y, { align: 'right' }); doc.text(pdfMoney(r.imposta), 105, y, { align: 'right' }); y += 5; });
  const ty = y - 5 * T.rows.length - 5;
  font('normal', 10, 40); doc.text('Imponibile', 125, ty); doc.text(pdfMoney(T.imp), R - 2, ty, { align: 'right' });
  doc.text('IVA', 125, ty + 5.5); doc.text(pdfMoney(T.iva), R - 2, ty + 5.5, { align: 'right' });
  doc.setFillColor(...ACC); doc.roundedRect(121, ty + 8, R - 121, 10, 1.5, 1.5, 'F'); font('bold', 12, 255); doc.text('TOTALE', 125, ty + 14.6); doc.text(pdfMoney(T.tot), R - 2, ty + 14.6, { align: 'right' });
  y = Math.max(y, ty + 22) + 4;
  // note di legge e pagamento
  const notes = [];
  T.rows.filter(r => isNatura(r.iva) && NATURA_RIF[r.iva]).forEach(r => notes.push(NATURA_RIF[r.iva] + '.'));
  if (f.bollo) notes.push('Imposta di bollo da 2,00 euro assolta in modo virtuale ai sensi del DM 17/06/2014.');
  if (f.pay) notes.push(`Pagamento: ${(MOD_PAG.find(m => m[0] === f.pay) || ['', ''])[1]}${f.scadenza ? ', scadenza ' + fmtD(f.scadenza) : ''}${f.pay === 'MP05' && B.iban ? ', IBAN ' + B.iban : ''}.`);
  if (notes.length) { need(8 + notes.length * 5); font('normal', 9, 50); notes.forEach(n => wrap('• ' + n, R - M).forEach(t => { need(4.6); doc.text(t, M, y); y += 4.6; })); }
  // piè di pagina
  const n = doc.getNumberOfPages();
  for (let i = 1; i <= n; i++) {
    doc.setPage(i); font('italic', 7.5, 120);
    doc.text(wrap('Copia di cortesia priva di valenza fiscale (art. 21 DPR 633/72). L\'originale è il file XML trasmesso al Sistema di Interscambio, disponibile nell\'area riservata del sito dell\'Agenzia delle Entrate.', R - M), M, 281);
    font('normal', 8, 140); doc.text(`Pagina ${i} di ${n}`, R, 289, { align: 'right' });
  }
  return doc.output('blob');
}

/* ---------- ZIP (pacchetto per il commercialista) ---------- */
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(u8) { let c = 0xFFFFFFFF; for (let i = 0; i < u8.length; i++) c = CRC[(c ^ u8[i]) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }
function makeZip(files) { // [{name, data: Uint8Array}] — archivio non compresso, leggibile ovunque
  const enc = new TextEncoder(), parts = [], central = []; let off = 0;
  const d = new Date(), time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1), date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  files.forEach(f => {
    const name = enc.encode(f.name), data = f.data, crc = crc32(data);
    const h = new DataView(new ArrayBuffer(30));
    [[0, 0x04034b50, 4], [4, 20, 2], [6, 0x0800, 2], [8, 0, 2], [10, time, 2], [12, date, 2], [14, crc, 4], [18, data.length, 4], [22, data.length, 4], [26, name.length, 2], [28, 0, 2]]
      .forEach(([o, v, s]) => s === 4 ? h.setUint32(o, v, true) : h.setUint16(o, v, true));
    parts.push(new Uint8Array(h.buffer), name, data);
    const c = new DataView(new ArrayBuffer(46));
    [[0, 0x02014b50, 4], [4, 20, 2], [6, 20, 2], [8, 0x0800, 2], [10, 0, 2], [12, time, 2], [14, date, 2], [16, crc, 4], [20, data.length, 4], [24, data.length, 4], [28, name.length, 2], [30, 0, 2], [32, 0, 2], [34, 0, 2], [36, 0, 2], [38, 0, 4], [42, off, 4]]
      .forEach(([o, v, s]) => s === 4 ? c.setUint32(o, v, true) : c.setUint16(o, v, true));
    central.push(new Uint8Array(c.buffer), name);
    off += 30 + name.length + data.length;
  });
  const cs = central.reduce((a, b) => a + b.length, 0), e = new DataView(new ArrayBuffer(22));
  e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true); e.setUint32(12, cs, true); e.setUint32(16, off, true);
  return new Blob([...parts, ...central, new Uint8Array(e.buffer)], { type: 'application/zip' });
}
function shrinkImage(url, max) {
  return new Promise((res, rej) => {
    const img = new Image();
    img.onload = () => { const k = Math.min(1, max / Math.max(img.width, img.height)), c = document.createElement('canvas'); c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
      const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height); x.drawImage(img, 0, 0, c.width, c.height); res(c.toDataURL('image/jpeg', 0.8)); };
    img.onerror = rej; img.src = url;
  });
}
const attData = async a => a.data || (await idbGet('att:' + a.id)) || '';
const dataUrlBytes = u => { const b = atob(u.split(',')[1] || ''); const a = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) a[i] = b.charCodeAt(i); return a; };

/* ---------- Elenco ---------- */
function invItem(f) {
  const [lab, col] = INV_STATI[f.status] || INV_STATI.bozza, T = invTotals(f);
  return `<button class="item" data-a="openInv" data-id="${f.id}">
    <div class="time qnum">${f.num ? esc(invLabel(f)) : '—'}</div>
    <div class="main"><div class="t">${f.tipoDoc === 'TD04' ? 'Nota di credito · ' : ''}${esc(invClientName(f) || 'Cliente')}</div>
      <div class="s">${esc(fmtDate(f.date, { day: 'numeric', month: 'short', year: 'numeric' }))} · <span class="chip ${col}">${lab}</span></div></div>
    <div class="r num">${f.tipoDoc === 'TD04' ? '−' : ''}${eur(T.tot)}</div></button>`;
}
function invList() {
  const q = (S.iq || '').trim().toLowerCase();
  let list = db.fatture.slice();
  if (S.ifl && S.ifl !== 'tutte') list = list.filter(f => f.status === S.ifl);
  if (q) list = list.filter(f => [invLabel(f), invClientName(f), f.clPiva, f.clCf, f.causale].join(' ').toLowerCase().includes(q));
  list.sort((a, b) => (b.date || '').localeCompare(a.date || '') || (+b.num || 1e9) - (+a.num || 1e9));
  if (!list.length) return `<div class="list"><div class="empty">${db.fatture.length ? 'Nessuna fattura trovata.' : 'Nessuna fattura ancora.<br>Si crea dalla bolla di lavoro, oppure con +.'}</div></div>`;
  const total = list.length; list = list.slice(0, S.iShow || PAGE);
  return `<div class="list">${list.map(invItem).join('')}</div>` + moreBtn(total, list.length, 'moreInv');
}
function viewFatture() {
  const f = [['tutte', 'Tutte'], ['bozza', 'Bozze'], ['generata', 'Generate'], ['commercialista', 'Al commercialista'], ['emessa', 'Emesse'], ['scartata', 'Scartate']];
  return `<input id="iq" class="search" type="search" placeholder="Cerca cliente, numero, P.IVA…" value="${esc(S.iq || '')}">
    <div class="seg">${f.map(([k, l]) => `<button class="${(S.ifl || 'tutte') === k ? 'on' : ''}" data-a="invFilter" data-id="${k}">${l}</button>`).join('')}</div>
    <div id="list">${invList()}</div>
    <p class="muted small" style="margin:0 4px">L'app prepara i file della fattura ma non li trasmette: vanno inviati allo SdI tramite il commercialista o un intermediario.</p>`;
}

/* ---------- Pagina della fattura ---------- */
function viewInv(f) {
  const [lab, col] = INV_STATI[f.status] || INV_STATI.bozza, T = invTotals(f), chk = invCheck(f);
  const b = f.bollaId && getBolla(f.bollaId);
  loadJsPdf().catch(() => {});
  const steps = ['bozza', 'generata', 'scaricata', 'commercialista', 'emessa'], cur = steps.indexOf(f.status === 'scartata' ? 'commercialista' : f.status);
  const lines = (f.lines || []).filter(l => (l.desc || '').trim());
  const gen = f.status !== 'bozza';
  return {
    title: f.tipoDoc === 'TD04' ? 'Nota di credito' : 'Fattura',
    html: `<div class="card jh">
      <div class="muted small">${f.tipoDoc === 'TD04' ? 'Nota di credito' : 'Fattura'} ${f.num ? 'n. ' + esc(invLabel(f)) : '(il numero si assegna alla generazione)'} · ${esc(fmtDateLong(f.date))}</div>
      <h2 style="margin-top:4px">${esc(invClientName(f) || 'Cliente da completare')}</h2>
      <div style="margin-top:6px"><span class="chip ${col}">${lab}</span>${f.conservata ? ' <span class="chip green">Conservazione verificata</span>' : ''}</div>
      <div class="steps">${steps.map((s, i) => `<span class="${i <= cur ? 'on' : ''}">${INV_STATI[s][0]}</span>`).join('')}</div>
      ${f.dirty && ['generata', 'scaricata'].includes(f.status) ? '<div class="hint" style="background:var(--amber-soft);margin-top:10px">Hai modificato la fattura dopo averla generata: rigenerala e riscarica i file (il numero resta lo stesso).</div>' : ''}
      ${f.status === 'scartata' ? '<div class="hint" style="background:var(--red-soft);margin-top:10px">Scartata dallo SdI: la fattura si considera non emessa. Correggi l\'errore e rigenerala: se la rinvii entro 5 giorni dalla notifica di scarto puoi mantenere numero e data.</div>' : ''}
      <div class="actions">
        ${f.status === 'bozza' || f.status === 'scartata' || (f.dirty && ['generata', 'scaricata'].includes(f.status)) ? `<button class="btn solid" data-a="genInv" data-id="${f.id}">${ICON.check} ${f.status === 'bozza' ? 'Genera fattura' : 'Rigenera fattura'}</button>` : ''}
        ${!locked(f) ? `<button class="btn" data-a="editInv" data-id="${f.id}">${ICON.edit} Modifica</button>` : ''}
        ${gen ? `<button class="btn solid" data-a="zipInv" data-id="${f.id}">${ICON.download} Scarica pacchetto (ZIP)</button>
          <button class="btn" data-a="xmlInv" data-id="${f.id}">${ICON.download} XML</button>
          <button class="btn" data-a="pdfInv" data-id="${f.id}">${ICON.download} PDF</button>
          <button class="btn" data-a="sharePdfInv" data-id="${f.id}">${ICON.share} PDF al cliente</button>` : ''}
      </div>
      ${['generata', 'scaricata'].includes(f.status) ? `<button class="btn full" data-a="invSent" data-id="${f.id}">Segna come inviata al commercialista</button>` : ''}
      ${f.status === 'commercialista' ? `<button class="btn green full" data-a="invIssued" data-id="${f.id}">${ICON.check} Esito SdI positivo: segna come emessa</button>
        <button class="btn danger full" data-a="invRejected" data-id="${f.id}">Lo SdI l'ha scartata</button>` : ''}
      ${f.status === 'emessa' && f.tipoDoc !== 'TD04' ? `<button class="btn full" data-a="creditNote" data-id="${f.id}">Correggi con una nota di credito</button>` : ''}
      ${locked(f) ? '<p class="muted small" style="margin:8px 0 0">Fattura trasmessa: non si può più modificare. Per correggerla si emette una nota di credito.</p>' : ''}
    </div>
    ${chk.err.length && !locked(f) ? `<div class="card" style="border:1.5px solid var(--red)"><h3 style="color:var(--red)">Da completare prima di generare</h3>${chk.err.map(e => `<div class="small" style="padding:3px 0">• ${esc(e)}</div>`).join('')}
      ${chk.err.some(e => e.startsWith('Intestazione')) ? '<button class="btn full" data-a="bizForm">Completa l\'intestazione</button>' : ''}</div>` : ''}
    ${chk.warn.length && !locked(f) ? `<div class="card" style="border:1.5px dashed var(--amber)"><h3 style="color:var(--amber)">Da controllare</h3>${chk.warn.map(e => `<div class="small" style="padding:3px 0">• ${esc(e)}</div>`).join('')}</div>` : ''}
    <div class="card"><h3>Cliente</h3>
      <div class="kv"><span>${f.clTipo === 'azienda' ? 'P.IVA' : 'Codice fiscale'}</span><span>${esc((f.clTipo === 'azienda' ? f.clPiva : f.clCf) || '—')}</span></div>
      <div class="kv"><span>Indirizzo</span><span>${esc(fmtAddr({ via: f.clVia, civico: f.clCivico, cap: f.clCap, comune: f.clComune, prov: f.clProv }) || '—')}</span></div>
      <div class="kv"><span>Recapito SdI</span><span>${esc(f.clSdi && f.clSdi !== '0000000' ? 'Codice ' + f.clSdi : f.clPec ? 'PEC ' + f.clPec : '0000000 (area riservata)')}</span></div>
    </div>
    <div class="sec">Righe</div>
    <div class="list">${lines.map(l => `<div class="item"><div class="main"><div class="t" style="white-space:normal">${esc(l.desc)}</div><div class="s">${numIn(num(l.qty || 1))} ${esc(l.unit || '')} × ${eur(l.price)} · ${esc((INV_IVA.find(x => x[0] === (l.iva || f.ivaDef)) || ['', l.iva])[1])}</div></div><div class="r num">${eur(r2(num(l.qty || 1) * num(l.price)))}</div></div>`).join('') || '<div class="empty">Nessuna riga.</div>'}</div>
    <div class="card">
      ${T.rows.map(r => `<div class="kv"><span>${isNatura(r.iva) ? 'Imponibile senza IVA (' + r.iva + ')' : 'Imponibile IVA ' + r.iva + '%'}</span><span>${eur(r.imp)}${r.imposta ? ' + ' + eur(r.imposta) : ''}</span></div>`).join('')}
      ${f.bollo ? '<div class="kv"><span>Imposta di bollo (compresa sopra)</span><span>2,00 €</span></div>' : ''}
      <div class="kv" style="font-size:19px"><span><b>Totale documento</b></span><span><b>${eur(T.tot)}</b></span></div>
      ${f.pay ? `<div class="kv"><span>Pagamento</span><span>${esc((MOD_PAG.find(m => m[0] === f.pay) || ['', ''])[1])}${f.scadenza ? ' · entro ' + esc(fmtD(f.scadenza)) : ''}</span></div>` : ''}
    </div>
    <div class="sec">Allegati${(f.att || []).length ? ' (' + f.att.length + ')' : ''}</div>
    <div class="list">${(f.att || []).map((a, i) => `<div class="item"><div class="main"><div class="t">${esc(a.name)}</div><div class="s">${Math.max(1, Math.round(a.size / 1024))} KB</div></div>${!locked(f) ? `<button class="link small" style="color:var(--red)" data-a="invAttDel" data-id="${f.id}:${i}">Togli</button>` : ''}</div>`).join('')}
      ${b ? `<div class="item"><div class="main"><div class="t">Rapportino: bolla di lavoro n. ${esc(b.number)}</div><div class="s">Incluso nel pacchetto ZIP</div></div></div>` : ''}
      ${!locked(f) ? `<label class="item" style="color:var(--accent);font-weight:600;justify-content:center;margin:0">+ Aggiungi allegato (foto, documenti)<input type="file" multiple hidden data-att="${f.id}"></label>` : ''}</div>
    <div class="card"><h3>Conservazione</h3>
      <p class="small" style="margin:0 0 8px">L'archivio di questa app <b>non è la conservazione digitale a norma</b>. Il file XML fiscalmente valido va conservato a norma: con il servizio gratuito «Fatture e Corrispettivi» dell'Agenzia delle Entrate (aderendo al servizio di conservazione) oppure tramite il commercialista o l'intermediario.</p>
      <label class="check"><input type="checkbox" data-a="invCons" data-id="${f.id}" ${f.conservata ? 'checked' : ''}> Ho verificato che la fattura è in conservazione a norma</label></div>
    ${b ? `<button class="btn full" data-a="openBolla" data-id="${b.id}">Apri la bolla di lavoro n. ${esc(b.number)} →</button>` : ''}
    ${(f.log || []).length ? `<div class="card"><h3>Storico</h3>${f.log.slice().reverse().map(l => `<div class="kv small"><span>${esc(l.t)}</span><span class="muted">${esc(new Date(l.at).toLocaleString('it-IT', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }))}</span></div>`).join('')}</div>` : ''}
    ${f.status === 'bozza' || (['generata', 'scaricata'].includes(f.status) && !db.fatture.some(x => x !== f && x.num && invYear(x) === invYear(f) && +x.num > +f.num)) ? `<button class="btn danger full" data-a="delInv" data-id="${f.id}">Elimina ${f.status === 'bozza' ? 'bozza' : 'fattura'}</button>` : ''}`
  };
}

/* ---------- Modulo ---------- */
function iLineRow(l, i, def) {
  return `<div class="qline" data-i="${i}">
    <div class="qline-h"><b>Riga ${i + 1}</b><span class="qline-t" data-lt>${eur(r2(num(l.qty || 1) * num(l.price)))}</span><button type="button" class="link small qdel" data-irm="${i}">Togli</button></div>
    <input name="id_${i}" placeholder="Descrizione (es. Manodopera idraulico)" value="${esc(l.desc)}" style="margin-top:0">
    <div class="row" style="margin-top:8px">
      <label style="margin:0">Q.tà<input name="iq_${i}" inputmode="decimal" value="${numIn(num(l.qty)) || ''}" placeholder="1"></label>
      <label style="margin:0">Unità<select name="iu_${i}">${['', 'pz', 'h', 'm', 'kg', 'l', 'conf', 'a corpo'].map(u => opt(u, l.unit || '', u || '—')).join('')}</select></label>
      <label style="margin:0">Prezzo €<input name="ip_${i}" inputmode="decimal" value="${numIn(l.price)}" placeholder="0,00"></label></div>
    <label style="margin:8px 0 0">IVA<select name="iv_${i}">${INV_IVA.map(([v, t]) => opt(v, l.iva || def, t)).join('')}</select></label></div>`;
}
function defaultIva() { const B = biz(); if (B.regime === 'RF19') return 'N2.2'; return { forf: 'N2.2', occ: 'N1', '0': 'N1' }[B.iva] || B.iva || '22'; }
function invForm(f) {
  const isNew = !f;
  f = f || newInvoice({});
  if (locked(f)) { toast('Fattura trasmessa: per correggerla usa una nota di credito'); return; }
  const body = `
    ${f.tipoDoc === 'TD04' ? `<div class="hint">Nota di credito collegata alla fattura n. ${esc(f.ref && f.ref.num)} del ${esc(fmtD(f.ref && f.ref.date))}.</div>` : ''}
    <div class="row"><label>Data<input type="date" name="date" value="${esc(f.date)}"></label>
      <label>Numero<input name="num" inputmode="numeric" placeholder="${f.num ? '' : 'alla generazione'}" value="${esc(f.num || '')}"></label></div>
    <p class="muted small" style="margin:-6px 0 12px">Il numero si assegna da solo quando generi la fattura (progressivo per anno). Cambialo solo per correggere un errore.</p>
    <div class="sec" style="margin:8px 0 8px">Cliente</div>
    <div class="radio"><label><input type="radio" name="clTipo" value="privato" ${f.clTipo !== 'azienda' ? 'checked' : ''}><span class="r-in">Privato</span></label>
      <label><input type="radio" name="clTipo" value="azienda" ${f.clTipo === 'azienda' ? 'checked' : ''}><span class="r-in">Azienda / con P.IVA</span></label></div>
    <div class="row cl-priv"><label class="ac-wrap">Nome<input name="client" value="${esc(f.clNome)}"></label><label>Cognome<input name="clCognome" value="${esc(f.clCognome)}"></label></div>
    <label class="cl-az">Ragione sociale<input name="clRagione" value="${esc(f.clRagione)}"></label>
    <div class="row"><label class="cl-az">Partita IVA<input name="clPiva" inputmode="numeric" maxlength="11" value="${esc(f.clPiva)}"></label>
      <label>Codice fiscale<input name="clCf" maxlength="16" style="text-transform:uppercase" value="${esc(f.clCf)}"></label></div>
    <div class="row"><label style="flex:3">Via / piazza<input name="clVia" value="${esc(f.clVia)}"></label><label style="flex:1">N.<input name="clCivico" value="${esc(f.clCivico)}"></label></div>
    <div class="row"><label style="flex:1">CAP<input name="clCap" inputmode="numeric" maxlength="5" value="${esc(f.clCap)}"></label><label style="flex:2">Comune<input name="clComune" value="${esc(f.clComune)}"></label><label style="flex:1">Prov.<input name="clProv" maxlength="2" style="text-transform:uppercase" value="${esc(f.clProv)}"></label></div>
    <div class="row"><label>Codice destinatario<input name="clSdi" maxlength="7" style="text-transform:uppercase" placeholder="0000000" value="${esc(f.clSdi)}"></label>
      <label>PEC<input name="clPec" type="email" inputmode="email" value="${esc(f.clPec)}"></label></div>
    <p class="muted small" style="margin:-6px 0 12px">Privato senza codice: lascia 0000000. Azienda: codice destinatario di 7 caratteri oppure PEC.</p>
    <div class="sec" style="margin:8px 0 8px">Righe</div>
    <label>IVA proposta per le nuove righe<select name="ivaDef">${INV_IVA.map(([v, t]) => opt(v, f.ivaDef, t)).join('')}</select></label>
    <div id="iLines">${(f.lines || []).map((l, i) => iLineRow(l, i, f.ivaDef)).join('')}</div>
    <div class="quick" style="grid-template-columns:1fr 1fr;margin:0 0 14px"><button type="button" class="btn" data-iadd>+ Riga</button><button type="button" class="btn" data-ilab>+ Manodopera</button></div>
    <label class="check"><input type="checkbox" name="bollo" ${f.bollo ? 'checked' : ''}> Imposta di bollo 2,00 € (operazioni senza IVA oltre 77,47 €)</label><div style="height:12px"></div>
    <div class="totbox"><span>Totale documento</span><span id="iTot">${eur(invTotals(f).tot)}</span></div>
    <div class="row"><label>Pagamento<select name="pay">${opt('', f.pay || '', '— non indicato —')}${MOD_PAG.map(([v, t]) => opt(v, f.pay, t)).join('')}</select></label>
      <label>Scadenza<input type="date" name="scadenza" value="${esc(f.scadenza)}"></label></div>
    <label>Causale (facoltativa)<input name="causale" placeholder="Es. Intervento del 30/11/2026 come da bolla n. 2026/3" value="${esc(f.causale)}"></label>`;
  return openSheet(isNew ? 'Nuova fattura' : (f.tipoDoc === 'TD04' ? 'Modifica nota di credito' : 'Modifica fattura'), body, {
    isNew,
    apply: d => {
      const n = document.querySelectorAll('#iLines .qline').length, lines = [];
      for (let i = 0; i < n; i++) lines.push({ desc: (d['id_' + i] || '').trim(), qty: num(d['iq_' + i]) || (d['iq_' + i] ? 0 : 1), unit: d['iu_' + i] || '', price: num(d['ip_' + i]), iva: d['iv_' + i] || d.ivaDef });
      Object.assign(f, {
        date: d.date, num: d.num ? String(parseInt(d.num, 10) || '') : f.num,
        clTipo: d.clTipo || 'privato', clNome: d.client.trim(), clCognome: d.clCognome.trim(), clRagione: d.clRagione.trim(),
        clPiva: d.clPiva.replace(/\s/g, ''), clCf: d.clCf.trim().toUpperCase(), clVia: d.clVia.trim(), clCivico: d.clCivico.trim(), clCap: d.clCap.trim(),
        clComune: d.clComune.trim(), clProv: d.clProv.trim().toUpperCase(), clSdi: d.clSdi.trim().toUpperCase(), clPec: d.clPec.trim(),
        ivaDef: d.ivaDef, lines, bollo: !!d.bollo, pay: d.pay, scadenza: d.scadenza, causale: d.causale.trim()
      });
      if (f.status === 'generata' || f.status === 'scaricata') f.dirty = true; // va rigenerata
      f.nameCheck = false; // l'utente ha controllato i dati
    },
    empty: () => !(f.clNome || f.clCognome || f.clRagione || (f.lines || []).some(l => l.desc)),
    add: () => db.fatture.push(f),
    remove: () => { db.fatture = db.fatture.filter(x => x !== f); if (S.invId === f.id) S.invId = null; },
    after: () => { if (isNew) go({ invId: f.id }, true); },
    delTitle: 'Eliminare la bozza?', delMsg: () => 'La bozza di fattura verrà eliminata.',
    init: frm => {
      const sw = () => { const az = frm.querySelector('[name=clTipo]:checked').value === 'azienda'; frm.querySelectorAll('.cl-priv').forEach(x => x.hidden = az); frm.querySelectorAll('.cl-az').forEach(x => x.hidden = !az); };
      frm.addEventListener('change', e => { if (e.target.name === 'clTipo') sw(); }); sw();
      clientPicker(frm, { client: f.clNome });
      // cliente già fatturato: ripropone i suoi dati fiscali
      frm.client.addEventListener('change', () => fillInvClient(frm, frm.client.value));
      frm.addEventListener('change', e => { // scelto un nome dalla rubrica: divide nome e cognome e riprende i dati fiscali
        if (e.target !== frm || frm.clCognome.value) return;
        const p = frm.client.value.trim().split(/\s+/);
        if (p.length > 1) { fillInvClient(frm, frm.client.value); frm.client.value = p.slice(0, -1).join(' '); if (!frm.clCognome.value) frm.clCognome.value = p[p.length - 1]; }
      });
      const box = frm.querySelector('#iLines');
      const refresh = () => setTimeout(() => { if (!box.isConnected) return; $('#iTot').textContent = eur(invTotals(f).tot); box.querySelectorAll('.qline').forEach((row, i) => { const l = f.lines[i]; if (l) row.querySelector('[data-lt]').textContent = eur(r2(num(l.qty || 1) * num(l.price))); }); }, 0);
      frm.addEventListener('input', refresh); frm.addEventListener('change', refresh);
      const redraw = () => { box.innerHTML = f.lines.map((l, i) => iLineRow(l, i, frm.ivaDef.value)).join(''); frm.dispatchEvent(new Event('change')); };
      frm.addEventListener('click', e => {
        if (e.target.closest('[data-iadd]')) { f.lines.push({ desc: '', qty: 1, unit: '', price: 0, iva: frm.ivaDef.value }); redraw(); const x = box.querySelector('.qline:last-child input'); if (x) x.focus(); }
        if (e.target.closest('[data-ilab]')) { f.lines.push({ desc: 'Manodopera', qty: 1, unit: 'h', price: num(biz().rate), iva: frm.ivaDef.value }); redraw(); }
        const rm = e.target.closest('[data-irm]'); if (rm) { f.lines.splice(+rm.dataset.irm, 1); redraw(); }
      });
    }
  });
}
function fillInvClient(frm, name) {
  const n = (name || '').trim().toLowerCase(); if (!n) return;
  const prev = db.fatture.filter(x => [x.clNome, x.clCognome].filter(Boolean).join(' ').toLowerCase().startsWith(n) || (x.clRagione || '').toLowerCase() === n).pop();
  if (!prev) return;
  ['clCognome', 'clCf', 'clPiva', 'clVia', 'clCivico', 'clCap', 'clComune', 'clProv', 'clSdi', 'clPec'].forEach(k => { if (frm[k] && !frm[k].value && prev[k]) frm[k].value = prev[k]; });
}
function newInvoice(o) {
  return Object.assign({ id: uid(), created: Date.now(), tipoDoc: 'TD01', num: '', date: today(), status: 'bozza', clTipo: 'privato', clSdi: '0000000',
    ivaDef: defaultIva(), lines: [], bollo: false, pay: '', scadenza: '', causale: '', att: [], log: [{ t: 'Bozza creata', at: Date.now() }] }, o);
}
/** Divide "Maria Grazia De Luca" in nome e cognome; riconosce ditte e condomini */
const PARTICELLE = ['de', 'di', 'da', 'del', 'della', 'delle', 'dei', 'degli', 'dal', 'dalla', 'dello', 'lo', 'la', 'li', 'le', 'van', 'von', 'mac', 'san', 'santa', 'dell'];
const AZIENDA_RE = /(^|\s)(s\.?r\.?l\.?s?|s\.?p\.?a\.?|s\.?n\.?c\.?|s\.?a\.?s\.?|soc\.?|societ\S*|condominio|cond\.|bar|ristorante|pizzeria|trattoria|hotel|albergo|b&b|studio|edil\S*|impiant\S*|costruzion\S*|termoidraulic\S*|idraulic\S*|immobiliar\S*|ditta|azienda|associazione|parrocchia|scuola|comune|cooperativa|coop\.?|group|service|servizi|f\.lli|fratelli|&|negozio|officina|autofficina|farmacia|panificio|macelleria)(\s|$)/i;
function splitName(full) {
  const s = full.trim().replace(/\s+/g, ' ');
  if (!s || AZIENDA_RE.test(s)) return { azienda: !!s, nome: '', cognome: '' };
  const p = s.split(' ');
  if (p.length === 1) return { azienda: false, nome: p[0], cognome: '' };
  let i = p.length - 1;
  while (i > 1 && PARTICELLE.includes(p[i - 1].toLowerCase().replace(/'$/, ''))) i--; // "De Luca", "Della Valle"
  return { azienda: false, nome: p.slice(0, i).join(' '), cognome: p.slice(i).join(' ') };
}
/** Fattura dalla bolla: cliente, lavori, manodopera e materiali già compilati */
function invFromBolla(b) {
  const j = b.jobId && getJob(b.jobId), q = j && j.quoteId && getQuote(j.quoteId);
  const ad = parseAddress(b.address || (j && j.address) || '');
  const nm = splitName(b.client || ''), isAz = nm.azienda;
  const iv = defaultIva();
  let lines;
  if (q) lines = (q.lines || []).filter(l => l.desc || num(l.price)).map(l => ({ desc: l.desc, qty: num(l.qty) || 1, unit: l.unit === 'a corpo' ? 'a corpo' : (l.unit || ''), price: num(l.price), iva: ({ forf: 'N2.2', occ: 'N1', '0': 'N1' }[q.iva] || q.iva || iv) }));
  else {
    const mins = bollaMin(b), mats = (b.lines || []).filter(l => l.desc).map(l => `${l.desc}${num(l.qty) > 1 ? ' (' + numIn(num(l.qty)) + ' ' + (l.unit || 'pz') + ')' : ''}`).join(', ');
    const desc = `${b.tipo || 'Intervento'} del ${fmtD(b.date)}${b.eseguiti ? ': ' + b.eseguiti : ''}${mats ? '. Materiali: ' + mats : ''}`;
    const gross = num(b.amount) || (j ? num(j.amount) : 0), rate = ivaRateOf(iv);
    lines = [{ desc, qty: 1, unit: '', price: r2(gross / (1 + rate / 100)), iva: iv }];
    if (!gross && mins && num(biz().rate)) lines = [{ desc, qty: Math.round(mins / 30) / 2, unit: 'h', price: num(biz().rate), iva: iv }];
  }
  const payMap = { 'Contanti': 'MP01', 'Bonifico': 'MP05', 'POS / Carta': 'MP08', 'Assegno': 'MP02' };
  const f = newInvoice({
    bollaId: b.id, jobId: b.jobId || '', clTipo: isAz ? 'azienda' : 'privato',
    clNome: isAz ? '' : nm.nome, clCognome: isAz ? '' : nm.cognome, clRagione: isAz ? b.client : '', nameCheck: true,
    clVia: ad.via, clCivico: ad.civico, clCap: ad.cap, clComune: ad.comune, clProv: ad.prov, clPec: '', lines,
    pay: payMap[b.pay || (j && j.payMethod)] || '', causale: `Intervento del ${fmtD(b.date)} - bolla di lavoro n. ${b.number}`
  });
  // dati fiscali del cliente già fatturato in passato
  const prev = db.fatture.filter(x => (invClientName(x) || '').toLowerCase() === (b.client || '').trim().toLowerCase()).pop();
  if (prev) ['clTipo', 'clNome', 'clCognome', 'clRagione', 'clCf', 'clPiva', 'clVia', 'clCivico', 'clCap', 'clComune', 'clProv', 'clSdi', 'clPec'].forEach(k => { if (prev[k]) f[k] = prev[k]; });
  if (invTotals(f).exempt > 77.47) f.bollo = true;
  return f;
}
const logInv = (f, t) => { (f.log = f.log || []).push({ t, at: Date.now() }); };

/* ---------- Azioni ---------- */
async function invDownload(f, kind) {
  let lib; try { lib = await loadJsPdf(); } catch (e) { if (kind !== 'xml') { alert('Non riesco a preparare il PDF. Apri l\'app una volta con internet attivo e riprova.'); return false; } }
  if (kind === 'xml') downloadBlob(new Blob([invXml(f)], { type: 'application/xml' }), invXmlName(f));
  else if (kind === 'pdf') downloadBlob(invPdf(f, lib), invPdfName(f));
  else if (kind === 'zip') {
    const enc = new TextEncoder(), files = [{ name: invXmlName(f), data: enc.encode(invXml(f)) }, { name: invPdfName(f), data: new Uint8Array(await invPdf(f, lib).arrayBuffer()) }];
    const b = f.bollaId && getBolla(f.bollaId);
    if (b) files.push({ name: pdfTx(bollaFileName(b)).replace(/^Bolla/, 'Rapportino - Bolla'), data: new Uint8Array(await bollaPdf(b, lib).arrayBuffer()) });
    for (const a of f.att || []) { const d = await attData(a); if (d) files.push({ name: 'Allegati/' + a.name.replace(/[\\/:*?"<>|]+/g, '_'), data: dataUrlBytes(d) }); }
    downloadBlob(makeZip(files), `Pacchetto ${invPdfName(f).replace(/\.pdf$/, '')}.zip`);
  }
  if (f.status === 'generata') { f.status = 'scaricata'; logInv(f, 'Scaricata'); }
  logInv(f, { xml: 'Scaricato XML', pdf: 'Scaricato PDF', zip: 'Scaricato pacchetto ZIP' }[kind]); save(); render();
  return true;
}
Object.assign(A, {
  moneyMode: m => { S.moneyMode = m; render(); },
  invFilter: k => { S.ifl = k; S.iShow = 0; render(); },
  moreInv: () => { S.iShow = (S.iShow || PAGE) + PAGE * 2; $('#list').innerHTML = invList(); },
  openInv: id => go({ invId: id }),
  editInv: id => invForm(getInv(id)),
  invFromBolla: id => {
    const b = getBolla(id); if (!b) return;
    const ex = bollaInv(b); if (ex) { A.openInv(ex.id); return; }
    const f = invFromBolla(b); db.fatture.push(f); save();
    go({ invId: f.id }); invForm(f);
  },
  genInv: async id => {
    const f = getInv(id); if (!f) return;
    const c = invCheck(f);
    if (c.err.length) { toast('Completa i dati segnati in rosso'); render(); return; }
    if (c.warn.length && !(await askConfirm('Generare la fattura?', 'Ci sono avvisi da controllare:\n• ' + c.warn.join('\n• '), 'Genera comunque', 'Torna a controllare'))) return;
    if (!f.num) f.num = String(nextInvNum(invYear(f), f));
    f.prog = nextProg(); f.status = 'generata'; f.dirty = false; f.genAt = Date.now();
    logInv(f, `Generata (n. ${invLabel(f)}, file ${invXmlName(f)})`); save(); render();
    toast(`Fattura n. ${invLabel(f)} generata: ora scarica i file`);
  },
  xmlInv: id => { const f = getInv(id); if (f) invDownload(f, 'xml'); },
  pdfInv: id => { const f = getInv(id); if (f) invDownload(f, 'pdf'); },
  zipInv: id => { const f = getInv(id); if (f) invDownload(f, 'zip'); },
  sharePdfInv: async id => {
    const f = getInv(id); if (!f) return;
    let lib; try { lib = await loadJsPdf(); } catch (e) { alert('Non riesco a preparare il PDF.'); return; }
    await shareBlob(invPdf(f, lib), invPdfName(f), 'application/pdf'); logInv(f, 'PDF di cortesia condiviso'); save();
  },
  invSent: id => { const f = getInv(id); if (!f) return; if (f.dirty) { toast('Hai modificato la fattura: rigenera e riscarica i file prima'); return; } f.status = 'commercialista'; logInv(f, 'Inviata al commercialista'); save(); render(); },
  invIssued: async id => {
    const f = getInv(id); if (!f) return;
    if (!(await askConfirm('Segnare come emessa?', 'Fallo solo dopo aver verificato che lo SdI l\'ha accettata (ricevuta di consegna o di impossibilità di recapito). Dopo non si potrà più modificare.', 'Sì, è emessa', 'Annulla'))) return;
    f.status = 'emessa'; logInv(f, 'Emessa: esito SdI verificato'); save(); render();
  },
  invRejected: async id => {
    const f = getInv(id); if (!f) return;
    if (!(await askConfirm('Fattura scartata dallo SdI?', 'Potrai correggerla e rigenerarla. Se la rinvii entro 5 giorni dallo scarto puoi mantenere numero e data.', 'Sì, scartata', 'Annulla'))) return;
    f.status = 'scartata'; logInv(f, 'Scartata dallo SdI'); save(); render();
  },
  creditNote: async id => {
    const f = getInv(id); if (!f) return;
    if (!(await askConfirm('Creare una nota di credito?', `Storna la fattura n. ${invLabel(f)}: poi potrai emettere una nuova fattura corretta.`, 'Crea nota di credito', 'Annulla'))) return;
    const nc = newInvoice(JSON.parse(JSON.stringify({ ...f, id: uid(), created: Date.now(), tipoDoc: 'TD04', num: '', date: today(), status: 'bozza', prog: '', att: [], conservata: false,
      ref: { num: invLabel(f), date: f.date }, causale: `Storno fattura n. ${invLabel(f)} del ${fmtD(f.date)}`, log: [{ t: `Nota di credito della fattura n. ${invLabel(f)}`, at: Date.now() }] })));
    db.fatture.push(nc); save(); A.openInv(nc.id);
  },
  invCons: id => { const f = getInv(id); if (!f) return; f.conservata = !f.conservata; logInv(f, f.conservata ? 'Conservazione a norma verificata' : 'Conservazione: verifica tolta'); save(); render(); },
  invAttDel: v => { const [id, i] = v.split(':'); const f = getInv(id); if (!f || locked(f)) return; const a = f.att.splice(+i, 1)[0]; if (a && a.id) idbDel('att:' + a.id).catch(() => {}); save(); render(); },
  delInv: async id => {
    const f = getInv(id); if (!f) return;
    if (!(await askConfirm(f.status === 'bozza' ? 'Eliminare la bozza?' : 'Eliminare la fattura?', f.status === 'bozza' ? 'La bozza verrà eliminata.' : `È l'ultima numerata (n. ${invLabel(f)}) e non è ancora stata inviata: il numero tornerà libero.`))) return;
    db.fatture = db.fatture.filter(x => x !== f); save(); A.back(); toast('Eliminata');
  }
});
// allegati
document.addEventListener('change', async e => {
  const inp = e.target.closest && e.target.closest('input[data-att]'); if (!inp) return;
  const f = getInv(inp.dataset.att); if (!f || locked(f)) return;
  for (const file of inp.files) {
    let data = await new Promise(r => { const fr = new FileReader(); fr.onload = () => r(fr.result); fr.readAsDataURL(file); });
    let name = file.name, type = file.type;
    if (/^image\//.test(type) && !/gif|svg/.test(type)) { // foto: lato massimo 1600 px, JPEG (~200-400 KB)
      try { data = await shrinkImage(data, 1600); type = 'image/jpeg'; name = name.replace(/\.\w+$/, '') + '.jpg'; } catch (e) {}
    } else if (file.size > 5 * 1048576) { alert(`"${file.name}" è troppo grande (massimo 5 MB).`); continue; }
    const id = uid();
    try { await idbSet('att:' + id, data); } catch (e) { alert('Impossibile salvare l\'allegato.'); continue; }
    (f.att = f.att || []).push({ id, name, type, size: Math.round(data.length * 0.75) });
  }
  logInv(f, 'Allegati aggiornati'); save(); render();
});

// Allegati salvati dentro i dati (versione precedente): spostati nell'archivio a parte
setTimeout(async () => {
  if (!dbReady) return;
  let moved = 0;
  for (const f of db.fatture || []) for (const a of f.att || []) if (a.data) { try { a.id = a.id || uid(); await idbSet('att:' + a.id, a.data); delete a.data; moved++; } catch (e) {} }
  if (moved) save();
}, 2500);
