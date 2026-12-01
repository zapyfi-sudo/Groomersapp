import { SalonConfig, WhatsAppTemplate } from '../types';
import { COUNTRIES } from './countries';
import { AppLanguage, resolveAppLanguage } from './translations';

export function getDefaultWhatsAppTemplates(lang: AppLanguage = 'es-LA'): WhatsAppTemplate[] {
  if (lang === 'en') {
    return [
      {
        id: 'tmpl-confirmacion',
        title: 'Appointment confirmation',
        content: `Hi {{cliente}} 👋\n\nWe confirm {{mascota}}'s appointment for {{servicio}}.\n\n📅 Date: {{fecha}}\n🕐 Time: {{hora}}\n\nWe look forward to seeing you! 🐶✨`,
        isDefault: true
      },
      {
        id: 'tmpl-recordatorio',
        title: 'Reminder',
        content: `Hi {{cliente}} 👋\n\nJust a reminder about {{mascota}}'s scheduled appointment ({{servicio}}).\n\n📅 Date: {{fecha}}\n🕐 Time: {{hora}}\n\nPlease let us know in advance if you need to reschedule. 🐾`,
        isDefault: false
      },
      {
        id: 'tmpl-personalizado',
        title: 'Custom message',
        content: `Hi {{cliente}}, your appointment for {{mascota}} ({{servicio}}) on {{fecha}} at {{hora}} is confirmed at {{salon}}. See you soon! 🐶✨`,
        isDefault: false
      }
    ];
  }
  if (lang === 'pt') {
    return [
      {
        id: 'tmpl-confirmacion',
        title: 'Confirmação de agendamento',
        content: `Olá, {{cliente}} 👋\n\nConfirmamos o horário de {{mascota}} para o serviço de {{servicio}}.\n\n📅 Data: {{fecha}}\n🕐 Horário: {{hora}}\n\nEsperamos por vocês. Obrigado pela confiança! 🐶✨`,
        isDefault: true
      },
      {
        id: 'tmpl-recordatorio',
        title: 'Lembrete',
        content: `Olá {{cliente}} 👋\n\nLembramos do agendamento de {{mascota}} ({{servicio}}).\n\n📅 Data: {{fecha}}\n🕐 Horário: {{hora}}\n\nAvise com antecedência caso precise reagendar. Até logo! 🐾`,
        isDefault: false
      },
      {
        id: 'tmpl-personalizado',
        title: 'Mensagem personalizada',
        content: `Olá {{cliente}}, o agendamento de {{mascota}} ({{servicio}}) em {{fecha}} às {{hora}} está confirmado na {{salon}}. Até breve! 🐶✨`,
        isDefault: false
      }
    ];
  }
  return DEFAULT_WHATSAPP_TEMPLATES;
}

export const DEFAULT_WHATSAPP_TEMPLATES: WhatsAppTemplate[] = [
  {
    id: 'tmpl-confirmacion',
    title: 'Confirmación de cita',
    content: `Hola, {{cliente}} 👋

Te confirmamos la cita de {{mascota}} para el servicio de {{servicio}}.

📅 Fecha: {{fecha}}
🕐 Hora: {{hora}}

Te esperamos. ¡Gracias por confiar en nosotros! 🐶✨`,
    isDefault: true
  },
  {
    id: 'tmpl-recordatorio',
    title: 'Recordatorio',
    content: `Hola {{cliente}} 👋

Te recordamos la cita programada para {{mascota}} ({{servicio}}).

📅 Fecha: {{fecha}}
🕐 Hora: {{hora}}

Por favor avísanos con tiempo si necesitas reprogramar. ¡Te esperamos! 🐾`,
    isDefault: false
  },
  {
    id: 'tmpl-personalizado',
    title: 'Mensaje personalizado',
    content: `Hola {{cliente}}, tu cita para {{mascota}} ({{servicio}}) el {{fecha}} a las {{hora}} está confirmada en {{salon}}. ¡Nos vemos pronto! 🐶✨`,
    isDefault: false
  }
];

