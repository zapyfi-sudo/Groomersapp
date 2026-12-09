import { SalonConfig, Appointment, DayScheduleConfig } from '../types';
import { AppLanguage, getTranslations } from './translations';

export interface TimeSlot {
  time: string; // e.g. "09:30"
  available: boolean;
  bookedCount: number;
  reason?: string;
}

/**
 * Normalizes time string ("09:30", "9:30", "09:30 AM", "9:15 am", "3:30 PM", "15:30", "12:00 AM", "12:00 PM")
 * to minutes from midnight (0..1439).
 */
export function parseTimeToMinutes(tStr?: string): number {
  if (!tStr) return 0;
  const clean = tStr.trim().toLowerCase();

  const isPM = clean.includes('pm');
  const isAM = clean.includes('am');

  // Strip non-digits and non-colon
  const timeOnly = clean.replace(/[^\d:]/g, '');
  const [hStr, mStr] = timeOnly.split(':');
  let h = parseInt(hStr, 10) || 0;
  const m = parseInt(mStr, 10) || 0;

  if (isPM) {
    if (h < 12) h += 12;
  } else if (isAM) {
    if (h === 12) h = 0;
  }

  return Math.min(1439, Math.max(0, h * 60 + m));
}

/**
 * Parses any time string into its 12-hour components:
 * hour12 ('1'..'12'), minute ('00'..'59'), period ('AM' | 'PM').
 */
export function parseTimeParts(raw?: string): { hour12: string; minute: string; period: 'AM' | 'PM' } {
  if (!raw) return { hour12: '9', minute: '00', period: 'AM' };
  const clean = raw.trim();

  // Match 12h format e.g. "9:15 AM", "09:15 AM", "4:30 PM"
  const match12 = clean.match(/^(\d{1,2}):(\d{2})\s*(am|pm)$/i);
  if (match12) {
    let h = parseInt(match12[1], 10);
    if (h < 1) h = 12;
    if (h > 12) h = 12;
    return {
      hour12: String(h),
      minute: match12[2].padStart(2, '0'),
      period: match12[3].toUpperCase() as 'AM' | 'PM'
    };
  }

  // Match 24h format e.g. "14:00" or "08:30"
  const match24 = clean.match(/^(\d{1,2}):(\d{2})$/);
  if (match24) {
    const h24 = parseInt(match24[1], 10);
    const m = match24[2].padStart(2, '0');
    let period: 'AM' | 'PM' = 'AM';
    let h12 = h24;

    if (h24 === 0) {
      h12 = 12;
      period = 'AM';
    } else if (h24 === 12) {
      h12 = 12;
      period = 'PM';
    } else if (h24 > 12) {
      h12 = h24 - 12;
      period = 'PM';
    }

    return {
      hour12: String(h12),
      minute: m,
      period
    };
  }

  // Fallback default
  return { hour12: '9', minute: '00', period: 'AM' };
}

/**
 * Formats minutes from midnight to standard "HH:MM" (24-hour format).
 */
export function formatMinutesToTime(totalMins: number): string {
  const h = Math.floor(totalMins / 60);
  const m = totalMins % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/**
 * Formats minutes from midnight to "h:mm AM/PM" (12-hour format).
 */
export function formatMinutesTo12H(totalMins: number): string {
  const h24 = Math.floor(totalMins / 60);
  const m = totalMins % 60;
  let period: 'AM' | 'PM' = 'AM';
  let h12 = h24;

  if (h24 === 0) {
    h12 = 12;
    period = 'AM';
  } else if (h24 === 12) {
    h12 = 12;
    period = 'PM';
  } else if (h24 > 12) {
    h12 = h24 - 12;
    period = 'PM';
  }

  return `${h12}:${String(m).padStart(2, '0')} ${period}`;
}

/**
 * Converts any time string to 24H string "HH:MM".
 */
export function timeTo24H(raw?: string): string {
  const mins = parseTimeToMinutes(raw);
  return formatMinutesToTime(mins);
}

/**
 * Converts any time string to 12H string "h:mm AM/PM".
 */
export function timeTo12H(raw?: string): string {
  const mins = parseTimeToMinutes(raw);
  return formatMinutesTo12H(mins);
}

/**
 * Parses common Spanish, English, Portuguese, ISO, or slash-separated date strings into a local calendar key YYYY-MM-DD.
 */
export function toCalendarDateKey(raw?: string): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const clean = trimmed
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');

  if (clean === 'hoy' || clean === 'today' || clean === 'hoje') {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  }

  // ISO YYYY-MM-DD (optionally with time)
  const isoMatch = clean.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[t\s].*)?$/i);
  if (isoMatch) {
    return `${isoMatch[1]}-${isoMatch[2].padStart(2, '0')}-${isoMatch[3].padStart(2, '0')}`;
  }

  // Slash format DD/MM/YYYY or YYYY/MM/DD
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

  // Day-Month-Year ("15 de octubre de 2026", "15 oct 2026", "15 de outubro de 2026")
  const textMatch = clean.match(/(\d{1,2})\s+(?:de\s+)?([a-z]+)\.?(?:\s*,?\s*(?:de\s+)?(\d{4}))?/i);
  if (textMatch) {
    const day = textMatch[1].padStart(2, '0');
    const monthKey = textMatch[2];
    const month = months[monthKey];
    const year = textMatch[3] || String(new Date().getFullYear());
    if (month) {
      return `${year}-${month}-${day}`;
    }
  }

  // Month-Day-Year ("October 15, 2026", "Nov 30 2026")
  const enTextMatch = clean.match(/([a-z]+)\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:\s*,?\s*(\d{4}))?/i);
  if (enTextMatch) {
    const month = months[enTextMatch[1]];
    const day = enTextMatch[2].padStart(2, '0');
    const year = enTextMatch[3] || String(new Date().getFullYear());
    if (month) {
      return `${year}-${month}-${day}`;
    }
  }

  return null;
}

