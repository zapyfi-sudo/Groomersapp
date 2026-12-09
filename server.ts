import express from 'express';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = Number(process.env.PORT) || 3000;

app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

// CORS middleware to ensure seamless requests from iframe preview and all client origins
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, PATCH, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Authorization');
  if (req.method === 'OPTIONS') {
    res.sendStatus(200);
    return;
  }
  next();
});

// Persistent server-side data directory
const DATA_DIR = path.resolve(__dirname, 'data');
const DB_FILE = path.resolve(DATA_DIR, 'businesses.json');

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

export interface StoredBusiness {
  businessId: string;
  config: any;
  pets?: any[];
  appointments?: any[];
  bookedRetentions?: string[];
  sales?: any[];
  updatedAt: string;
}

function cleanString(str?: string): string {
  if (!str) return '';
  return str
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9_-]/g, ''); // Preserve alphanumeric, hyphens and underscores
}

function toServerDateKey(raw?: string): string | null {
  if (!raw) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  const clean = trimmed
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');

  if (clean === 'hoy' || clean === 'today' || clean === 'hoje') {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  }

  const isoMatch = clean.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[t\s].*)?$/i);
  if (isoMatch) {
    return `${isoMatch[1]}-${isoMatch[2].padStart(2, '0')}-${isoMatch[3].padStart(2, '0')}`;
  }

  const slashMatch = clean.match(/^(\d{1,4})\/(\d{1,2})\/(\d{1,4})$/);
  if (slashMatch) {
    if (slashMatch[1].length === 4) {
      return `${slashMatch[1]}-${slashMatch[2].padStart(2, '0')}-${slashMatch[3].padStart(2, '0')}`;
    }
    const year = slashMatch[3].length === 2 ? `20${slashMatch[3]}` : slashMatch[3];
    return `${year}-${slashMatch[2].padStart(2, '0')}-${slashMatch[1].padStart(2, '0')}`;
  }

  const months: Record<string, string> = {
    enero: '01', ene: '01', january: '01', jan: '01', janeiro: '01',
    febrero: '02', feb: '02', february: '02', fevereiro: '02', fev: '02',
    marzo: '03', mar: '03', march: '03', marco: '03',
    abril: '04', abr: '04', april: '04', apr: '04',
    mayo: '05', may: '05', maio: '05', mai: '05',
    junio: '06', jun: '06', june: '06', junho: '06',
    julio: '07', jul: '07', july: '07', julho: '07',
    agosto: '08', ago: '08', august: '08', aug: '08',
    septiembre: '09', setiembre: '09', sept: '09', sep: '09', set: '09', september: '09', setembro: '09',
    octubre: '10', oct: '10', october: '10', outubro: '10', out: '10',
    noviembre: '11', nov: '11', november: '11', novembro: '11',
    diciembre: '12', dic: '12', december: '12', dec: '12', dezembro: '12', dez: '12'
  };

  const textMatch = clean.match(/(\d{1,2})\s+(?:de\s+)?([a-z]+)\.?(?:\s*,?\s*(?:de\s+)?(\d{4}))?/i);
  if (textMatch) {
    const day = textMatch[1].padStart(2, '0');
    const month = months[textMatch[2]];
    const year = textMatch[3] || String(new Date().getFullYear());
    if (month) return `${year}-${month}-${day}`;
  }

  const enTextMatch = clean.match(/([a-z]+)\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:\s*,?\s*(\d{4}))?/i);
  if (enTextMatch) {
    const month = months[enTextMatch[1]];
    const day = enTextMatch[2].padStart(2, '0');
    const year = enTextMatch[3] || String(new Date().getFullYear());
    if (month) return `${year}-${month}-${day}`;
  }

  return null;
}

function isServerAptConsumingQuota(apt: any): boolean {
  if (!apt) return false;
  const st = String(apt.status || '').toLowerCase().trim();
  const lbl = String(apt.statusLabel || '').toUpperCase().trim();
  return (
    st !== 'cancelada' &&
    st !== 'cancelled' &&
    st !== 'rechazada' &&
    st !== 'anulada' &&
    lbl !== 'CANCELADA' &&
    lbl !== 'CANCELLED' &&
    lbl !== 'RECHAZADA' &&
    lbl !== 'ANULADA'
  );
}

const MAX_SERVER_SLOT_CAPACITY = 100;

function getServerSlotBookingCapacity(config: any): number {
  if (!config || config.allowMultipleBookingsPerSlot !== true) {
    return 1;
  }
  const rawMax = Number(
    config.maxBookingsPerSlot ?? config.simultaneousCapacity ?? config.maxSimultaneousAppointments ?? 2
  );
  if (!Number.isFinite(rawMax)) return 2;
  return Math.max(2, Math.min(MAX_SERVER_SLOT_CAPACITY, Math.floor(rawMax)));
}

function parseServerTimeToMinutes(timeStr?: string): number | null {
  if (!timeStr) return null;
  const clean = String(timeStr).trim().toLowerCase().replace(/\s*hs$/i, '').trim();
  if (!clean) return null;
  const isPM = clean.includes('pm') || clean.includes('p.m');
  const isAM = clean.includes('am') || clean.includes('a.m');
  const numericPart = clean.replace(/[a-z.\s]/gi, '');
  const parts = numericPart.split(':');
  if (parts.length === 0 || !parts[0]) return null;
  let hours = parseInt(parts[0], 10);
  const mins = parts[1] ? parseInt(parts[1], 10) : 0;
  if (!Number.isFinite(hours) || !Number.isFinite(mins)) return null;
  if (isPM && hours < 12) hours += 12;
  if (isAM && hours === 12) hours = 0;
  return hours * 60 + mins;
}

function getServerAptDurationMinutes(apt: any, config: any): number {
  const explicit = Number(apt?.serviceDurationMin);
  if (Number.isFinite(explicit) && explicit > 0) {
    return Math.max(15, Math.floor(explicit));
  }
  const targetName = String(apt?.serviceName || '').toLowerCase().trim();
  if (targetName && Array.isArray(config?.services)) {
    const matched = config.services.find(
      (s: any) => s && String(s.name || '').toLowerCase().trim() === targetName
    );
    const dur = Number(matched?.durationMin);
    if (Number.isFinite(dur) && dur > 0) {
      return Math.max(15, Math.floor(dur));
    }
  }
  return 60;
}

function getServerWeekdayLetter(targetDate?: string): string | null {
  const dateKey = toServerDateKey(targetDate);
  if (!dateKey) return null;
  const letters = ['D', 'L', 'M', 'X', 'J', 'V', 'S'];
  const [y, m, d] = dateKey.split('-').map((n) => parseInt(n, 10));
  const dt = new Date(y, m - 1, d);
  if (isNaN(dt.getTime())) return null;
  return letters[dt.getDay()];
}