export interface TemplateVariablesSource {
  tutorName?: string;
  petName?: string;
  serviceName?: string;
  date?: string;
  time?: string;
  tutorPhone?: string;
}

/**
 * Replaces dynamic variables with real appointment data.
 * Safely removes brackets or curly tags and avoids any "undefined" / "null".
 */
export function renderWhatsAppTemplate(
  templateContent: string,
  appointment: TemplateVariablesSource,
  salonName: string = '',
  arrivalOrderFallback: string = 'Por orden de llegada (sin horario asignado)'
): string {
  if (!templateContent) return '';

  const cleanTime = (appointment.time || '').trim();
  const displayTime = cleanTime || arrivalOrderFallback;
  const cleanDate = (appointment.date || '').trim();
  const cleanTutor = (appointment.tutorName || '').trim();
  const cleanPet = (appointment.petName || '').trim();
  const cleanService = (appointment.serviceName || '').trim();
  const cleanSalon = salonName.trim();

  let rendered = templateContent;

  // Replacements for Tutor / Cliente
  rendered = rendered.replace(/(\{\{cliente\}\}|\{\{tutor\}\}|\[Nombre del tutor\]|\[tutor\]|\[cliente\])/gi, cleanTutor);

  // Replacements for Mascota
  rendered = rendered.replace(/(\{\{mascota\}\}|\[Nombre de la mascota\]|\[mascota\])/gi, cleanPet);

  // Replacements for Servicio
  rendered = rendered.replace(/(\{\{servicio\}\}|\[Servicio\]|\[servicio\])/gi, cleanService);

  // Replacements for Fecha
  rendered = rendered.replace(/(\{\{fecha\}\}|\[Fecha\]|\[fecha\])/gi, cleanDate);

  // When no specific time is assigned, normalize connector phrases like "a las {{hora}}", "at {{hora}}", "às {{hora}}"
  if (!cleanTime) {
    rendered = rendered
      .replace(/\s+(?:a las|at|às)\s+(\{\{hora\}\}|\[Hora\]|\[hora\])/gi, ` — ${arrivalOrderFallback}`)
      .replace(/(\{\{hora\}\}|\[Hora\]|\[hora\])/gi, displayTime);
  } else {
    rendered = rendered.replace(/(\{\{hora\}\}|\[Hora\]|\[hora\])/gi, displayTime);
  }

  // Replacements for Salon / Negocio
  rendered = rendered.replace(/(\{\{salon\}\}|\[Salon\]|\[Nombre del salón\]|\[negocio\])/gi, cleanSalon);

  // Clean up any remaining undefined / null strings just in case
  rendered = rendered.replace(/undefined/gi, '').replace(/null/gi, '');

  return rendered;
}

/**
 * Intelligently converts concrete values back to reusable dynamic template variables
 * (e.g. replaces "Carlos" with {{cliente}}, "Rocky" with {{mascota}}) so the saved template
 * works seamlessly for future appointments.
 */
export function convertMessageToTemplate(
  message: string,
  appointment: TemplateVariablesSource,
  salonName: string = ''
): string {
  if (!message) return '';

  let templated = message;

  // If variables are already present, keep them. Otherwise, parametrize concrete values:
  if (appointment.tutorName && appointment.tutorName.trim().length > 1) {
    const reg = new RegExp(escapeRegex(appointment.tutorName.trim()), 'g');
    templated = templated.replace(reg, '{{cliente}}');
  }

  if (appointment.petName && appointment.petName.trim().length > 1) {
    const reg = new RegExp(escapeRegex(appointment.petName.trim()), 'g');
    templated = templated.replace(reg, '{{mascota}}');
  }

  if (appointment.serviceName && appointment.serviceName.trim().length > 2) {
    const reg = new RegExp(escapeRegex(appointment.serviceName.trim()), 'g');
    templated = templated.replace(reg, '{{servicio}}');
  }

  if (appointment.date && appointment.date.trim().length > 2) {
    const reg = new RegExp(escapeRegex(appointment.date.trim()), 'g');
    templated = templated.replace(reg, '{{fecha}}');
  }

  if (appointment.time && appointment.time.trim().length > 2) {
    const reg = new RegExp(escapeRegex(appointment.time.trim()), 'g');
    templated = templated.replace(reg, '{{hora}}');
  }

  if (salonName && salonName.trim().length > 2) {
    const reg = new RegExp(escapeRegex(salonName.trim()), 'g');
    templated = templated.replace(reg, '{{salon}}');
  }

  return templated;
}

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Builds a WhatsApp URL with any custom message and normalized phone
 */