export type WeekdayLetter = 'L' | 'M' | 'X' | 'J' | 'V' | 'S' | 'D';

export const WEEKDAY_ORDER: WeekdayLetter[] = ['L', 'M', 'X', 'J', 'V', 'S', 'D'];

const JS_DAY_TO_LETTER: WeekdayLetter[] = ['D', 'L', 'M', 'X', 'J', 'V', 'S'];

/**
 * Resolves the AgendaCan weekday code ('L','M','X','J','V','S','D') for a Date or date string.
 */
export function getWeekdayLetterForDate(dateOrStr: Date | string): WeekdayLetter | null {
  if (dateOrStr instanceof Date) {
    return isNaN(dateOrStr.getTime()) ? null : JS_DAY_TO_LETTER[dateOrStr.getDay()];
  }
  const key = toCalendarDateKey(dateOrStr);
  if (!key) return null;
  const [y, m, d] = key.split('-').map((n) => parseInt(n, 10));
  if (!y || !m || !d) return null;
  const local = new Date(y, m - 1, d);
  return isNaN(local.getTime()) ? null : JS_DAY_TO_LETTER[local.getDay()];
}

/**
 * Returns the localized full day name for a WeekdayLetter ('L'..'D').
 */
export function getWeekdayFullName(day: WeekdayLetter, lang: AppLanguage = 'es-LA'): string {
  const s = getTranslations(lang).settings;
  switch (day) {
    case 'L': return s.dayFullL;
    case 'M': return s.dayFullM;
    case 'X': return s.dayFullX;
    case 'J': return s.dayFullJ;
    case 'V': return s.dayFullV;
    case 'S': return s.dayFullS;
    case 'D': return s.dayFullD;
  }
}

/**
 * Returns the effective working day letters configured for the business.
 */
export function getEffectiveWorkingDays(config?: Partial<SalonConfig> | null): WeekdayLetter[] {
  if (Array.isArray(config?.activeDays) && config!.activeDays!.length > 0) {
    const valid = config!.activeDays!.filter((d): d is WeekdayLetter =>
      WEEKDAY_ORDER.includes(d as WeekdayLetter)
    );
    if (valid.length > 0) return valid;
  }
  return ['L', 'M', 'X', 'J', 'V', 'S'];
}

/**
 * Builds a normalized DayScheduleConfig snapshot from general business hours without fabricating fake values.
 */