function getServerWorkingDays(config: any): string[] {
  const validLetters = new Set(['L', 'M', 'X', 'J', 'V', 'S', 'D']);
  if (Array.isArray(config?.activeDays) && config.activeDays.length > 0) {
    const valid = config.activeDays.filter((d: any) => typeof d === 'string' && validLetters.has(d));
    if (valid.length > 0) return valid;
  }
  return ['L', 'M', 'X', 'J', 'V', 'S'];
}

function resolveServerScheduleForDate(config: any, targetDate?: string) {
  const dayLetter = getServerWeekdayLetter(targetDate);
  const activeDays = getServerWorkingDays(config);
  if (dayLetter && !activeDays.includes(dayLetter)) {
    return { isWorkingDay: false, hasDoubleShift: false };
  }

  const customDay =
    config?.customizeHoursByDay === true &&
    dayLetter &&
    config?.customHoursByDay &&
    config.customHoursByDay[dayLetter]
      ? config.customHoursByDay[dayLetter]
      : null;

  if (customDay) {
    const hasDouble =
      Boolean(customDay.hasDoubleShift) &&
      Boolean(customDay.morningOpen && customDay.morningClose && customDay.afternoonOpen && customDay.afternoonClose);
    return {
      isWorkingDay: true,
      hasDoubleShift: hasDouble,
      openTime: customDay.openTime || customDay.morningOpen || config?.openTime || '08:00',
      closeTime: customDay.closeTime || customDay.afternoonClose || customDay.morningClose || config?.closeTime || '19:00',
      morningOpen: customDay.morningOpen || customDay.openTime || '08:00',
      morningClose: customDay.morningClose || '12:30',
      lunchStart: customDay.lunchStart || customDay.morningClose || '12:30',
      lunchEnd: customDay.lunchEnd || customDay.afternoonOpen || '13:30',
      afternoonOpen: customDay.afternoonOpen || '14:00',
      afternoonClose: customDay.afternoonClose || customDay.closeTime || '19:30'
    };
  }

  const hasDouble =
    Boolean(config?.hasDoubleShift) &&
    Boolean(config?.morningOpen && config?.morningClose && config?.afternoonOpen && config?.afternoonClose);
  return {
    isWorkingDay: true,
    hasDoubleShift: hasDouble,
    openTime: config?.openTime || config?.morningOpen || '08:00',
    closeTime: !hasDouble
      ? (config?.closeTime || config?.afternoonClose || config?.morningClose || '19:00')
      : (config?.closeTime || config?.afternoonClose || '19:30'),
    morningOpen: config?.morningOpen || config?.openTime || '08:00',
    morningClose: config?.morningClose || '12:30',
    lunchStart: config?.lunchStart || config?.morningClose || '12:30',
    lunchEnd: config?.lunchEnd || config?.afternoonOpen || '13:30',
    afternoonOpen: config?.afternoonOpen || '14:00',
    afternoonClose: config?.afternoonClose || config?.closeTime || '19:30'
  };
}

function validateServerSpecificTimeSlot(
  config: any,
  targetDate?: string,
  timeStr?: string,
  durationMin: number = 60
): { valid: boolean; code?: 'CLOSED_DAY' | 'OUTSIDE_HOURS'; error?: string } {
  const startMins = parseServerTimeToMinutes(timeStr);
  if (startMins === null) {
    return { valid: true };
  }
  const dur = Math.max(15, Math.floor(durationMin || 60));
  const endMins = startMins + dur;
  const resolved = resolveServerScheduleForDate(config, targetDate);

  if (!resolved.isWorkingDay) {
    return {
      valid: false,
      code: 'CLOSED_DAY',
      error: 'El negocio no atiende en la fecha seleccionada.'
    };
  }

  if (resolved.hasDoubleShift) {
    const mStart = parseServerTimeToMinutes(resolved.morningOpen) ?? 480;
    const mEnd = parseServerTimeToMinutes(resolved.morningClose) ?? 750;
    const aStart = parseServerTimeToMinutes(resolved.afternoonOpen) ?? 840;
    const aEnd = parseServerTimeToMinutes(resolved.afternoonClose) ?? 1170;
    const lStart = parseServerTimeToMinutes(resolved.lunchStart) ?? mEnd;
    const lEnd = parseServerTimeToMinutes(resolved.lunchEnd) ?? aStart;

    if (lEnd > lStart && startMins < lEnd && endMins > lStart) {
      return {
        valid: false,
        code: 'OUTSIDE_HOURS',
        error: 'El horario seleccionado coincide con la pausa de almuerzo.'
      };
    }

    const inMorning = startMins >= mStart && endMins <= mEnd;
    const inAfternoon = startMins >= aStart && endMins <= aEnd;
    if (!inMorning && !inAfternoon) {
      return {
        valid: false,
        code: 'OUTSIDE_HOURS',
        error: 'El horario seleccionado está fuera del horario de atención del negocio.'
      };
    }
    return { valid: true };
  }

  const openMins = parseServerTimeToMinutes(resolved.openTime) ?? 480;
  const closeMins = parseServerTimeToMinutes(resolved.closeTime) ?? 1140;
  if (startMins < openMins || endMins > closeMins) {
    return {
      valid: false,
      code: 'OUTSIDE_HOURS',
      error: 'El horario seleccionado está fuera del horario de atención del negocio.'
    };
  }

  return { valid: true };
}

function checkServerSlotOverlapAvailability(
  config: any,
  appointments: any[],
  targetApt: any,
  excludeAppointmentId?: string
): { available: boolean; limit: number; occupied: number; remaining: number } {
  const limit = getServerSlotBookingCapacity(config);
  const startMins = parseServerTimeToMinutes(targetApt?.time);
  if (startMins === null) {
    return { available: true, limit, occupied: 0, remaining: limit };
  }
  const targetDuration = getServerAptDurationMinutes(targetApt, config);
  const endMins = startMins + targetDuration;
  const targetDateKey = toServerDateKey(targetApt?.date);
  const seenIds = new Set<string>();
  let occupied = 0;

  for (const a of appointments || []) {
    if (!a) continue;
    if (excludeAppointmentId && a.id === excludeAppointmentId) continue;
    if (a.id) {
      if (seenIds.has(a.id)) continue;
      seenIds.add(a.id);
    }
    if (!isServerAptConsumingQuota(a)) continue;
    if (!String(a.time || '').trim()) continue;
    const aKey = toServerDateKey(a.date);
    const sameDate = targetDateKey && aKey
      ? aKey === targetDateKey
      : Boolean(a.date && targetApt?.date && String(a.date).trim() === String(targetApt.date).trim());
    if (!sameDate) continue;

    const aStart = parseServerTimeToMinutes(a.time);
    if (aStart === null) continue;
    const aEnd = aStart + getServerAptDurationMinutes(a, config);
    if (startMins < aEnd && endMins > aStart) {
      occupied++;
    }
  }

  const remaining = Math.max(0, limit - occupied);
  return { available: occupied < limit, limit, occupied, remaining };
}

