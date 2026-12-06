// Relay: se ejecuta en GitHub Actions (u otro servidor) y empuja datos a tu Worker.
//  - BCV: Cloudflare no puede leerlo (error 526, certificado inválido). Aquí SÍ se puede,
//    porque el bypass del certificado se limita a ESE host.
//  - USDT: intenta WaveSoft desde esta IP (puede que aquí no dé 400).
// Variables de entorno: WORKER_URL, INGEST_TOKEN, WAVESOFT_KEY
import https from 'node:https';

const { WORKER_URL, INGEST_TOKEN } = process.env;
const WAVESOFT_KEY = (process.env.WAVESOFT_KEY || '').trim().replace(/^["']|["']$/g, '');
if (!WORKER_URL || !INGEST_TOKEN) {
  console.error('Faltan WORKER_URL o INGEST_TOKEN');
  process.exit(1);
}

const num = (v) => {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : 0;
};

// HTTPS que ignora el certificado inválido SOLO para el host indicado
function getInsecure(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      { rejectUnauthorized: false, timeout: 20000, headers: { 'User-Agent': 'Mozilla/5.0' } },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => resolve({ status: res.statusCode, body: data }));
      }
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

const rateIn = (html, id) => {
  const m = html.match(new RegExp(`id="${id}"[\\s\\S]*?<strong>\\s*([\\d.,]+)\\s*</strong>`));
  return m ? num(m[1].replace(',', '.')) : 0;
};

async function getBcv() {
  const { status, body } = await getInsecure('https://www.bcv.org.ve/');
  if (status !== 200) throw new Error(`BCV HTTP ${status}`);
  const d = body.match(/date-display-single[^>]*content="(\d{4}-\d{2}-\d{2})/);
  const bcv = { usd: rateIn(body, 'dolar'), eur: rateIn(body, 'euro'), valueDate: d ? d[1] : null };
  if (!(bcv.usd > 0) || !bcv.valueDate) throw new Error('BCV: no se pudo leer tasa o Fecha Valor (¿cambió el HTML?)');
  return bcv;
}

async function getUsdt() {
  const res = await fetch('https://wavesoft.cloud/api/v1/p2p?fiat=VES', {
    headers: { Authorization: `Bearer ${WAVESOFT_KEY}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`WaveSoft HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const j = await res.json();
  const m = (j.markets || []).find((x) => x.fiat === 'VES');
  const v = num(m?.referencePrice);
  if (!(v > 0)) throw new Error('WaveSoft: sin referencePrice para VES');
  return v;
}

const payload = {};
const [bcv, usdt] = await Promise.allSettled([getBcv(), getUsdt()]);
if (bcv.status === 'fulfilled') payload.bcv = bcv.value;
else console.log('BCV falló:', String(bcv.reason));
if (usdt.status === 'fulfilled') payload.usdt = usdt.value;
else console.log('USDT falló:', String(usdt.reason));

console.log('Enviando:', Object.keys(payload).join(', ') || '(nada)', JSON.stringify(payload));
if (!Object.keys(payload).length) process.exit(1); // la ejecución sale en rojo en GitHub

const res = await fetch(`${WORKER_URL.replace(/\/$/, '')}/ingest`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${INGEST_TOKEN}`, 'Content-Type': 'application/json' },
  body: JSON.stringify(payload),
});
console.log('Worker /ingest ->', res.status);
if (!res.ok) process.exit(1);