export function buildDayScheduleFromGeneral(source: {
  openTime?: string;
  closeTime?: string;
  hasDoubleShift?: boolean;
  morningOpen?: string;
  morningClose?: string;
  lunchStart?: string;
  lunchEnd?: string;
  afternoonOpen?: string;
  afternoonClose?: string;
}): DayScheduleConfig {
  const hasDouble = Boolean(source.hasDoubleShift);
  const openRaw = source.openTime || source.morningOpen || '08:00';
  const closeRaw = !hasDouble
    ? (source.closeTime || source.afternoonClose || source.morningClose || '19:00')
    : (source.closeTime || source.afternoonClose || '19:30');
  const mOpen = timeTo24H(source.morningOpen || openRaw);
  const mClose = timeTo24H(source.morningClose || '12:30');
  const lStart = timeTo24H(source.lunchStart || source.morningClose || '12:30');
  const lEnd = timeTo24H(source.lunchEnd || source.afternoonOpen || '13:30');
  const aOpen = timeTo24H(source.afternoonOpen || '14:00');
  const aClose = timeTo24H(source.afternoonClose || closeRaw);

  return {
    openTime: timeTo24H(openRaw),
    closeTime: timeTo24H(closeRaw),
    hasDoubleShift: hasDouble,
    morningOpen: mOpen,
    morningClose: mClose,
    lunchStart: lStart,
    lunchEnd: lEnd,
    afternoonOpen: aOpen,
    afternoonClose: aClose
  };
}

export interface ResolvedDaySchedule extends DayScheduleConfig {
  isWorkingDay: boolean;
  dayLetter: WeekdayLetter | null;
  isCustomizedDay: boolean;
}

/**
 * Resolves the authoritative operating hours for a specific calendar date,
 * supporting activeDays, general continuous/double-shift schedule, and per-day overrides.
 */
export function resolveScheduleForDate(
  config: Partial<SalonConfig> | null | undefined,
  targetDate: Date | string
): ResolvedDaySchedule {
  const dayLetter = getWeekdayLetterForDate(targetDate);
  const activeDays = getEffectiveWorkingDays(config);

  if (dayLetter && !activeDays.includes(dayLetter)) {
    return {
      isWorkingDay: false,
      dayLetter,
      isCustomizedDay: false,
      hasDoubleShift: false,
      openTime: '',
      closeTime: '',
      morningOpen: '',
      morningClose: '',
      lunchStart: '',
      lunchEnd: '',
      afternoonOpen: '',
      afternoonClose: ''
    };
  }

  const customDayCfg =
    config?.customizeHoursByDay === true &&
    dayLetter &&
    config?.customHoursByDay &&
    config.customHoursByDay[dayLetter]
      ? config.customHoursByDay[dayLetter]!
      : null;

  if (customDayCfg) {
    const hasDouble =
      Boolean(customDayCfg.hasDoubleShift) &&
      Boolean(
        customDayCfg.morningOpen &&
        customDayCfg.morningClose &&
        customDayCfg.afternoonOpen &&
        customDayCfg.afternoonClose
      );
    const open = timeTo24H(customDayCfg.openTime || customDayCfg.morningOpen || config?.openTime || '08:00');
    const close = timeTo24H(
      customDayCfg.closeTime || customDayCfg.afternoonClose || customDayCfg.morningClose || config?.closeTime || '19:00'
    );
    const mOpen = timeTo24H(customDayCfg.morningOpen || open);
    const mClose = timeTo24H(customDayCfg.morningClose || '12:30');
    const lStart = timeTo24H(customDayCfg.lunchStart || customDayCfg.morningClose || '12:30');
    const lEnd = timeTo24H(customDayCfg.lunchEnd || customDayCfg.afternoonOpen || '13:30');
    const aOpen = timeTo24H(customDayCfg.afternoonOpen || '14:00');
    const aClose = timeTo24H(customDayCfg.afternoonClose || close);

    return {
      isWorkingDay: true,
      dayLetter,
      isCustomizedDay: true,
      hasDoubleShift: hasDouble,
      openTime: open,
      closeTime: close,
      morningOpen: mOpen,
      morningClose: mClose,
      lunchStart: lStart,
      lunchEnd: lEnd,
      afternoonOpen: aOpen,
      afternoonClose: aClose
    };
  }

  const general = buildDayScheduleFromGeneral(config || {});
  const hasDouble =
    Boolean(general.hasDoubleShift) &&
    Boolean(general.morningOpen && general.morningClose && general.afternoonOpen && general.afternoonClose);

  return {
    isWorkingDay: true,
    dayLetter,
    isCustomizedDay: false,
    ...general,
    hasDoubleShift: hasDouble
  };
}

/**
 * Formats a concise human-readable time range for a DayScheduleConfig
 * e.g. "08:00 – 16:00" or "08:00 – 11:00 / 13:00 – 18:00".
 */