function getServerDailyQuotaAvailability(config: any, appointments: any[], targetDate?: string) {
  const dateKey = toServerDateKey(targetDate);
  const letters = ['D', 'L', 'M', 'X', 'J', 'V', 'S'];
  let dayLetter: string | null = null;
  if (dateKey) {
    const [y, m, d] = dateKey.split('-').map((n) => parseInt(n, 10));
    const dt = new Date(y, m - 1, d);
    if (!isNaN(dt.getTime())) dayLetter = letters[dt.getDay()];
  }

  const activeDays: string[] =
    Array.isArray(config?.activeDays) && config.activeDays.length > 0
      ? config.activeDays
      : ['L', 'M', 'X', 'J', 'V', 'S'];

  if (dayLetter && !activeDays.includes(dayLetter)) {
    return { isWorkingDay: false, limit: 0, occupied: 0, remaining: 0, isFull: true };
  }

  let limit = Number(config?.dailyMaxAppointments);
  if (!Number.isFinite(limit) || limit < 1) limit = 10;
  limit = Math.floor(limit);

  if (dayLetter && config?.dailyQuotaByDay && config.dailyQuotaByDay[dayLetter] !== undefined) {
    const custom = Number(config.dailyQuotaByDay[dayLetter]);
    if (Number.isFinite(custom) && custom >= 0) {
      limit = Math.floor(custom);
    }
  }

  if (limit <= 0) {
    return { isWorkingDay: false, limit: 0, occupied: 0, remaining: 0, isFull: true };
  }

  let occupied = 0;
  for (const a of appointments || []) {
    if (!isServerAptConsumingQuota(a)) continue;
    const aKey = toServerDateKey(a.date);
    if (dateKey && aKey) {
      if (aKey === dateKey) occupied++;
    } else if (a.date && targetDate && String(a.date).trim() === String(targetDate).trim()) {
      occupied++;
    }
  }

  const remaining = Math.max(0, limit - occupied);
  return { isWorkingDay: true, limit, occupied, remaining, isFull: remaining <= 0 };
}

function readDb(): Record<string, StoredBusiness> {
  let db: Record<string, StoredBusiness> = {};
  try {
    if (fs.existsSync(DB_FILE)) {
      const content = fs.readFileSync(DB_FILE, 'utf-8');
      if (content.trim()) {
        db = JSON.parse(content);
      }
    }
  } catch (err) {
    console.error('Error reading businesses.json:', err);
  }

  // Ensure default primary business exists in db
  if (!db['biz_main']) {
    db['biz_main'] = {
      businessId: 'biz_main',
      config: {
        id: 'biz_main',
        name: 'Groomer Aida',
        bookingSlug: 'luna',
        currency: 'USD',
        phonePrefix: '+54',
        address: 'Av. Siempre Viva 742',
        phone: '+54 11 4455-6677'
      },
      appointments: [],
      pets: [],
      bookedRetentions: [],
      updatedAt: new Date().toISOString()
    };
  }
  return db;
}

function writeDb(data: Record<string, StoredBusiness>): void {
  try {
    fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2), 'utf-8');
  } catch (err) {
    console.error('Error writing businesses.json:', err);
  }
}

function extractSlug(str?: string): string {
  if (!str) return '';
  const clean = str.trim().split('?')[0].split('#')[0];
  const parts = clean.split('/').filter(Boolean);
  return parts[parts.length - 1] || '';
}

function slugifyHyphen(str?: string): string {
  if (!str) return '';
  return str
    .toString()
    .toLowerCase()
    .trim()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
}

// Find business by exact businessId, config.id, bookingSlug, or name
function findBusiness(idOrSlug: string, db: Record<string, StoredBusiness>): StoredBusiness | null {
  if (!idOrSlug) return null;
  const raw = idOrSlug.trim();
  const rawClean = cleanString(raw);
  const rawSlugified = slugifyHyphen(raw);
  const extracted = extractSlug(raw);
  const targetClean = cleanString(extracted) || rawClean;

  // 1. Direct ID match
  if (db[raw]) return db[raw];
  if (db[rawClean]) return db[rawClean];
  if (db[targetClean]) return db[targetClean];

  const all = Object.values(db);

  // 2. Check businessId or config.id exact match
  const matchId = all.find(
    (b) =>
      b.businessId === raw ||
      b.config?.id === raw ||
      cleanString(b.businessId) === rawClean ||
      cleanString(b.config?.id) === rawClean ||
      cleanString(b.businessId) === targetClean
  );
  if (matchId) return matchId;

  // 3. Check bookingSlug and reviewSlug (matching raw, cleanString, extracted, or hyphen-slugified)
  const matchSlug = all.find((b) => {
    const candidates = [b.config?.bookingSlug, b.config?.reviewSlug].filter(Boolean);
    return candidates.some((rawSlug) => {
      const cleanRawSlug = cleanString(rawSlug);
      const cleanExtracted = cleanString(extractSlug(rawSlug));
      const slugifiedCand = slugifyHyphen(extractSlug(rawSlug) || rawSlug);
      return (
        rawSlug === raw ||
        rawSlug === extracted ||
        cleanRawSlug === rawClean ||
        cleanRawSlug === targetClean ||
        cleanExtracted === rawClean ||
        cleanExtracted === targetClean ||
        (Boolean(rawSlugified) && Boolean(slugifiedCand) && slugifiedCand === rawSlugified)
      );
    });
  });
  if (matchSlug) return matchSlug;

  // 4. Exact clean name match (exact match only, never loose substring)
  const matchName = all.find((b) => {
    const nameClean = cleanString(b.config?.name);
    const nameSlugified = slugifyHyphen(b.config?.name);
    return (
      (nameClean &&
        (nameClean === rawClean ||
          nameClean === targetClean ||
          nameClean.replace(/[-_]/g, '') === rawClean.replace(/[-_]/g, ''))) ||
      (Boolean(nameSlugified) && Boolean(rawSlugified) && nameSlugified === rawSlugified)
    );
  });
  if (matchName) return matchName;

  // 5. Explicit biz_main aliases only (never hijack real slugs or unknown links)
  if (all.length > 0 && targetClean === 'bizmain') {
    return db['biz_main'] || null;
  }

  return null;
}

// API Routes
app.get('/api/businesses', (_req, res) => {
  const db = readDb();
  const list = Object.values(db).map((b) => ({
    businessId: b.businessId,
    name: b.config?.name,
    address: b.config?.address,
    slug: b.config?.bookingSlug,
    reviewSlug: b.config?.reviewSlug,
    language: b.config?.language,
    updatedAt: b.updatedAt
  }));
  res.json({ businesses: list });
});