export function buildCustomWhatsAppUrl(
  phone: string,
  message: string,
  salonConfig?: SalonConfig
): string {
  const normalizedPhone = normalizePhoneForWhatsApp(phone || '', salonConfig);
  const encodedText = encodeURIComponent(message || '');

  if (!normalizedPhone) {
    return `https://wa.me/?text=${encodedText}`;
  }
  return `https://wa.me/${normalizedPhone}?text=${encodedText}`;
}

/**
 * Normalizes any phone number into clean international format for WhatsApp (wa.me/NUMBER).
 * Ensures:
 * 1. Correct country calling code (e.g. 593 for Ecuador, 54 for Argentina, 52 for Mexico, etc.)
 * 2. Never duplicates country calling code if already present.
 * 3. Removes local leading zeroes (e.g. 0991234567 -> 593991234567).
 * 4. Handles Argentina mobile '9' prefix (54 9 11 ... -> 54911...).
 * 5. Returns pure digits ready for https://wa.me/DIGITS.
 */
export function normalizePhoneForWhatsApp(
  rawPhone: string,
  salonConfig?: SalonConfig
): string {
  if (!rawPhone) return '';

  // 1. Keep only digits
  const cleaned = rawPhone.replace(/[^\d]/g, '');
  if (!cleaned) return '';

  // 2. Identify business country calling code digits
  let defaultCountryPrefix = '54'; // default fallback

  if (salonConfig?.phonePrefix) {
    const prefixDigits = salonConfig.phonePrefix.replace(/[^\d]/g, '');
    if (prefixDigits) defaultCountryPrefix = prefixDigits;
  } else if (salonConfig?.country) {
    const matched = COUNTRIES.find(
      (c) =>
        c.code.toLowerCase() === salonConfig.country?.toLowerCase() ||
        c.name.toLowerCase() === salonConfig.country?.toLowerCase()
    );
    if (matched) {
      defaultCountryPrefix = matched.callingCode.replace(/[^\d]/g, '');
    }
  }

  // 3. If rawPhone started with '+', assume the user already typed an international number
  if (rawPhone.trim().startsWith('+')) {
    // If it's Argentina and missing mobile '9'
    if (cleaned.startsWith('54') && !cleaned.startsWith('549') && cleaned.length === 12) {
      return `549${cleaned.slice(2)}`;
    }
    return cleaned;
  }

  // 4. Special check for Ecuador (593):
  if (defaultCountryPrefix === '593') {
    // If user already wrote 593991234567
    if (cleaned.startsWith('593') && cleaned.length >= 11) {
      return cleaned;
    }
    // If user wrote 0991234567 -> strip leading 0 -> 991234567 -> add 593
    const withoutZero = cleaned.replace(/^0+/, '');
    return `593${withoutZero}`;
  }

  // 5. Special check for Argentina (54):
  if (defaultCountryPrefix === '54') {
    // If starts with 54
    if (cleaned.startsWith('54')) {
      if (cleaned.startsWith('549')) return cleaned;
      const rest = cleaned.slice(2).replace(/^0+/, '');
      return `549${rest}`;
    }
    let local = cleaned.replace(/^0+/, '');
    if (local.startsWith('9') && local.length >= 11) {
      return `54${local}`;
    }
    return `549${local}`;
  }

  // 6. General rule for other countries (e.g. Mexico 52, Spain 34, Chile 56, Colombia 57, Peru 51, etc.):
  if (cleaned.startsWith(defaultCountryPrefix) && cleaned.length > defaultCountryPrefix.length + 6) {
    // Already has country code
    return cleaned;
  }

  // Strip local trunk prefix (leading 0) and prepend country prefix
  const withoutZero = cleaned.replace(/^0+/, '');
  return `${defaultCountryPrefix}${withoutZero}`;
}