export function formatDayScheduleSummary(schedule: DayScheduleConfig): string {
  if (schedule.hasDoubleShift) {
    return `${timeTo24H(schedule.morningOpen)} – ${timeTo24H(schedule.morningClose)} / ${timeTo24H(schedule.afternoonOpen)} – ${timeTo24H(schedule.afternoonClose)}`;
  }
  const open = timeTo24H(schedule.openTime || schedule.morningOpen || '08:00');
  const close = timeTo24H(schedule.closeTime || schedule.afternoonClose || schedule.morningClose || '19:00');
  return `${open} – ${close}`;
}

/**
 * Validates that a single day/general schedule has non-inverted and non-overlapping hours.
 */
export function validateDayScheduleRange(
  schedule: DayScheduleConfig,
  dayPrefix?: string,
  lang: AppLanguage = 'es-LA'
): string | null {
  const s = getTranslations(lang).settings;
  const wrap = (msg: string) => (dayPrefix ? `${dayPrefix}: ${msg}` : msg);

  if (!schedule.hasDoubleShift) {
    const openMins = parseTimeToMinutes(schedule.openTime || schedule.morningOpen);
    const closeMins = parseTimeToMinutes(schedule.closeTime || schedule.afternoonClose || schedule.morningClose);
    if (openMins >= closeMins) {
      return wrap(s.errScheduleOpenBeforeClose);
    }
    return null;
  }

  const mStart = parseTimeToMinutes(schedule.morningOpen);
  const mEnd = parseTimeToMinutes(schedule.morningClose);
  const aStart = parseTimeToMinutes(schedule.afternoonOpen);
  const aEnd = parseTimeToMinutes(schedule.afternoonClose);
  const lStart = parseTimeToMinutes(schedule.lunchStart || schedule.morningClose);
  const lEnd = parseTimeToMinutes(schedule.lunchEnd || schedule.afternoonOpen);

  if (mStart >= mEnd) {
    return wrap(s.errScheduleMorningBeforeClose);
  }
  if (aStart >= aEnd) {
    return wrap(s.errScheduleAfternoonBeforeClose);
  }
  if (mEnd > aStart) {
    return wrap(s.errScheduleShiftsOverlap);
  }
  if (lStart >= lEnd) {
    return wrap(s.errScheduleLunchRange);
  }
  return null;
}

/**
 * Validates the entire specific-time operating hours configuration before saving.
 */
export function validateSpecificTimeScheduleConfig({
  activeDays,
  customizeHoursByDay,
  generalSchedule,
  customHoursByDay,
  lang = 'es-LA'
}: {
  activeDays: string[];
  customizeHoursByDay: boolean;
  generalSchedule: DayScheduleConfig;
  customHoursByDay?: Partial<Record<WeekdayLetter, DayScheduleConfig>>;
  lang?: AppLanguage;
}): { valid: boolean; error?: string } {
  const s = getTranslations(lang).settings;
  if (!Array.isArray(activeDays) || activeDays.length === 0) {
    return { valid: false, error: s.errSelectWorkingDay };
  }

  if (!customizeHoursByDay) {
    const err = validateDayScheduleRange(generalSchedule, undefined, lang);
    return err ? { valid: false, error: err } : { valid: true };
  }

  for (const dayKey of WEEKDAY_ORDER) {
    if (!activeDays.includes(dayKey)) continue;
    const daySchedule = customHoursByDay?.[dayKey] || generalSchedule;
    const err = validateDayScheduleRange(daySchedule, getWeekdayFullName(dayKey, lang), lang);
    if (err) {
      return { valid: false, error: err };
    }
  }

  return { valid: true };
}

/**
 * Checks whether the business is configured to use specific time-slot bookings.
 * Defaults to true when undefined so every existing business remains 100% unchanged.
 */
export function isSpecificTimeBookingEnabled(config?: Partial<SalonConfig> | null): boolean {
  return config?.useSpecificTimeBooking !== false;
}

/**
 * Returns formatted general operating hours string ONLY when explicitly configured and enabled
 * in daily-quota mode. Never fabricates default hours.
 */
export function getConfiguredGeneralHours(config?: Partial<SalonConfig> | null): string | null {
  if (!config || !config.showGeneralHoursInDailyMode) return null;
  const open = (config.generalOpenTime || '').trim();
  const close = (config.generalCloseTime || '').trim();
  if (!open || !close) return null;
  return `${open} - ${close}`;
}

/**
 * Returns the maximum daily appointment quota for a specific date.
 * Returns 0 if the day is closed according to activeDays.
 */