// Slug availability check across persisted businesses
app.get('/api/slugs/:slug/check', (req, res) => {
  res.header('Cache-Control', 'no-cache, no-store, must-revalidate');
  const rawSlug = String(req.params.slug || '').trim();
  const currentBusinessId = String(req.query.businessId || '').trim();
  const ownerUid = String(req.query.userId || '').trim();
  const ownerEmail = String(req.query.email || '').trim().toLowerCase();
  const hintName = String(req.query.businessName || '').trim().toLowerCase();
  const targetClean = cleanString(extractSlug(rawSlug) || rawSlug);
  const targetHyphen = slugifyHyphen(extractSlug(rawSlug) || rawSlug);

  if (!targetClean) {
    res.json({ available: false });
    return;
  }

  const db = readDb();
  for (const b of Object.values(db)) {
    const recBizId = String(b.businessId || '').trim();
    const recCfgId = String(b.config?.id || '').trim();
    if (currentBusinessId && (recBizId === currentBusinessId || recCfgId === currentBusinessId)) {
      continue;
    }

    // Legacy UID-keyed record for same owner + same business name/slug (never merge distinct biz_... SaaS accounts)
    const isLegacyNonBiz = recBizId && !recBizId.startsWith('biz_') && recBizId !== 'default';
    const recUid = String(b.config?.userId || '').trim();
    const recEmail = String(b.config?.email || '').trim().toLowerCase();
    const recName = String(b.config?.name || '').trim().toLowerCase();
    if (
      isLegacyNonBiz &&
      ((ownerUid && (recBizId === ownerUid || (recUid && recUid === ownerUid))) ||
        (ownerEmail && recEmail && recEmail === ownerEmail)) &&
      hintName &&
      recName === hintName
    ) {
      continue;
    }

    const candidates = [b.config?.bookingSlug, b.config?.reviewSlug].filter(Boolean);
    const conflict = candidates.some((cand) => {
      const cClean = cleanString(extractSlug(cand) || cand);
      const cHyphen = slugifyHyphen(extractSlug(cand) || cand);
      return cClean === targetClean || (Boolean(cHyphen) && cHyphen === targetHyphen);
    });
    if (conflict) {
      res.json({ available: false, conflictBusinessName: b.config?.name || 'Otro negocio' });
      return;
    }
  }

  res.json({ available: true });
});