/**
 * Builds a standardized, personalized WhatsApp confirmation URL
 */
export function buildWhatsAppConfirmationUrl(
  appointment: {
    petName: string;
    tutorName: string;
    serviceName: string;
    date?: string;
    time: string;
    tutorPhone?: string;
  },
  salonConfig: SalonConfig,
  lang?: AppLanguage
): string {
  const normalizedPhone = normalizePhoneForWhatsApp(appointment.tutorPhone || '', salonConfig);
  const effectiveLang = resolveAppLanguage(lang || salonConfig?.language);
  const salonName = salonConfig?.name || (effectiveLang === 'en' ? 'the salon' : effectiveLang === 'pt' ? 'nosso pet shop' : 'la peluquería');
  const petName = appointment.petName || (effectiveLang === 'en' ? 'your pet' : effectiveLang === 'pt' ? 'seu pet' : 'tu mascota');
  const serviceName = appointment.serviceName || '';
  const dateStr = appointment.date || '';
  const timeStr = (appointment.time || '').trim();

  let message = timeStr
    ? `¡Hola ${appointment.tutorName}! Te confirmamos la cita de ${petName} para ${serviceName} el día ${dateStr} a las ${timeStr} en ${salonName}. ¡Muchas gracias por agendar con nosotros!`
    : `¡Hola ${appointment.tutorName}! Te confirmamos la cita de ${petName} para ${serviceName} el día ${dateStr} (atención por orden de llegada, sin horario asignado) en ${salonName}. ¡Muchas gracias por agendar con nosotros!`;
  if (effectiveLang === 'es-ES') {
    message = timeStr
      ? `¡Hola ${appointment.tutorName}! Te confirmamos la cita de ${petName} para ${serviceName} el día ${dateStr} a las ${timeStr} en ${salonName}. ¡Muchas gracias por reservar con nosotros!`
      : `¡Hola ${appointment.tutorName}! Te confirmamos la cita de ${petName} para ${serviceName} el día ${dateStr} (atención por orden de llegada, sin hora asignada) en ${salonName}. ¡Muchas gracias por reservar con nosotros!`;
  } else if (effectiveLang === 'en') {
    message = timeStr
      ? `Hi ${appointment.tutorName}! Your appointment for ${petName} (${serviceName}) is confirmed for ${dateStr} at ${timeStr} at ${salonName}. Thank you for booking with us!`
      : `Hi ${appointment.tutorName}! Your appointment for ${petName} (${serviceName}) is confirmed for ${dateStr} (served by arrival order, no fixed time) at ${salonName}. Thank you for booking with us!`;
  } else if (effectiveLang === 'pt') {
    message = timeStr
      ? `Olá ${appointment.tutorName}! Confirmamos o agendamento de ${petName} para ${serviceName} no dia ${dateStr} às ${timeStr} na ${salonName}. Muito obrigado por agendar conosco!`
      : `Olá ${appointment.tutorName}! Confirmamos o agendamento de ${petName} para ${serviceName} no dia ${dateStr} (atendimento por ordem de chegada, sem horário fixo) na ${salonName}. Muito obrigado por agendar conosco!`;
  }

  if (!normalizedPhone) {
    return `https://wa.me/?text=${encodeURIComponent(message)}`;
  }

  return `https://wa.me/${normalizedPhone}?text=${encodeURIComponent(message)}`;
}

/**
 * Safely opens a WhatsApp URL in a new window/tab without navigating away or losing context
 */
export function openWhatsAppUrl(url: string, existingWindow?: Window | null): void {
  if (typeof window === 'undefined') return;

  if (existingWindow && !existingWindow.closed) {
    existingWindow.location.href = url;
    return;
  }

  // Try window.open first for direct user gesture handling
  try {
    const win = window.open(url, '_blank', 'noopener,noreferrer');
    if (win) return;
  } catch {}

  // Fallback anchor click
  const a = document.createElement('a');
  a.href = url;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    try {
      document.body.removeChild(a);
    } catch {}
  }, 300);
}