export function getDailyQuotaLimitForDate(
  config: Partial<SalonConfig> | null | undefined,
  dateOrStr: Date | string
): number {
  const dayLetter = getWeekdayLetterForDate(dateOrStr);
  const activeDays = Array.isArray(config?.activeDays) && config!.activeDays!.length > 0
    ? config!.activeDays!
    : ['L', 'M', 'X', 'J', 'V', 'S'];

  if (dayLetter && !activeDays.includes(dayLetter)) {
    return 0;
  }

  if (dayLetter && config?.dailyQuotaByDay && config.dailyQuotaByDay[dayLetter] !== undefined) {
    const customDayLimit = Number(config.dailyQuotaByDay[dayLetter]);
    if (Number.isFinite(customDayLimit) && customDayLimit >= 0) {
      return Math.floor(customDayLimit);
    }
  }

  const baseLimit = Number(config?.dailyMaxAppointments);
  if (Number.isFinite(baseLimit) && baseLimit >= 1) {
    return Math.floor(baseLimit);
  }
  return 10;
}

/**
 * Checks if an appointment status consumes a daily spot (everything except cancelled).
 */
export function isAppointmentConsumingQuota(apt?: Partial<Appointment> | null): boolean {
  if (!apt) return false;
  const st = String(apt.status || '').toLowerCase().trim();
  const lbl = String(apt.statusLabel || '').toUpperCase().trim();
  return st !== 'cancelada' && st !== 'cancelled' && lbl !== 'CANCELADA' && lbl !== 'CANCELLED' && lbl !== 'ANULADA';
}

/**
 * Counts active (non-cancelled) appointments on a given date for daily quota calculations.
 */
export function countActiveAppointmentsForDate(
  appointments: Appointment[] | undefined,
  targetDate: string
): number {
  if (!Array.isArray(appointments) || !targetDate) return 0;
  const seenIds = new Set<string>();
  let count = 0;

  for (const apt of appointments) {
    if (!apt || !isAppointmentConsumingQuota(apt)) continue;
    if (!isDateMatching(apt.date, targetDate)) continue;
    if (apt.id) {
      if (seenIds.has(apt.id)) continue;
      seenIds.add(apt.id);
    }
    count++;
  }
  return count;
}

export interface DailyQuotaAvailability {
  isWorkingDay: boolean;
  limit: number;
  occupied: number;
  remaining: number;
  isFull: boolean;
}

/**
 * Computes real-time daily quota availability for a business on a given date.
 */
export function getDailyQuotaAvailability(
  config: Partial<SalonConfig> | null | undefined,
  appointments: Appointment[] | undefined,
  targetDate: string
): DailyQuotaAvailability {
  const limit = getDailyQuotaLimitForDate(config, targetDate);
  if (limit <= 0) {
    return {
      isWorkingDay: false,
      limit: 0,
      occupied: 0,
      remaining: 0,
      isFull: true
    };
  }
  const occupied = countActiveAppointmentsForDate(appointments, targetDate);
  const remaining = Math.max(0, limit - occupied);
  return {
    isWorkingDay: true,
    limit,
    occupied,
    remaining,
    isFull: remaining <= 0
  };
}

/**
 * Detects whether an appointment is an arrival-order / untimed booking.
 */
export function isArrivalOrderAppointment(apt?: Partial<Appointment> | null): boolean {
  if (!apt) return false;
  return Boolean(apt.isArrivalOrder || apt.bookingMode === 'daily_quota' || !(apt.time || '').trim());
}

/**
 * Returns the clean localized display string for an appointment's time
 * ("Sin horario asignado" / localized equivalent when untimed, never "00:00").
 */
export function formatAppointmentTimeLabel(
  apt: Partial<Appointment> | null | undefined,
  lang: AppLanguage = 'es-LA',
  variant: 'full' | 'short' = 'full'
): string {
  const rawTime = (apt?.time || '').trim();
  if (rawTime && !apt?.isArrivalOrder && apt?.bookingMode !== 'daily_quota') {
    return rawTime;
  }
  if (rawTime && isArrivalOrderAppointment(apt)) {
    return rawTime;
  }
  const tr = getTranslations(lang);
  return variant === 'short' ? tr.agenda.noAssignedTimeShort : tr.modals.noAssignedTimeLabel;
}

/**
 * Checks whether two date strings match loosely or strictly.
 * Handles variations like "15 de Octubre 2024", "15 de octubre de 2024", "2024-10-15", "16 nov 2026".
 */