app.get('/api/businesses/:idOrSlug', (req, res) => {
  res.header('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.header('Pragma', 'no-cache');
  res.header('Expires', '0');

  const { idOrSlug } = req.params;
  const isPublicMode = req.query.public === '1' || req.query.public === 'true';
  const db = readDb();
  const business = findBusiness(idOrSlug, db);

  const normalized = cleanString(extractSlug(idOrSlug));
  console.log(`[PUBLIC BOOKING DEBUG]
slug received: ${idOrSlug}
normalized slug: ${normalized}
publicMode: ${isPublicMode}
business lookup: searching across ${Object.keys(db).length} businesses
business found: ${business ? 'YES (' + (business.config?.name || business.businessId) + ')' : 'NO'}
businessId: ${business ? business.businessId : 'null'}
useSpecificTimeBooking: ${business ? String(business.config?.useSpecificTimeBooking !== false) : 'null'}`);

  if (!business) {
    res.status(404).json({
      error: 'No encontramos este negocio',
      message: 'Este enlace de reservas no es válido o ya no está disponible.'
    });
    return;
  }

  const allServices = (business.config?.services || []).filter((s: any) => s && s.id && s.active !== false);
  const resolvedUpdatedAt = business.config?.updatedAt || business.updatedAt;

  if (isPublicMode) {
    const safeReviews = Array.isArray(business.config?.reviews)
      ? business.config.reviews.map(({ tutorPhone: _omit, ...r }: any) => r)
      : [];
    const {
      email: _omitEmail,
      userId: _omitUserId,
      reviewRequests: _omitReq,
      whatsappTemplates: _omitWa,
      ...restConfig
    } = business.config || {};

    const resolvedCap = getServerSlotBookingCapacity(business.config);
    const sanitizedConfig = {
      ...restConfig,
      id: business.businessId,
      currency: business.config?.currency || 'USD',
      allowMultipleBookingsPerSlot: business.config?.allowMultipleBookingsPerSlot === true,
      maxBookingsPerSlot: business.config?.maxBookingsPerSlot,
      allowSimultaneousStaff: business.config?.allowMultipleBookingsPerSlot === true,
      simultaneousCapacity: resolvedCap,
      maxSimultaneousAppointments: resolvedCap,
      customizeHoursByDay: business.config?.customizeHoursByDay === true,
      customHoursByDay: business.config?.customHoursByDay || {},
      services: allServices,
      reviews: safeReviews,
      updatedAt: resolvedUpdatedAt
    };

    const sanitizedAppointments = (business.appointments || []).map((a: any) => ({
      id: a.id,
      businessId: a.businessId || business.businessId,
      date: a.date || '',
      time: a.time || '',
      status: a.status || 'pendiente',
      statusLabel: a.statusLabel || 'POR CONFIRMAR',
      groomer: a.groomer || '',
      serviceName: a.serviceName || '',
      serviceDurationMin: getServerAptDurationMinutes(a, business.config),
      bookingMode: a.bookingMode,
      isArrivalOrder: a.isArrivalOrder
    }));

    res.json({
      businessId: business.businessId,
      config: sanitizedConfig,
      services: allServices,
      appointments: sanitizedAppointments,
      pets: [],
      sales: [],
      updatedAt: resolvedUpdatedAt
    });
    return;
  }

  // Return complete business profile for owner sync requests
  const publicConfig = {
    ...business.config,
    id: business.businessId,
    currency: business.config?.currency || 'USD',
    services: allServices,
    updatedAt: resolvedUpdatedAt
  };

  res.json({
    businessId: business.businessId,
    config: publicConfig,
    services: allServices,
    appointments: business.appointments || [],
    pets: business.pets || [],
    sales: business.sales || [],
    updatedAt: resolvedUpdatedAt
  });
});

app.post('/api/businesses', (req, res) => {
  const { businessId, config, pets, appointments, bookedRetentions, sales } = req.body;
  const id = businessId || config?.id || 'biz_main';

  if (!config) {
    res.status(400).json({ error: 'Config object is required' });
    return;
  }

  const db = readDb();
  const existing = db[id] || {};
  const now = new Date().toISOString();

  const cleanSlug = config.bookingSlug
    ? (extractSlug(config.bookingSlug) || cleanString(config.bookingSlug))
    : (existing.config?.bookingSlug || cleanString(config.name) || id);

  const cleanReviewSlug = config.reviewSlug
    ? (extractSlug(config.reviewSlug) || cleanString(config.reviewSlug))
    : existing.config?.reviewSlug;

  // Merge reviews safely by ID so saving business config never erases newly submitted reviews
  const existingReviews: any[] = Array.isArray(existing.config?.reviews) ? existing.config.reviews : [];
  const incomingReviews: any[] = Array.isArray(config.reviews) ? config.reviews : [];
  const revMap = new Map<string, any>();
  for (const r of existingReviews) {
    if (r?.id && (!r.businessId || r.businessId === id)) revMap.set(r.id, r);
  }
  for (const r of incomingReviews) {
    if (r?.id && (!r.businessId || r.businessId === id)) revMap.set(r.id, r);
  }
  const mergedReviews = Array.from(revMap.values()).sort((a, b) =>
    String(b.createdAt || b.date || '').localeCompare(String(a.createdAt || a.date || ''))
  );

  const resolvedUpdatedAt = config.updatedAt || now;

  const cleanConfig = {
    ...(existing.config || {}),
    ...config,
    id,
    bookingSlug: cleanSlug,
    ...(cleanReviewSlug ? { reviewSlug: cleanReviewSlug } : {}),
    ...(config.language || existing.config?.language ? { language: config.language || existing.config?.language } : {}),
    name: (config.name !== undefined ? config.name : existing.config?.name) || 'Groomer Aida',
    country: config.country !== undefined ? config.country : (existing.config?.country ?? ''),
    city: config.city !== undefined ? config.city : (existing.config?.city ?? ''),
    address: config.address !== undefined ? config.address : (existing.config?.address ?? ''),
    logoUrl: config.logoUrl !== undefined ? config.logoUrl : (existing.config?.logoUrl || ''),
    currency: config.currency || existing.config?.currency || 'USD',
    services: config.services !== undefined ? config.services : (existing.config?.services || []),
    dailyQuotaByDay: config.dailyQuotaByDay !== undefined ? config.dailyQuotaByDay : (existing.config?.dailyQuotaByDay || {}),
    customizeHoursByDay: config.customizeHoursByDay !== undefined ? config.customizeHoursByDay === true : (existing.config?.customizeHoursByDay === true),
    customHoursByDay: config.customHoursByDay !== undefined ? config.customHoursByDay : (existing.config?.customHoursByDay || {}),
    reviews: mergedReviews,
    updatedAt: resolvedUpdatedAt
  };

  const existingApts: any[] = Array.isArray(existing.appointments) ? existing.appointments : [];
  const incomingApts: any[] = Array.isArray(appointments) ? appointments : [];
  const statusRank = (st?: string, lbl?: string): number => {
    const s = String(st || '').toLowerCase();
    const l = String(lbl || '').toUpperCase();
    if (s === 'completado' || s === 'completed' || l === 'COMPLETADO') return 6;
    if (s === 'por_retirar' || l === 'LISTO PARA RETIRAR' || l === 'POR RETIRAR') return 5;
    if (s === 'en_salon' || s === 'en_corte' || l === 'EN SALÓN' || l === 'EN SALON') return 4;
    if (s === 'confirmada' || s === 'confirmed' || l === 'CONFIRMADA') return 3;
    if (s === 'cancelada' || s === 'cancelled' || l === 'CANCELADA') return 2;
    return 1;
  };
  const aptMap = new Map<string, any>();
  for (const a of existingApts) if (a?.id) aptMap.set(a.id, a);
  for (const a of incomingApts) {
    if (!a?.id) continue;
    const prev = aptMap.get(a.id);
    if (!prev) {
      aptMap.set(a.id, a);
    } else {
      const winner = statusRank(a.status, a.statusLabel) >= statusRank(prev.status, prev.statusLabel) ? a : prev;
      const loser = winner === a ? prev : a;
      aptMap.set(a.id, { ...loser, ...winner });
    }
  }
  const mergedApts = Array.from(aptMap.values());

  const existingPets: any[] = Array.isArray(existing.pets) ? existing.pets : [];
  const incomingPets: any[] = Array.isArray(pets) ? pets : [];
  const petMap = new Map<string, any>();
  for (const p of existingPets) if (p?.id) petMap.set(p.id, p);
  for (const p of incomingPets) {
    if (!p?.id) continue;
    const prev = petMap.get(p.id);
    if (!prev) {
      petMap.set(p.id, p);
    } else {
      petMap.set(p.id, {
        ...prev,
        ...p,
        visitHistory: (p.visitHistory && p.visitHistory.length > 0) ? p.visitHistory : (prev.visitHistory || []),
        lastVisit: p.lastVisit || prev.lastVisit
      });
    }
  }
  const mergedPets = Array.from(petMap.values());

  const existingSales: any[] = Array.isArray(existing.sales) ? existing.sales : [];
  const incomingSales: any[] = Array.isArray(sales) ? sales : [];
  const salesMap = new Map<string, any>();
  for (const s of existingSales) if (s?.id) salesMap.set(s.id, s);
  for (const s of incomingSales) if (s?.id) salesMap.set(s.id, s);
  const mergedSales = Array.from(salesMap.values());

  const existingRet: string[] = Array.isArray(existing.bookedRetentions) ? existing.bookedRetentions : [];
  const incomingRet: string[] = Array.isArray(bookedRetentions) ? bookedRetentions : [];
  const mergedRetentions = Array.from(new Set([...existingRet, ...incomingRet]));

  db[id] = {
    businessId: id,
    config: cleanConfig,
    pets: mergedPets,
    appointments: mergedApts,
    bookedRetentions: mergedRetentions,
    sales: mergedSales,
    updatedAt: resolvedUpdatedAt
  };

  writeDb(db);

  console.log(`[BUSINESS PERSISTENCE DEBUG]
businessId: ${id}
businessName: ${cleanConfig.name}
bookingSlug: ${cleanSlug}
location: ${cleanConfig.country} / ${cleanConfig.city} / ${cleanConfig.address}
reviews count: ${mergedReviews.length}
services count: ${(cleanConfig.services || []).length}
appointments count: ${mergedApts.length}
successfully persisted to db`);

  res.json({ success: true, businessId: id, slug: cleanSlug, config: cleanConfig, updatedAt: resolvedUpdatedAt });
});

// Sales endpoints
app.get('/api/businesses/:idOrSlug/sales', (req, res) => {
  const { idOrSlug } = req.params;
  const db = readDb();
  const business = findBusiness(idOrSlug, db);
  if (!business) {
    res.json({ sales: [] });
    return;
  }
  res.json({ sales: business.sales || [] });
});

app.post('/api/businesses/:idOrSlug/sales', (req, res) => {
  const { idOrSlug } = req.params;
  const { sale } = req.body;
  if (!sale || !sale.id) {
    res.status(400).json({ error: 'Sale record with id is required' });
    return;
  }
  const db = readDb();
  let business = findBusiness(idOrSlug, db);
  if (!business) {
    business = db['biz_main'];
  }
  if (!business) {
    res.status(404).json({ error: 'Business not found' });
    return;
  }

  const existingSales = business.sales || [];
  const existingIdx = existingSales.findIndex((s: any) => s.id === sale.id);
  if (existingIdx >= 0) {
    existingSales[existingIdx] = { ...existingSales[existingIdx], ...sale };
  } else {
    existingSales.unshift(sale);
  }
  business.sales = existingSales;
  business.updatedAt = new Date().toISOString();
  writeDb(db);

  res.json({ success: true, sale });
});

app.post('/api/businesses/:idOrSlug/appointments', (req, res) => {
  const { idOrSlug } = req.params;
  const { appointment, petData } = req.body;

  if (!appointment) {
    res.status(400).json({ error: 'Appointment data required' });
    return;
  }

  const db = readDb();
  let business = findBusiness(idOrSlug, db);

  if (!business) {
    const cleanId = cleanString(idOrSlug) || idOrSlug.trim();
    business = {
      businessId: cleanId,
      config: {
        id: cleanId,
        name: idOrSlug,
        bookingSlug: cleanId,
        currency: 'USD'
      },
      appointments: [],
      pets: [],
      bookedRetentions: [],
      updatedAt: new Date().toISOString()
    };
    db[cleanId] = business;
  }

  const enrichedAppointment = {
    ...appointment,
    businessId: business.businessId,
    petSnapshot: petData || appointment.petSnapshot,
    createdAt: appointment.createdAt || new Date().toISOString()
  };

  const apts = business.appointments || [];
  const existingAptIdx = apts.findIndex((a: any) => a.id === enrichedAppointment.id);
  const duplicateIdx = existingAptIdx >= 0
    ? existingAptIdx
    : apts.findIndex((a: any) =>
        isServerAptConsumingQuota(a) &&
        a.petName?.trim().toLowerCase() === enrichedAppointment.petName?.trim().toLowerCase() &&
        a.tutorName?.trim().toLowerCase() === enrichedAppointment.tutorName?.trim().toLowerCase() &&
        a.date === enrichedAppointment.date &&
        (a.time || '') === (enrichedAppointment.time || '') &&
        a.serviceName === enrichedAppointment.serviceName
      );

  const prevExisting = existingAptIdx >= 0 ? apts[existingAptIdx] : null;
  const isNewConsuming =
    isServerAptConsumingQuota(enrichedAppointment) &&
    ((existingAptIdx < 0 && duplicateIdx < 0) || (prevExisting && !isServerAptConsumingQuota(prevExisting)));

  // Enforce daily quota OR specific-time slot overlap capacity atomically
  const isDailyQuotaMode = business.config?.useSpecificTimeBooking === false;
  if (isDailyQuotaMode && isNewConsuming) {
    const quota = getServerDailyQuotaAvailability(business.config, apts, enrichedAppointment.date);
    if (!quota.isWorkingDay) {
      res.status(409).json({
        success: false,
        code: 'CLOSED_DAY',
        error: 'El negocio no atiende en la fecha seleccionada.',
        limit: 0,
        occupied: 0,
        remaining: 0
      });
      return;
    }
    if (quota.isFull) {
      res.status(409).json({
        success: false,
        code: 'DAILY_QUOTA_FULL',
        error: 'Sin cupos disponibles para esta fecha.',
        limit: quota.limit,
        occupied: quota.occupied,
        remaining: 0
      });
      return;
    }
  } else if (!isDailyQuotaMode && isNewConsuming && String(enrichedAppointment.time || '').trim()) {
    const timeCheck = validateServerSpecificTimeSlot(
      business.config,
      enrichedAppointment.date,
      enrichedAppointment.time,
      getServerAptDurationMinutes(enrichedAppointment, business.config)
    );
    if (!timeCheck.valid) {
      res.status(409).json({
        success: false,
        code: timeCheck.code || 'OUTSIDE_HOURS',
        error: timeCheck.error || 'El horario seleccionado no está disponible.',
        limit: 0,
        occupied: 0,
        remaining: 0
      });
      return;
    }
    const slotCheck = checkServerSlotOverlapAvailability(
      business.config,
      apts,
      enrichedAppointment,
      prevExisting?.id
    );
    if (!slotCheck.available) {
      res.status(409).json({
        success: false,
        code: 'SLOT_FULL',
        error: 'Este horario ya alcanzó su capacidad máxima. Por favor elige otro horario disponible.',
        limit: slotCheck.limit,
        occupied: slotCheck.occupied,
        remaining: 0
      });
      return;
    }
  }

  if (existingAptIdx >= 0) {
    apts[existingAptIdx] = { ...apts[existingAptIdx], ...enrichedAppointment };
  } else if (duplicateIdx >= 0) {
    console.log(`[SERVER DUPLICATE PREVENTED] Appointment for ${enrichedAppointment.petName} on ${enrichedAppointment.date} already exists.`);
    apts[duplicateIdx] = { ...apts[duplicateIdx], ...enrichedAppointment };
  } else {
    apts.unshift(enrichedAppointment);
  }
  business.appointments = apts;

  // Etapa 6: Only create/update a Pet record in business.pets when service is started or completed.
  // Pending / confirmed / cancelled bookings keep their petSnapshot inside the appointment without polluting Clientes/Por volver.
  const aptStatusLower = String(enrichedAppointment.status || '').toLowerCase();
  const isStartedOrCompleted =
    aptStatusLower === 'en_salon' ||
    aptStatusLower === 'en_corte' ||
    aptStatusLower === 'por_retirar' ||
    aptStatusLower === 'completado' ||
    aptStatusLower === 'completed';

  if (isStartedOrCompleted && (petData?.name || enrichedAppointment.petName)) {
    const pets = business.pets || [];
    const petNameTarget = (petData?.name || enrichedAppointment.petName || '').trim().toLowerCase();
    const existingPetIdx = pets.findIndex(
      (p: any) =>
        p.id === enrichedAppointment.petId ||
        (petNameTarget && p.name?.trim().toLowerCase() === petNameTarget)
    );

    const incomingPhoto = enrichedAppointment.beforePhotoUrl || petData?.photoUrl || undefined;
    const isActuallyCompleted = aptStatusLower === 'completado' || aptStatusLower === 'completed';

    const completedVisitEntry = isActuallyCompleted
      ? {
          id: `v_${Date.now()}`,
          date: enrichedAppointment.date || 'Hoy',
          serviceName: enrichedAppointment.serviceName,
          price: enrichedAppointment.price,
          currency: enrichedAppointment.currency,
          mood: petData?.habitualMood || 'tranquilo',
          paid: true,
          photos: {
            beforeUrl: incomingPhoto
          }
        }
      : undefined;

    if (existingPetIdx >= 0) {
      const p = pets[existingPetIdx];
      p.size = petData?.size || enrichedAppointment.size || p.size || 'mediano';
      p.breed = petData?.breed || enrichedAppointment.breed || p.breed || 'Mestizo';
      p.age = petData?.age || p.age || '1 año';
      p.gender = petData?.gender || p.gender || 'Macho';
      p.weightKg = Number(petData?.weightKg) || p.weightKg || 10;
      if (incomingPhoto) {
        p.photoUrl = incomingPhoto;
      }
      p.tutor = {
        name: enrichedAppointment.tutorName || p.tutor?.name || 'Cliente',
        phone: enrichedAppointment.tutorPhone || p.tutor?.phone || '',
        rawPhone: enrichedAppointment.tutorPhone || p.tutor?.rawPhone || ''
      };
      p.habitualMood = petData?.habitualMood || p.habitualMood || 'tranquilo';
      p.healthAllergies = petData?.healthAllergies !== undefined ? petData.healthAllergies : p.healthAllergies || '';
      p.handlingObservations = petData?.handlingObservations !== undefined ? petData.handlingObservations : p.handlingObservations || '';
      if (completedVisitEntry) {
        p.lastVisit = completedVisitEntry;
        p.visitHistory = [completedVisitEntry, ...(p.visitHistory || [])];
      }
      pets[existingPetIdx] = p;
    } else {
      pets.push({
        id: enrichedAppointment.petId || `#PET-${Math.floor(1000 + Math.random() * 9000)}`,
        name: petData?.name || enrichedAppointment.petName,
        breed: petData?.breed || enrichedAppointment.breed || 'Mestizo',
        size: petData?.size || enrichedAppointment.size || 'mediano',
        gender: petData?.gender || 'Macho',
        weightKg: Number(petData?.weightKg) || 10,
        age: petData?.age || '1 año',
        isVip: false,
        photoUrl: incomingPhoto || 'https://images.unsplash.com/photo-1543466835-00a7907e9de1?w=400&auto=format&fit=crop&q=80',
        tutor: {
          name: enrichedAppointment.tutorName || 'Cliente',
          phone: enrichedAppointment.tutorPhone || '',
          rawPhone: enrichedAppointment.tutorPhone || ''
        },
        habitualMood: petData?.habitualMood || 'tranquilo',
        healthAllergies: petData?.healthAllergies || '',
        handlingObservations: petData?.handlingObservations || '',
        lastVisit: completedVisitEntry,
        visitHistory: completedVisitEntry ? [completedVisitEntry] : [],
        recommendedIntervalWeeks: 4
      });
    }
    business.pets = pets;
  }

  business.updatedAt = new Date().toISOString();
  db[business.businessId] = business;
  writeDb(db);

  res.status(201).json({ success: true, appointment: enrichedAppointment });
});

app.post('/api/businesses/:idOrSlug/pets', (req, res) => {
  const { idOrSlug } = req.params;
  const { pet } = req.body;
  if (!pet || !pet.id) {
    res.status(400).json({ error: 'Pet object with id is required' });
    return;
  }
  const db = readDb();
  const business = findBusiness(idOrSlug, db);
  if (!business) {
    res.status(404).json({ error: 'Business not found' });
    return;
  }
  const pets = business.pets || [];
  const idx = pets.findIndex((p: any) => p.id === pet.id);
  if (idx >= 0) {
    pets[idx] = { ...pets[idx], ...pet };
  } else {
    pets.unshift(pet);
  }
  business.pets = pets;
  business.updatedAt = new Date().toISOString();
  db[business.businessId] = business;
  writeDb(db);
  res.json({ success: true, pet });
});

// Reviews API
app.get('/api/businesses/:idOrSlug/reviews', (req, res) => {
  res.header('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.header('Pragma', 'no-cache');
  res.header('Expires', '0');

  const { idOrSlug } = req.params;
  const db = readDb();
  const business = findBusiness(idOrSlug, db);

  if (!business) {
    res.status(404).json({ error: 'Business not found' });
    return;
  }

  const reviews = (business.config?.reviews || []).map((r: any) => ({
    ...r,
    businessId: r?.businessId || business.businessId
  }));
  res.json({ businessId: business.businessId, reviews });
});

app.post('/api/businesses/:idOrSlug/reviews', (req, res) => {
  const { idOrSlug } = req.params;
  const { review, businessSummary } = req.body;

  const trimmedName = String(review?.clientName || '').trim().slice(0, 120);
  const parsedStars = Number(review?.stars);
  if (!review || !trimmedName || !Number.isFinite(parsedStars) || parsedStars < 1 || parsedStars > 5) {
    res.status(400).json({ error: 'Invalid review payload' });
    return;
  }

  const db = readDb();
  let business = findBusiness(idOrSlug, db);

  if (!business && businessSummary && typeof businessSummary.businessId === 'string' && businessSummary.businessId.trim()) {
    const mirrorBizId = businessSummary.businessId.trim();
    business = db[mirrorBizId] || null;
    if (!business) {
      const mirrorSlug = businessSummary.bookingSlug
        ? (extractSlug(businessSummary.bookingSlug) || cleanString(businessSummary.bookingSlug))
        : cleanString(idOrSlug);
      const mirrorReviewSlug = businessSummary.reviewSlug
        ? (extractSlug(businessSummary.reviewSlug) || cleanString(businessSummary.reviewSlug))
        : undefined;
      business = {
        businessId: mirrorBizId,
        config: {
          id: mirrorBizId,
          name: businessSummary.name || mirrorBizId,
          bookingSlug: mirrorSlug || mirrorBizId,
          ...(mirrorReviewSlug ? { reviewSlug: mirrorReviewSlug } : {}),
          ...(businessSummary.language ? { language: businessSummary.language } : {}),
          country: businessSummary.country ?? '',
          city: businessSummary.city ?? '',
          address: businessSummary.address ?? '',
          currency: businessSummary.currency || 'USD',
          logoUrl: businessSummary.logoUrl || '',
          reviews: []
        },
        appointments: [],
        pets: [],
        bookedRetentions: [],
        updatedAt: new Date().toISOString()
      };
      db[mirrorBizId] = business;
    }
  }

  if (!business) {
    res.status(404).json({ error: 'Business not found' });
    return;
  }

  const now = new Date().toISOString();
  const safeStars = Math.round(Math.min(5, Math.max(1, parsedStars)) * 10) / 10;
  const trimmedComment = review.comment ? String(review.comment).trim().slice(0, 2000) : '';
  const bizLang = business.config?.language || businessSummary?.language || 'es-LA';
  const localeMap: Record<string, string> = {
    'es-LA': 'es-419',
    'es-ES': 'es-ES',
    'en': 'en-US',
    'pt': 'pt-BR'
  };
  const dateLocale = localeMap[bizLang] || 'es-419';

  const cleanReview = {
    ...review,
    id: review.id || `rev_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
    businessId: business.businessId,
    stars: safeStars,
    clientName: trimmedName,
    comment: trimmedComment,
    date: review.date || new Date().toLocaleDateString(dateLocale, { day: 'numeric', month: 'long', year: 'numeric' }),
    createdAt: review.createdAt || now,
    verified: review.verified !== false
  };

  const existingReviews: any[] = Array.isArray(business.config?.reviews) ? business.config.reviews : [];

  // Deduplicate by exact ID OR semantic duplicate within 2 minutes
  const incomingMs = Date.parse(cleanReview.createdAt) || Date.now();
  const semanticDup = existingReviews.find((r: any) => {
    if (!r) return false;
    if (r.id === cleanReview.id) return true;
    const sameClient = String(r.clientName || '').trim().toLowerCase() === cleanReview.clientName.toLowerCase();
    const sameStars = Number(r.stars) === cleanReview.stars;
    const sameComment = String(r.comment || '').trim().toLowerCase() === cleanReview.comment.toLowerCase();
    if (!sameClient || !sameStars || !sameComment) return false;
    const prevMs = Date.parse(r.createdAt || '') || 0;
    return prevMs > 0 && Math.abs(incomingMs - prevMs) <= 120000;
  });

  const updatedReviews = semanticDup
    ? existingReviews.map((r: any) =>
        r.id === semanticDup.id ? { ...r, ...cleanReview, id: semanticDup.id } : r
      )
    : [cleanReview, ...existingReviews.filter((r: any) => r.id !== cleanReview.id)];

  const savedReview = semanticDup ? { ...semanticDup, ...cleanReview, id: semanticDup.id } : cleanReview;

  business.config = {
    ...business.config,
    reviews: updatedReviews
  };
  business.updatedAt = now;
  db[business.businessId] = business;
  writeDb(db);

  console.log(`[REVIEW SAVED ON SERVER] Business: ${business.businessId}, From: ${savedReview.clientName}, Stars: ${savedReview.stars}`);
  res.status(201).json({ success: true, businessId: business.businessId, review: savedReview });
});

app.get('/api/businesses/:idOrSlug/appointments', (req, res) => {
  const { idOrSlug } = req.params;
  const db = readDb();
  const business = findBusiness(idOrSlug, db);

  if (!business) {
    res.json({
      appointments: [],
      pets: [],
      sales: []
    });
    return;
  }

  res.json({
    appointments: business.appointments || [],
    pets: business.pets || [],
    sales: business.sales || []
  });
});

app.patch('/api/businesses/:idOrSlug/appointments/:appointmentId', (req, res) => {
  const { idOrSlug, appointmentId } = req.params;
  const patchData = req.body;

  const db = readDb();
  const business = findBusiness(idOrSlug, db);

  if (!business) {
    res.status(404).json({ error: 'Business not found' });
    return;
  }

  const apts = business.appointments || [];
  const idx = apts.findIndex((a: any) => a.id === appointmentId);

  if (idx === -1) {
    res.status(404).json({ error: 'Appointment not found' });
    return;
  }

  const existingApt = apts[idx];
  const candidateApt = {
    ...existingApt,
    ...patchData,
    updatedAt: new Date().toISOString()
  };

  // Enforce slot capacity if rescheduling date/time or reactivating from cancelled
  const wasConsuming = isServerAptConsumingQuota(existingApt);
  const nowConsuming = isServerAptConsumingQuota(candidateApt);
  const dateOrTimeChanged =
    (patchData.date !== undefined && patchData.date !== existingApt.date) ||
    (patchData.time !== undefined && patchData.time !== existingApt.time);

  if (nowConsuming && (!wasConsuming || dateOrTimeChanged)) {
    const isDailyQuotaMode = business.config?.useSpecificTimeBooking === false;
    if (isDailyQuotaMode) {
      const quota = getServerDailyQuotaAvailability(
        business.config,
        apts.filter((a: any) => a.id !== appointmentId),
        candidateApt.date
      );
      if (!quota.isWorkingDay) {
        res.status(409).json({ success: false, code: 'CLOSED_DAY', error: 'El negocio no atiende en la fecha seleccionada.' });
        return;
      }
      if (quota.isFull) {
        res.status(409).json({ success: false, code: 'DAILY_QUOTA_FULL', error: 'Sin cupos disponibles para esta fecha.' });
        return;
      }
    } else if (String(candidateApt.time || '').trim()) {
      const timeCheck = validateServerSpecificTimeSlot(
        business.config,
        candidateApt.date,
        candidateApt.time,
        getServerAptDurationMinutes(candidateApt, business.config)
      );
      if (!timeCheck.valid) {
        res.status(409).json({
          success: false,
          code: timeCheck.code || 'OUTSIDE_HOURS',
          error: timeCheck.error || 'El horario seleccionado no está disponible.'
        });
        return;
      }
      const slotCheck = checkServerSlotOverlapAvailability(
        business.config,
        apts,
        candidateApt,
        appointmentId
      );
      if (!slotCheck.available) {
        res.status(409).json({
          success: false,
          code: 'SLOT_FULL',
          error: 'Este horario ya alcanzó su capacidad máxima. Por favor elige otro horario disponible.',
          limit: slotCheck.limit,
          occupied: slotCheck.occupied,
          remaining: 0
        });
        return;
      }
    }
  }

  apts[idx] = candidateApt;

  // If service started with a valid recorded amount, also ensure sale is recorded in business.sales
  const isStarted = patchData.status === 'en_salon' || patchData.status === 'en_corte' || existingApt.status === 'en_salon';
  const recordedAmt = Number(patchData.salesRecordedAmount || existingApt.salesRecordedAmount || patchData.price || existingApt.price);
  if (isStarted && recordedAmt > 0) {
    const existingSales = business.sales || [];
    const saleId = patchData.saleRecordId || existingApt.saleRecordId || `sale_${appointmentId}`;
    const alreadyRecorded = existingSales.some((s: any) => s.appointmentId === appointmentId || s.id === saleId);
    if (!alreadyRecorded) {
      const nowIso = new Date().toISOString();
      const saleDate = nowIso.split('T')[0];
      const newSale = {
        id: saleId,
        appointmentId,
        businessId: business.businessId,
        petId: apts[idx].petId,
        petName: apts[idx].petName,
        breed: apts[idx].breed,
        tutorName: apts[idx].tutorName,
        tutorPhone: apts[idx].tutorPhone,
        serviceName: apts[idx].serviceName,
        amount: recordedAmt,
        servicePrice: recordedAmt,
        finalPrice: recordedAmt,
        currency: apts[idx].currency || business.config?.currency || 'MXN',
        groomer: apts[idx].groomer || 'Personal de turno',
        paymentStatus: apts[idx].paymentStatus || 'cobrado',
        date: saleDate,
        time: apts[idx].time || 'Por orden de llegada',
        createdAt: nowIso,
        serviceStartedAt: patchData.serviceStartedAt || nowIso,
        status: 'en_salon'
      };
      existingSales.unshift(newSale);
      business.sales = existingSales;
    }
  }

  business.appointments = apts;
  business.updatedAt = new Date().toISOString();
  db[business.businessId] = business;
  writeDb(db);

  console.log(`[APPOINTMENT UPDATE] Appointment ${appointmentId} updated:`, patchData);
  res.json({ success: true, appointment: apts[idx], sales: business.sales || [] });
});

app.delete('/api/businesses/:idOrSlug/appointments/:appointmentId', (req, res) => {
  const { idOrSlug, appointmentId } = req.params;

  const db = readDb();
  const business = findBusiness(idOrSlug, db);

  if (!business) {
    res.status(404).json({ error: 'Business not found' });
    return;
  }

  const apts = business.appointments || [];
  business.appointments = apts.filter((a: any) => a.id !== appointmentId);
  business.updatedAt = new Date().toISOString();
  db[business.businessId] = business;
  writeDb(db);

  res.json({ success: true, message: 'Appointment deleted' });
});

// Full-stack Vite / Static integration
async function startServer() {
  if (process.env.NODE_ENV === 'production') {
    app.use(express.static(path.resolve(__dirname, 'dist')));
    app.use((_req, res) => {
      res.sendFile(path.resolve(__dirname, 'dist', 'index.html'));
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: process.env.DISABLE_HMR !== 'true'
      },
      appType: 'spa'
    });
    app.use(vite.middlewares);
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`AgendaCan server running on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
