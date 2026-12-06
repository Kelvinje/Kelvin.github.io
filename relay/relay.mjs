// Relay: se ejecuta en GitHub Actions (u otro servidor) y empuja datos a tu Worker.
//  - BCV: Cloudflare no puede leerlo (error 526, certificado inválido). Aquí SÍ se puede,
//    porque el bypass del certificado se limita a ESE host.
//  - USDT: intenta WaveSoft desde esta IP (puede que aquí no dé 400).
// Variables de entorno: WORKER_URL, INGEST_TOKEN, WAVESOFT_KEY
import https from 'node:https';

const cleanEnv = (val) => (val || '').trim().replace(/^["']|["']$/g, '').trim();

const WORKER_URL = cleanEnv(process.env.WORKER_URL);
const INGEST_TOKEN = cleanEnv(process.env.INGEST_TOKEN);
const WAVESOFT_KEY = cleanEnv(process.env.WAVESOFT_KEY);

if (!WORKER_URL || !INGEST_TOKEN) {
  console.error('Faltan WORKER_URL o INGEST_TOKEN');
  process.exit(1);
}

// Convierte strings tipo "1.234,56", "1234.56" o "1.234.56" a Number limpio
const parseVeNumber = (raw) => {
  if (raw == null) return 0;
  let s = String(raw).trim().replace(/[^\d.,-]/g, '');
  if (!s) return 0;

  if (s.includes(',') && s.includes('.')) {
    if (s.lastIndexOf(',') > s.lastIndexOf('.')) {
      // Formato latino: 1.234,56 -> 1234.56
      s = s.replace(/\./g, '').replace(',', '.');
    } else {
      // Formato anglosajón: 1,234.56 -> 1234.56
      s = s.replace(/,/g, '');
    }
  } else if (s.includes(',')) {
    const parts = s.split(',');
    // Si hay una sola coma y 1-4 decimales, es decimal; si hay varias, son miles
    if (parts.length === 2 && parts[1].length <= 8) {
      s = s.replace(',', '.');
    } else {
      s = s.replace(/,/g, '');
    }
  } else if (s.includes('.')) {
    const parts = s.split('.');
    // Si tiene más de un punto (ej. 1.090.50), quita todos menos el último como decimal
    if (parts.length > 2) {
      const dec = parts.pop();
      s = parts.join('') + '.' + dec;
    }
  }

  const n = parseFloat(s);
  return Number.isFinite(n) ? n : 0;
};

const num = (v) => parseVeNumber(v);

// HTTPS que ignora el certificado inválido SOLO para el host indicado
function getInsecure(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      {
        rejectUnauthorized: false,
        timeout: 20000,
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'es-VE,es;q=0.9,en;q=0.8',
          Connection: 'close',
        },
      },
      (res) => {
        // Manejar redirecciones 301/302 si el BCV redirige
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          const nextUrl = new URL(res.headers.location, url).toString();
          res.resume();
          return getInsecure(nextUrl).then(resolve, reject);
        }

        let data = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (data += c));
        res.on('end', () => resolve({ status: res.statusCode, body: data }));
      }
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

function rateIn(html, id) {
  const idx = html.search(new RegExp(`id=["']${id}["']`, 'i'));
  if (idx === -1) return 0;

  // Toma un fragmento amplio desde el id para no cortar antes de </strong>
  const chunk = html.slice(idx, idx + 1800);

  // 1) Busca todos los <strong> dentro del bloque y elige el número decimal (> 0)
  const strongs = [...chunk.matchAll(/<strong[^>]*>([\s\S]*?)<\/strong>/gi)];
  for (const m of strongs) {
    const rawText = m[1].replace(/<[^>]+>/g, '').trim();
    if (/[.,]\d+/.test(rawText)) {
      const val = parseVeNumber(rawText);
      if (val > 0) return val;
    }
  }

  // 2) Si ningún <strong> tuvo decimal explícito, toma el primer <strong> con número válido
  for (const m of strongs) {
    const rawText = m[1].replace(/<[^>]+>/g, '').trim();
    const val = parseVeNumber(rawText);
    if (val > 0) return val;
  }

  return 0;
}

function extractValueDate(html) {
  // 1) Atributo content="YYYY-MM-DD" en date-display-single
  const isoAttr = html.match(/date-display-single[^>]*content=["'](\d{4}-\d{2}-\d{2})["']/i);
  if (isoAttr) return isoAttr[1];

  // 2) Cualquier content="YYYY-MM-DD" cerca de "Fecha Valor"
  const nearDateValor = html.match(/Fecha\s*Valor[\s\S]{0,400}?content=["'](\d{4}-\d{2}-\d{2})["']/i);
  if (nearDateValor) return nearDateValor[1];

  // 3) Fecha en formato DD/MM/YYYY o DD-MM-YYYY cerca de "Fecha Valor"
  const dmyMatch = html.match(/Fecha\s*Valor[\s\S]{0,400}?(\d{2})[/-](\d{2})[/-](\d{4})/i);
  if (dmyMatch) {
    const [, dd, mm, yyyy] = dmyMatch;
    return `${yyyy}-${mm}-${dd}`;
  }

  // 4) Fecha en español tipo "Lunes, 07 Diciembre 2026" o "07 Diciembre 2026"
  const months = {
    enero: '01',
    febrero: '02',
    marzo: '03',
    abril: '04',
    mayo: '05',
    junio: '06',
    julio: '07',
    agosto: '08',
    septiembre: '09',
    setiembre: '09',
    octubre: '10',
    noviembre: '11',
    diciembre: '12',
  };
  const esDate = html.match(
    /Fecha\s*Valor[\s\S]{0,400}?(\d{1,2})\s+(?:de\s+)?(enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|setiembre|octubre|noviembre|diciembre)(?:\s+de)?\s+(\d{4})/i
  );
  if (esDate) {
    const day = esDate[1].padStart(2, '0');
    const month = months[esDate[2].toLowerCase()];
    const year = esDate[3];
    if (month) return `${year}-${month}-${day}`;
  }

  return null;
}

async function getBcv() {
  const { status, body } = await getInsecure('https://www.bcv.org.ve/');
  if (status !== 200) throw new Error(`BCV HTTP ${status}`);

  const usd = rateIn(body, 'dolar');
  const eur = rateIn(body, 'euro');
  const valueDate = extractValueDate(body);

  if (!(usd > 0) || !valueDate) {
    const snippet = body.replace(/\s+/g, ' ').slice(0, 300);
    throw new Error(
      `BCV: no se pudo leer tasa o Fecha Valor (usd=${usd}, eur=${eur}, fecha=${valueDate}, htmlLen=${body.length}, inicio="${snippet}")`
    );
  }

  return { usd, eur, valueDate };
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
if (!Object.keys(payload).length) process.exit(1);

const ingestUrl = `${WORKER_URL.replace(/\/+$/, '')}/ingest`;
const res = await fetch(ingestUrl, {
  method: 'POST',
  headers: { Authorization: `Bearer ${INGEST_TOKEN}`, 'Content-Type': 'application/json' },
  body: JSON.stringify(payload),
});
console.log('Worker /ingest ->', res.status);
if (!res.ok) process.exit(1);