export function isDateMatching(dateA?: string, dateB?: string): boolean {
  if (!dateA || !dateB) return false;
  if (dateA.trim() === dateB.trim()) return true;

  const keyA = toCalendarDateKey(dateA);
  const keyB = toCalendarDateKey(dateB);
  if (keyA && keyB) {
    return keyA === keyB;
  }

  const normalize = (str: string) =>
    str
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/\bde\b/g, '')
      .replace(/\s+/g, ' ')
      .trim();

  return normalize(dateA) === normalize(dateB);
}

export const MAX_SLOT_BOOKING_CAPACITY = 100;

/**
 * Resolves the effective max simultaneous bookings per hourly slot.
 * Strictly defaults to 1 whenever `allowMultipleBookingsPerSlot !== true`,
 * ensuring legacy/unconfigured accounts or stylist counts never implicitly allow double bookings.
 */
export function getSlotBookingCapacity(config?: Partial<SalonConfig> | null): number {
  if (!config || config.allowMultipleBookingsPerSlot !== true) {
    return 1;
  }
  const rawMax = Number(
    config.maxBookingsPerSlot ?? config.simultaneousCapacity ?? config.maxSimultaneousAppointments ?? 2
  );
  if (!Number.isFinite(rawMax)) return 2;
  return Math.max(2, Math.min(MAX_SLOT_BOOKING_CAPACITY, Math.floor(rawMax)));
}

/**
 * Resolves real duration in minutes for an existing appointment.
 * Prefers explicit `serviceDurationMin` stored on the appointment, then matching service definition, else 60 min.
 */
export function getAppointmentDurationMinutes(
  apt?: Partial<Appointment> | null,
  config?: Partial<SalonConfig> | null
): number {
  const storedDur = Number(apt?.serviceDurationMin);
  if (Number.isFinite(storedDur) && storedDur > 0) {
    return Math.max(15, Math.floor(storedDur));
  }
  const targetName = (apt?.serviceName || '').toLowerCase().trim();
  if (targetName && Array.isArray(config?.services)) {
    const matched = config!.services.find(
      (s) => s && (s.name || '').toLowerCase().trim() === targetName
    );
    const svcDur = Number(matched?.durationMin);
    if (Number.isFinite(svcDur) && svcDur > 0) {
      return Math.max(15, Math.floor(svcDur));
    }
  }
  return 60;
}

/**
 * Counts active timed appointments overlapping `[startMins, startMins + durationMin)` on `targetDate`.
 */
export function countOverlappingAppointmentsForSlot({
  config,
  targetDate,
  startMins,
  durationMin = 60,
  existingAppointments = [],
  excludeAppointmentId,
  selectedGroomer
}: {
  config?: Partial<SalonConfig> | null;
  targetDate: string;
  startMins: number;
  durationMin?: number;
  existingAppointments?: Partial<Appointment>[];
  excludeAppointmentId?: string;
  selectedGroomer?: string;
}): { overlappingCount: number; groomerConflict: boolean } {
  const endMins = startMins + Math.max(15, durationMin || 60);
  let overlappingCount = 0;
  let groomerConflict = false;
  const seenIds = new Set<string>();

  for (const apt of existingAppointments) {
    if (!apt) continue;
    if (excludeAppointmentId && apt.id === excludeAppointmentId) continue;
    if (apt.id) {
      if (seenIds.has(apt.id)) continue;
      seenIds.add(apt.id);
    }
    if (!(apt.time || '').trim()) continue;
    if (!isAppointmentConsumingQuota(apt)) continue;
    if (!isDateMatching(apt.date, targetDate)) continue;

    const aptStart = parseTimeToMinutes(apt.time);
    const aptDuration = getAppointmentDurationMinutes(apt, config);
    const aptEnd = aptStart + aptDuration;

    // Two intervals [A_start, A_end) and [B_start, B_end) overlap iff A_start < B_end && A_end > B_start
    if (startMins < aptEnd && endMins > aptStart) {
      overlappingCount++;
      if (
        selectedGroomer &&
        apt.groomer &&
        apt.groomer.toLowerCase().trim() === selectedGroomer.toLowerCase().trim()
      ) {
        groomerConflict = true;
      }
    }
  }

  return { overlappingCount, groomerConflict };
}

export interface GenerateSlotsOptions {
  config: SalonConfig;
  selectedDate: string;
  serviceDurationMin?: number;
  existingAppointments?: Appointment[];
  selectedGroomer?: string;
  lang?: AppLanguage;
}

/**
 * Generates available start time slots for appointments based on:
 * 1. Business shift schedules (morning, lunch pause, afternoon, or continuous)
 * 2. Configured interval (15, 30, 45, 60, or -1 = service duration; defaults to 30)
 * 3. Service duration (must finish before closing or before lunch break)
 * 4. Active appointments on the date (overlapping time windows and explicit slot capacity limit)
 */
export function generateAvailableTimeSlots({
  config,
  selectedDate,
  serviceDurationMin = 60,
  existingAppointments = [],
  selectedGroomer,
  lang = 'es-LA'
}: GenerateSlotsOptions): TimeSlot[] {
  if (!config || !selectedDate) return [];

  const resolved = resolveScheduleForDate(config, selectedDate);
  if (!resolved.isWorkingDay) return [];

  const duration = Math.max(15, serviceDurationMin || 60);
  const rawInterval = Number(config.appointmentIntervalMinutes);
  const step = rawInterval === -1
    ? Math.max(15, duration)
    : (rawInterval > 0 ? rawInterval : 30);

  const capacityLimit = getSlotBookingCapacity(config);

  const activeAppointmentsOnDate = existingAppointments.filter((a) => {
    if (!a || !(a.time || '').trim()) return false;
    if (!isAppointmentConsumingQuota(a)) return false;
    return isDateMatching(a.date, selectedDate);
  });

  const hasDouble = resolved.hasDoubleShift;
  const lunchStartMins = hasDouble
    ? parseTimeToMinutes(resolved.lunchStart || resolved.morningClose || '12:30')
    : 0;
  const lunchEndMins = hasDouble
    ? parseTimeToMinutes(resolved.lunchEnd || resolved.afternoonOpen || '13:30')
    : 0;

  const slots: TimeSlot[] = [];
  const tModals = getTranslations(lang).modals;

  const addShiftSlots = (startStr: string, endStr: string) => {
    const shiftStart = parseTimeToMinutes(startStr);
    const shiftEnd = parseTimeToMinutes(endStr);

    if (shiftEnd <= shiftStart) return;

    for (let current = shiftStart; current + duration <= shiftEnd; current += step) {
      const slotStart = current;
      const slotEnd = current + duration;

      if (hasDouble && lunchEndMins > lunchStartMins && slotStart < lunchEndMins && slotEnd > lunchStartMins) {
        continue;
      }

      const timeLabel = formatMinutesToTime(current);
      const { overlappingCount, groomerConflict } = countOverlappingAppointmentsForSlot({
        config,
        targetDate: selectedDate,
        startMins: slotStart,
        durationMin: duration,
        existingAppointments: activeAppointmentsOnDate,
        selectedGroomer
      });

      const isAvailable = overlappingCount < capacityLimit && !groomerConflict;

      slots.push({
        time: timeLabel,
        available: isAvailable,
        bookedCount: overlappingCount,
        reason: groomerConflict || overlappingCount >= capacityLimit
          ? tModals.slotFullReason
          : undefined
      });
    }
  };

  if (hasDouble) {
    addShiftSlots(resolved.morningOpen, resolved.morningClose);
    addShiftSlots(resolved.afternoonOpen, resolved.afternoonClose);
  } else {
    const open = resolved.openTime || resolved.morningOpen || '08:00';
    const close = resolved.closeTime || resolved.afternoonClose || resolved.morningClose || '19:00';
    addShiftSlots(open, close);
  }

  return slots;
}

export interface CustomTimeValidationResult {
  isValid: boolean;
  isOutsideHours: boolean;
  isClosedDay?: boolean;
  isConflict: boolean;
  reason?: string;
  formattedTime12: string; // e.g. "9:15 AM"
  formattedTime24: string; // e.g. "09:15"
}

/**
 * Validates a custom appointment time against:
 * - Working days (activeDays)
 * - Resolved day or general hours (morning, lunch break pause, afternoon, or continuous)
 * - Service duration (must finish before closing or before lunch break begins)
 * - Capacity limit and overlapping active appointments
 */
export function validateCustomAppointmentTime({
  config,
  selectedDate,
  timeStr,
  serviceDurationMin = 60,
  existingAppointments = [],
  excludeAppointmentId,
  selectedGroomer,
  lang = 'es-LA'
}: {
  config: SalonConfig;
  selectedDate: string;
  timeStr: string;
  serviceDurationMin?: number;
  existingAppointments?: Appointment[];
  excludeAppointmentId?: string;
  selectedGroomer?: string;
  lang?: AppLanguage;
}): CustomTimeValidationResult {
  const startMins = parseTimeToMinutes(timeStr);
  const duration = Math.max(15, serviceDurationMin || 60);
  const endMins = startMins + duration;

  const formattedTime12 = formatMinutesTo12H(startMins);
  const formattedTime24 = formatMinutesToTime(startMins);
  const tModals = getTranslations(lang).modals;

  if (!config || !selectedDate || !timeStr) {
    return {
      isValid: false,
      isOutsideHours: true,
      isConflict: false,
      reason: getTranslations(lang).common.emptyField,
      formattedTime12,
      formattedTime24
    };
  }

  const resolved = resolveScheduleForDate(config, selectedDate);
  if (!resolved.isWorkingDay) {
    return {
      isValid: false,
      isOutsideHours: true,
      isClosedDay: true,
      isConflict: false,
      reason: tModals.closedDayReason,
      formattedTime12,
      formattedTime24
    };
  }

  // 1. Business shift hours check
  if (resolved.hasDoubleShift) {
    const mStart = parseTimeToMinutes(resolved.morningOpen || '08:00');
    const mEnd = parseTimeToMinutes(resolved.morningClose || '12:30');
    const aStart = parseTimeToMinutes(resolved.afternoonOpen || '14:00');
    const aEnd = parseTimeToMinutes(resolved.afternoonClose || '19:30');
    const lStart = parseTimeToMinutes(resolved.lunchStart || resolved.morningClose || '12:30');
    const lEnd = parseTimeToMinutes(resolved.lunchEnd || resolved.afternoonOpen || '13:30');

    // Check if it overlaps with lunch pause
    if (lEnd > lStart && startMins < lEnd && endMins > lStart) {
      return {
        isValid: false,
        isOutsideHours: true,
        isConflict: false,
        reason: `${tModals.lunchBreakReason} (${formatMinutesTo12H(lStart)} - ${formatMinutesTo12H(lEnd)})`,
        formattedTime12,
        formattedTime24
      };
    }

    const fallsInMorning = startMins >= mStart && endMins <= mEnd;
    const fallsInAfternoon = startMins >= aStart && endMins <= aEnd;

    if (!fallsInMorning && !fallsInAfternoon) {
      return {
        isValid: false,
        isOutsideHours: true,
        isConflict: false,
        reason: `${tModals.outsideHoursReason} (${formattedTime12})`,
        formattedTime12,
        formattedTime24
      };
    }
  } else {
    const openMins = parseTimeToMinutes(resolved.openTime || resolved.morningOpen || '08:00');
    const closeMins = parseTimeToMinutes(resolved.closeTime || resolved.afternoonClose || resolved.morningClose || '19:00');

    if (startMins < openMins || endMins > closeMins) {
      return {
        isValid: false,
        isOutsideHours: true,
        isConflict: false,
        reason: `${tModals.outsideHoursReason} (${formatMinutesTo12H(openMins)} - ${formatMinutesTo12H(closeMins)})`,
        formattedTime12,
        formattedTime24
      };
    }
  }

  // 2. Capacity & Overlaps check
  const capacityLimit = getSlotBookingCapacity(config);
  const { overlappingCount, groomerConflict } = countOverlappingAppointmentsForSlot({
    config,
    targetDate: selectedDate,
    startMins,
    durationMin: duration,
    existingAppointments,
    excludeAppointmentId,
    selectedGroomer
  });

  if (groomerConflict) {
    return {
      isValid: false,
      isOutsideHours: false,
      isConflict: true,
      reason: tModals.slotFullReason,
      formattedTime12,
      formattedTime24
    };
  }

  if (overlappingCount >= capacityLimit) {
    return {
      isValid: false,
      isOutsideHours: false,
      isConflict: true,
      reason: `${tModals.slotFullReason} (${overlappingCount}/${capacityLimit})`,
      formattedTime12,
      formattedTime24
    };
  }

  return {
    isValid: true,
    isOutsideHours: false,
    isConflict: false,
    formattedTime12,
    formattedTime24
  };
}

/**
 * Validates whether a specific time slot is available for booking,
 * preventing race conditions or confirmation of incompatible slots.
 */
export function validateSlotAvailability(
  options: GenerateSlotsOptions & { time: string }
): { isValid: boolean; reason?: string } {
  const customCheck = validateCustomAppointmentTime({
    config: options.config,
    selectedDate: options.selectedDate,
    timeStr: options.time,
    serviceDurationMin: options.serviceDurationMin,
    existingAppointments: options.existingAppointments,
    selectedGroomer: options.selectedGroomer,
    lang: options.lang
  });

  if (!customCheck.isValid) {
    return {
      isValid: false,
      reason: customCheck.reason
    };
  }

  return { isValid: true };
}

