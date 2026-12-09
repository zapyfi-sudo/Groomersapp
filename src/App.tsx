import React, { useState, useEffect, useMemo, useRef } from 'react';
import { Pet, SalonConfig, SalonService, Appointment, RetentionPet, ClientReview, UserAccount, BusinessAccountData, WhatsAppTemplate, SaleRecord } from './types';
import { HOTLINK_IMAGES } from './mockData';
import {
  deriveRetentionPets,
  loadLanguage,
  saveLanguage
} from './utils/storage';
import {
  initSaasDatabase,
  getSyncActiveData,
  getSyncActiveAccount,
  getSyncAccountsList,
  persistActiveConfig,
  persistActivePets,
  persistActiveAppointments,
  persistActiveBookedRetentions,
  persistActiveBusinessData,
  persistActiveSales
} from './utils/saasDb';
import {
  syncBusinessToServer,
  fetchBusinessProfile,
  subscribeToBusinessAppointments,
  subscribeToBusinessPets,
  subscribeToBusinessReviews,
  updateAppointmentStatusOnServer,
  fetchLatestAppointmentsAndPets,
  createInternalAppointmentWithResult,
  AppointmentSaveResult,
  subscribeToBusinessSales,
  recordSaleInFirestore,
  syncPetToBackend,
  fetchBusinessReviews,
  verifyAndRepairPublicLink,
  hasPendingCloudSync,
  syncBusinessWithStatus
} from './utils/api';
import {
  AppLanguage,
  LanguageProvider,
  getTranslations,
  isValidAppLanguage,
  resolveAppLanguage,
  saveAppLanguage
} from './utils/i18n';
import { Header } from './components/Header';
import { BottomNav } from './components/BottomNav';
import { RetentionView } from './components/RetentionView';
import { PetProfileView } from './components/PetProfileView';
import { AjustesView } from './components/AjustesView';
import { AgendaView } from './components/AgendaView';
import { InSalonView } from './components/InSalonView';
import { PetListView } from './components/PetListView';
import { AccountAuthModal } from './components/AccountAuthModal';
import { LoginScreen } from './components/LoginScreen';
import { PublicBookingPage } from './components/PublicBookingPage';
import { PublicReviewPage } from './components/PublicReviewPage';
import { NewAppointmentView } from './components/NewAppointmentView';
import { sortPetsByAgendaDate } from './utils/petSorting';
import { getSlotBookingCapacity } from './utils/scheduleUtils';

import { decodePublicProfileToken, extractSlugOnly, slugify } from './utils/slugUtils';
import {
  normalizeAndMergeReviews,
  parseTimestampMs,
  mergeAppointments,
  normalizeAppointmentStatus,
  isAppointmentActiveServiceOrCompleted,
  materializePetFromAppointment,
  doesAppointmentMatchPet
} from './utils/syncHelpers';
import { isDateMatching, isArrivalOrderAppointment } from './utils/scheduleUtils';

function extractPublicIdentifierPreservingCase(raw?: string | null): string {
  if (!raw) return '';
  let str = raw.trim().split('?')[0].split('#')[0];
  if (str.includes('/')) {
    const parts = str.split('/').filter(Boolean);
    str = parts[parts.length - 1] || '';
  }
  return str.replace(/\/+$/, '').trim();
}

function getPublicReviewIdentifierFromUrl(): string | null {
  if (typeof window === 'undefined') return null;

  // 1. Path routing: /calificar/:idOrSlug, /opiniones/:idOrSlug, /review/:idOrSlug, /reviews/:idOrSlug, /calificaciones/:idOrSlug
  const path = window.location.pathname;
  const pathMatch = path.match(/^\/(?:calificar|opiniones|review|reviews|calificaciones)\/([^\/?#]+)/i);
  if (pathMatch && pathMatch[1]) {
    try {
      return extractPublicIdentifierPreservingCase(decodeURIComponent(pathMatch[1]));
    } catch {
      return extractPublicIdentifierPreservingCase(pathMatch[1]);
    }
  }

  // 2. Query params: ?calificar=slug or ?review=slug
  const searchParams = new URLSearchParams(window.location.search);
  const explicitReview = searchParams.get('calificar') || searchParams.get('review') || searchParams.get('opinion');
  if (explicitReview) {
    return extractPublicIdentifierPreservingCase(explicitReview) || explicitReview.trim();
  }

  // 3. Hash routing: #calificar/:idOrSlug, #review/:idOrSlug
  const hash = window.location.hash;
  const hashMatch = hash.match(/^#(?:calificar|opiniones|review|reviews|calificaciones)(?:\/([^\/?#]+))?/i);
  if (hashMatch && hashMatch[1]) {
    try {
      return extractPublicIdentifierPreservingCase(decodeURIComponent(hashMatch[1]));
    } catch {
      return extractPublicIdentifierPreservingCase(hashMatch[1]);
    }
  }

  // 4. Exact path match /calificar or /opiniones without slug -> default
  if (path === '/calificar' || path === '/calificar/' || path === '/opiniones' || path === '/opiniones/' || hash === '#calificar') {
    return 'default_review';
  }

  return null;
}

function getPublicBookingIdentifierFromUrl(): string | null {
  if (typeof window === 'undefined') return null;

  // 1. Path routing: /reservas/:idOrSlug, /book/:idOrSlug, /booking/:idOrSlug, /reservar/:idOrSlug
  const path = window.location.pathname;
  const pathMatch = path.match(/^\/(?:book|booking|reservar|reservas)\/([^\/?#]+)/i);
  if (pathMatch && pathMatch[1]) {
    try {
      return extractPublicIdentifierPreservingCase(decodeURIComponent(pathMatch[1]));
    } catch {
      return extractPublicIdentifierPreservingCase(pathMatch[1]);
    }
  }

  // 2. Query params: businessId, bid, slug, or embedded token p
  const searchParams = new URLSearchParams(window.location.search);
  const explicitBiz = searchParams.get('businessId') || searchParams.get('bid') || searchParams.get('slug');
  if (explicitBiz) {
    return extractPublicIdentifierPreservingCase(explicitBiz) || explicitBiz.trim();
  }

  const token = searchParams.get('p') || searchParams.get('token');
  if (token) {
    const decoded = decodePublicProfileToken(token);
    if (decoded && decoded.businessId) {
      return decoded.businessId;
    }
  }

  // 3. Hash routing: #reservas/:idOrSlug, #reservar/:idOrSlug or #book/:idOrSlug
  const hash = window.location.hash;
  const hashMatch = hash.match(/^#(?:book|booking|reservar|reservas)(?:\/([^\/?#]+))?/i);
  if (hashMatch && hashMatch[1]) {
    try {
      return extractPublicIdentifierPreservingCase(decodeURIComponent(hashMatch[1]));
    } catch {
      return extractPublicIdentifierPreservingCase(hashMatch[1]);
    }
  }

  // 4. ?book=online parameter without explicit id -> invalid identifier to show clean error
  if (searchParams.get('book') === 'online' || hash === '#reservar' || hash === '#reservas' || path === '/reservas' || path === '/book') {
    return explicitBiz || 'not_specified_business';
  }

  return null;
}

export default function App() {
  // Check if current URL is a public booking or public review page request
  const [urlBookingId, setUrlBookingId] = useState<string | null>(() => getPublicBookingIdentifierFromUrl());
  const [urlReviewId, setUrlReviewId] = useState<string | null>(() => getPublicReviewIdentifierFromUrl());
  const [previewBookingId, setPreviewBookingId] = useState<string | null>(null);
  const [previewReviewId, setPreviewReviewId] = useState<string | null>(null);

  useEffect(() => {
    const handleUrlChange = () => {
      setUrlBookingId(getPublicBookingIdentifierFromUrl());
      setUrlReviewId(getPublicReviewIdentifierFromUrl());
    };
    window.addEventListener('popstate', handleUrlChange);
    return () => window.removeEventListener('popstate', handleUrlChange);
  }, []);

  // Synchronous initial state from local persistent cache (zero flicker / immediate render)
  const initialData = useMemo(() => getSyncActiveData(), []);
  const initialAccount = useMemo(() => getSyncActiveAccount(), []);
  const initialAccountsList = useMemo(() => getSyncAccountsList(), []);

  // Multi-User SaaS Account State
  const [activeAccount, setActiveAccount] = useState<UserAccount | null>(initialAccount);
  const [accountsList, setAccountsList] = useState<UserAccount[]>(initialAccountsList);
  const [isAccountModalOpen, setIsAccountModalOpen] = useState<boolean>(false);

  // Business Data State
  const [salonConfig, setSalonConfig] = useState<SalonConfig>(initialData.config);
  const salonConfigRef = useRef<SalonConfig>(initialData.config);
  salonConfigRef.current = salonConfig;
  const [pets, setPets] = useState<Pet[]>(() => sortPetsByAgendaDate(initialData.pets, initialData.appointments));
  const [appointments, setAppointments] = useState<Appointment[]>(initialData.appointments);
  const [currentLanguage, setCurrentLanguage] = useState<AppLanguage>(() => {
    if (initialAccount && isValidAppLanguage(initialData.config?.language)) {
      return initialData.config.language;
    }
    return loadLanguage();
  });
  const [bookedRetentions, setBookedRetentions] = useState<string[]>(initialData.bookedRetentions || []);

  // Selected pet for profile view (defaults to the most recently attended pet)
  const [selectedPetId, setSelectedPetId] = useState<string>(() => {
    const sorted = sortPetsByAgendaDate(initialData.pets, initialData.appointments);
    return sorted[0]?.id || initialData.pets[0]?.id || '#PET-2849';
  });

  // Booking from Por Volver
  const [bookingFromRetention, setBookingFromRetention] = useState<{
    isOpen: boolean;
    pet: Pet | null;
    targetDate?: string;
  }>({
    isOpen: false,
    pet: null
  });

  // Real-time sales records state (Mejora 3)
  const [sales, setSales] = useState<SaleRecord[]>(() => {
    return initialData.sales || [];
  });

  // Real-time notification for incoming public bookings (Mejora 1)
  const [newBookingNotification, setNewBookingNotification] = useState<{
    id?: string;
    tutorName: string;
    petName: string;
    serviceName: string;
    time?: string;
    date?: string;
  } | null>(null);

  // Navigation tabs: Agenda, En salón, Clientes, Por volver, Ajustes
  const [currentTab, setCurrentTab] = useState<'retencion' | 'ficha' | 'onboarding' | 'agenda' | 'en_salon' | 'mascotas'>('agenda');

  // Guard ref to prevent initial mount from overwriting IndexedDB with stale fallback state
  const isDbInitialized = useRef<boolean>(false);
  const processedSalesRef = useRef<Set<string>>(new Set());

  // Helper to merge pet records preserving rich existing groomer details
  const mergePetRecords = (existing: Pet, incoming: Pet): Pet => {
    return {
      ...incoming,
      ...existing,
      size: existing.size || incoming.size || 'mediano',
      weightKg: existing.weightKg || incoming.weightKg || 10,
      habitualMood: existing.habitualMood || incoming.habitualMood || 'tranquilo',
      healthAllergies: existing.healthAllergies || incoming.healthAllergies || '',
      handlingObservations: existing.handlingObservations || incoming.handlingObservations || '',
      photoUrl: existing.photoUrl || incoming.photoUrl || '',
      tutor: {
        ...incoming.tutor,
        ...existing.tutor
      },
      lastVisit: existing.lastVisit || incoming.lastVisit,
      visitHistory: (existing.visitHistory && existing.visitHistory.length > 0)
        ? existing.visitHistory
        : (incoming.visitHistory || []),
      recommendedIntervalWeeks: existing.recommendedIntervalWeeks || incoming.recommendedIntervalWeeks || 4,
      returnIntervalType: existing.returnIntervalType || incoming.returnIntervalType,
      customReturnWeeks: existing.customReturnWeeks || incoming.customReturnWeeks,
      nextRecommendedVisitDate: existing.nextRecommendedVisitDate || incoming.nextRecommendedVisitDate,
      isManualEntry: existing.isManualEntry || incoming.isManualEntry
    };
  };

  // Initialize IndexedDB & multi-account database on startup (with automatic migration of legacy data)
  useEffect(() => {
    initSaasDatabase().then((res) => {
      if (res.activeAccount) {
        setActiveAccount(res.activeAccount);
      }
      if (res.accounts && res.accounts.length > 0) {
        setAccountsList(res.accounts);
      }
      if (res.activeData) {
        const sortedPets = sortPetsByAgendaDate(res.activeData.pets, res.activeData.appointments);
        setSalonConfig(res.activeData.config);
        if (res.activeAccount && isValidAppLanguage(res.activeData.config?.language)) {
          const accLang = res.activeData.config.language;
          setCurrentLanguage(accLang);
          saveLanguage(accLang);
          saveAppLanguage(accLang);
        }
        setPets(sortedPets);
        setAppointments(mergeAppointments(res.activeData.appointments));
        setBookedRetentions(res.activeData.bookedRetentions || []);
        setSales(res.activeData.sales || []);
        if (sortedPets.length > 0) {
          setSelectedPetId(sortedPets[0].id);
        }
        isDbInitialized.current = true;

        // Fetch from persistent cloud database (Firestore / Server API) with full owner access
        const bizId = res.activeData.config?.id || res.activeData.businessId || 'biz_main';
        fetchBusinessProfile(bizId, { publicOnly: false })
          .then((profile) => {
            const localCfg = res.activeData?.config;
            if (localCfg) {
              const targetConfig: SalonConfig = profile?.config
                ? {
                    ...localCfg,
                    ...profile.config,
                    id: bizId,
                    bookingSlug: profile.config.bookingSlug || localCfg.bookingSlug || slugify(localCfg.name || bizId, bizId)
                  }
                : {
                    ...localCfg,
                    id: bizId,
                    bookingSlug: localCfg.bookingSlug || slugify(localCfg.name || bizId, bizId)
                  };
              const targetSlug = extractSlugOnly(targetConfig.bookingSlug) || slugify(targetConfig.name || bizId, bizId);
              if (hasPendingCloudSync(bizId)) {
                syncBusinessWithStatus(
                  bizId,
                  targetConfig,
                  res.activeData?.pets,
                  res.activeData?.appointments,
                  res.activeData?.bookedRetentions,
                  res.activeData?.sales
                ).catch(() => {});
              } else {
                verifyAndRepairPublicLink(bizId, targetSlug, targetConfig).catch(() => {});
              }
            }
            if (profile && profile.config) {
              setSalonConfig((prev) => {
                // Helper to detect generic placeholder default services
                const isDefaultPlaceholder = (s: SalonService) =>
                  (s.name === 'Corte Completo + Baño' && s.price === 30) ||
                  (s.name === 'Deslanado Profundo' && s.price === 25) ||
                  (s.name === 'Baño + corte' && s.price === 25000);

                const prevSvcs = prev.services || [];
                const profileSvcs = profile.config.services || [];
                const profileOnlyHasDefaults =
                  profileSvcs.length > 0 &&
                  profileSvcs.some(isDefaultPlaceholder) &&
                  !prevSvcs.some(isDefaultPlaceholder);

                let mergedServices: SalonService[] = [];
                if (prevSvcs.length > 0 && profileOnlyHasDefaults) {
                  mergedServices = prevSvcs;
                } else if (prevSvcs.length >= profileSvcs.length && prevSvcs.length > 0) {
                  const profMap = new Map(profileSvcs.map((s) => [s.id, s]));
                  mergedServices = prevSvcs.map((pSvc) => {
                    const rSvc = profMap.get(pSvc.id);
                    if (rSvc) {
                      return {
                        ...rSvc,
                        imageUrl: pSvc.imageUrl || rSvc.imageUrl,
                        galleryUrls:
                          Array.isArray(pSvc.galleryUrls) && pSvc.galleryUrls.length > 0
                            ? pSvc.galleryUrls
                            : rSvc.galleryUrls
                      };
                    }
                    return pSvc;
                  });
                } else if (profileSvcs.length > 0) {
                  const prevIdMap = new Map(prevSvcs.map((s) => [s.id, s]));
                  const prevNameMap = new Map(prevSvcs.map((s) => [s.name.trim().toLowerCase(), s]));

                  mergedServices = profileSvcs.map((rSvc) => {
                    const match = prevIdMap.get(rSvc.id) || prevNameMap.get(rSvc.name.trim().toLowerCase());
                    if (match) {
                      return {
                        ...rSvc,
                        imageUrl: match.imageUrl || rSvc.imageUrl,
                        galleryUrls:
                          Array.isArray(match.galleryUrls) && match.galleryUrls.length > 0
                            ? match.galleryUrls
                            : rSvc.galleryUrls
                      };
                    }
                    return rSvc;
                  });
                } else {
                  mergedServices = prevSvcs;
                }

                const resolvedLogo =
                  profile.config.logoUrl &&
                  profile.config.logoUrl !== HOTLINK_IMAGES.logo &&
                  profile.config.logoUrl !== 'https://lh3.googleusercontent.com/aida-public/AB6AXuCgNdH5Hthy5Yi-fglcEX4qyy4-SEvVu9xcHv_WWfZ35c1EUd2VD0DrJuG9wAleNXW-bzR2vh9V6ET_9gV6vu71YIH_hwdXOlNwRfXAQXgczXcJRVANXrqeuHKQ6kIkUDcUVxkayIIwkFSpKTw3x6CPOgteHP_fPA2WtPu2oCARFuOhxuBRVEstwPARhMQCimBPElnj6HqxDzP1F4o_YHz7YSdnDgJk6MmbEmeSZykQaKqRT0Pv5BvxHQ'
                    ? profile.config.logoUrl
                    : (prev.logoUrl || profile.config.logoUrl || '');

                const prevUpdatedMs = parseTimestampMs(prev.updatedAt);
                const remoteUpdatedMs = parseTimestampMs(profile.updatedAt || profile.config.updatedAt);
                const isSameBiz = !prev.id || prev.id === profile.businessId;
                const localStrictlyNewer =
                  isSameBiz && prevUpdatedMs > 0 && remoteUpdatedMs > 0 && prevUpdatedMs > remoteUpdatedMs;

                const mergedReviews = normalizeAndMergeReviews(
                  profile.businessId,
                  prev.reviews,
                  profile.config.reviews
                );

                const resolvedLanguage = localStrictlyNewer
                  ? (isValidAppLanguage(prev.language) ? prev.language : profile.config.language)
                  : (isValidAppLanguage(profile.config.language) ? profile.config.language : prev.language);

                if (res.activeAccount && isValidAppLanguage(resolvedLanguage)) {
                  setCurrentLanguage(resolvedLanguage);
                  saveLanguage(resolvedLanguage);
                  saveAppLanguage(resolvedLanguage);
                }

                return {
                  ...prev,
                  ...profile.config,
                  id: profile.businessId,
                  name: localStrictlyNewer
                    ? (prev.name || profile.config.name)
                    : (profile.config.name && profile.config.name !== 'Groomer Aida'
                        ? profile.config.name
                        : (prev.name && prev.name !== 'Groomer Aida' ? prev.name : profile.config.name)),
                  logoUrl: resolvedLogo,
                  country: localStrictlyNewer
                    ? (prev.country !== undefined ? prev.country : profile.config.country)
                    : (profile.config.country !== undefined ? profile.config.country : prev.country),
                  city: localStrictlyNewer
                    ? (prev.city !== undefined ? prev.city : profile.config.city)
                    : (profile.config.city !== undefined ? profile.config.city : prev.city),
                  address: localStrictlyNewer
                    ? (prev.address !== undefined ? prev.address : profile.config.address)
                    : (profile.config.address !== undefined ? profile.config.address : prev.address),
                  language: isValidAppLanguage(resolvedLanguage) ? resolvedLanguage : prev.language,
                  currency: prev.currency || profile.config.currency,
                  bookingSlug: localStrictlyNewer
                    ? (prev.bookingSlug || profile.config.bookingSlug)
                    : (profile.config.bookingSlug || prev.bookingSlug),
                  reviewSlug: localStrictlyNewer
                    ? (prev.reviewSlug || profile.config.reviewSlug)
                    : (profile.config.reviewSlug || prev.reviewSlug),
                  useSpecificTimeBooking: localStrictlyNewer
                    ? (prev.useSpecificTimeBooking !== undefined ? prev.useSpecificTimeBooking : profile.config.useSpecificTimeBooking)
                    : (profile.config.useSpecificTimeBooking !== undefined ? profile.config.useSpecificTimeBooking : prev.useSpecificTimeBooking),
                  dailyMaxAppointments: localStrictlyNewer
                    ? (prev.dailyMaxAppointments ?? profile.config.dailyMaxAppointments)
                    : (profile.config.dailyMaxAppointments ?? prev.dailyMaxAppointments),
                  dailyQuotaByDay: localStrictlyNewer
                    ? (prev.dailyQuotaByDay ?? profile.config.dailyQuotaByDay)
                    : (profile.config.dailyQuotaByDay ?? prev.dailyQuotaByDay),
                  showGeneralHoursInDailyMode: localStrictlyNewer
                    ? (prev.showGeneralHoursInDailyMode ?? profile.config.showGeneralHoursInDailyMode)
                    : (profile.config.showGeneralHoursInDailyMode ?? prev.showGeneralHoursInDailyMode),
                  generalOpenTime: localStrictlyNewer
                    ? (prev.generalOpenTime !== undefined ? prev.generalOpenTime : profile.config.generalOpenTime)
                    : (profile.config.generalOpenTime !== undefined ? profile.config.generalOpenTime : prev.generalOpenTime),
                  generalCloseTime: localStrictlyNewer
                    ? (prev.generalCloseTime !== undefined ? prev.generalCloseTime : profile.config.generalCloseTime)
                    : (profile.config.generalCloseTime !== undefined ? profile.config.generalCloseTime : prev.generalCloseTime),
                  activeDays: localStrictlyNewer
                    ? (prev.activeDays ?? profile.config.activeDays)
                    : (profile.config.activeDays ?? prev.activeDays),
                  customizeHoursByDay: localStrictlyNewer
                    ? (prev.customizeHoursByDay !== undefined ? prev.customizeHoursByDay : profile.config.customizeHoursByDay)
                    : (profile.config.customizeHoursByDay !== undefined ? profile.config.customizeHoursByDay : prev.customizeHoursByDay),
                  customHoursByDay: localStrictlyNewer
                    ? (prev.customHoursByDay ?? profile.config.customHoursByDay)
                    : (profile.config.customHoursByDay ?? prev.customHoursByDay),
                  openTime: localStrictlyNewer ? (prev.openTime || profile.config.openTime) : (profile.config.openTime || prev.openTime),
                  closeTime: localStrictlyNewer ? (prev.closeTime || profile.config.closeTime) : (profile.config.closeTime || prev.closeTime),
                  hasDoubleShift: localStrictlyNewer
                    ? (prev.hasDoubleShift !== undefined ? prev.hasDoubleShift : profile.config.hasDoubleShift)
                    : (profile.config.hasDoubleShift !== undefined ? profile.config.hasDoubleShift : prev.hasDoubleShift),
                  morningOpen: localStrictlyNewer ? (prev.morningOpen || profile.config.morningOpen) : (profile.config.morningOpen || prev.morningOpen),
                  morningClose: localStrictlyNewer ? (prev.morningClose || profile.config.morningClose) : (profile.config.morningClose || prev.morningClose),
                  lunchStart: localStrictlyNewer ? (prev.lunchStart || profile.config.lunchStart) : (profile.config.lunchStart || prev.lunchStart),
                  lunchEnd: localStrictlyNewer ? (prev.lunchEnd || profile.config.lunchEnd) : (profile.config.lunchEnd || prev.lunchEnd),
                  afternoonOpen: localStrictlyNewer ? (prev.afternoonOpen || profile.config.afternoonOpen) : (profile.config.afternoonOpen || prev.afternoonOpen),
                  afternoonClose: localStrictlyNewer ? (prev.afternoonClose || profile.config.afternoonClose) : (profile.config.afternoonClose || prev.afternoonClose),
                  appointmentIntervalMinutes: localStrictlyNewer
                    ? (prev.appointmentIntervalMinutes ?? profile.config.appointmentIntervalMinutes)
                    : (profile.config.appointmentIntervalMinutes ?? prev.appointmentIntervalMinutes),
                  allowMultipleBookingsPerSlot: localStrictlyNewer
                    ? (prev.allowMultipleBookingsPerSlot !== undefined ? prev.allowMultipleBookingsPerSlot : profile.config.allowMultipleBookingsPerSlot)
                    : (profile.config.allowMultipleBookingsPerSlot !== undefined ? profile.config.allowMultipleBookingsPerSlot : prev.allowMultipleBookingsPerSlot),
                  maxBookingsPerSlot: localStrictlyNewer
                    ? (prev.maxBookingsPerSlot ?? profile.config.maxBookingsPerSlot)
                    : (profile.config.maxBookingsPerSlot ?? prev.maxBookingsPerSlot),
                  allowSimultaneousStaff: localStrictlyNewer
                    ? (prev.allowSimultaneousStaff !== undefined ? prev.allowSimultaneousStaff : profile.config.allowSimultaneousStaff)
                    : (profile.config.allowSimultaneousStaff !== undefined ? profile.config.allowSimultaneousStaff : prev.allowSimultaneousStaff),
                  maxSimultaneousAppointments: localStrictlyNewer
                    ? (prev.maxSimultaneousAppointments ?? profile.config.maxSimultaneousAppointments)
                    : (profile.config.maxSimultaneousAppointments ?? prev.maxSimultaneousAppointments),
                  simultaneousCapacity: localStrictlyNewer
                    ? (prev.simultaneousCapacity ?? profile.config.simultaneousCapacity)
                    : (profile.config.simultaneousCapacity ?? prev.simultaneousCapacity),
                  staffMembers: localStrictlyNewer
                    ? (Array.isArray(prev.staffMembers) ? prev.staffMembers : profile.config.staffMembers)
                    : (Array.isArray(profile.config.staffMembers) ? profile.config.staffMembers : prev.staffMembers),
                  services: mergedServices,
                  reviews: mergedReviews,
                  updatedAt: localStrictlyNewer
                    ? prev.updatedAt
                    : (profile.updatedAt || profile.config.updatedAt || prev.updatedAt)
                };
              });

              if (profile.appointments && profile.appointments.length > 0) {
                setAppointments((prev) => {
                  const merged = mergeAppointments(prev, profile.appointments);
                  persistActiveAppointments(merged);
                  return merged;
                });
              }

              if (profile.pets && profile.pets.length > 0) {
                setPets((prev) => {
                  const map = new Map<string, Pet>();
                  for (const p of prev) if (p?.id) map.set(p.id, p);
                  for (const incoming of profile.pets!) {
                    if (!incoming?.id) continue;
                    const existing = map.get(incoming.id);
                    map.set(incoming.id, existing ? mergePetRecords(existing, incoming) : incoming);
                  }
                  const merged = Array.from(map.values());
                  persistActivePets(merged);
                  return merged;
                });
              }

              if (profile.sales && profile.sales.length > 0) {
                setSales((prev) => {
                  const map = new Map<string, SaleRecord>();
                  for (const s of prev) if (s?.id) map.set(s.id, s);
                  for (const s of profile.sales!) if (s?.id) map.set(s.id, s);
                  const merged = Array.from(map.values()).sort((a, b) =>
                    (b.createdAt || '').localeCompare(a.createdAt || '')
                  );
                  persistActiveSales(merged);
                  return merged;
                });
              }
            }
          })
          .catch((err) => {
            console.warn('Initial cloud sync warning:', err);
          });
      }
    }).catch((err) => {
      console.warn('initSaasDatabase warning:', err);
    });
  }, []);

  // Real-time synchronization of public appointments & pets from Cloud Firestore + Server Polling
  useEffect(() => {
    const currentBizId = activeAccount?.businessId || salonConfig?.id || 'biz_main';
    if (!currentBizId) return;

    // 1. Subscribe to real-time incoming public appointments via Firestore
    const unsubApts = subscribeToBusinessAppointments(currentBizId, (incomingApts) => {
      if (!incomingApts) return;

      setAppointments((prev) => {
        const prevIds = new Set(prev.map((a) => a.id));
        const brandNew = incomingApts.filter(
          (a) =>
            !prevIds.has(a.id) &&
            normalizeAppointmentStatus(a.status, a.statusLabel) === 'pendiente'
        );

        if (brandNew.length > 0) {
          const latest = brandNew[0];
          setNewBookingNotification({
            id: latest.id,
            tutorName: latest.tutorName || 'Cliente',
            petName: latest.petName || 'Mascota',
            serviceName: latest.serviceName || 'Servicio de peluquería',
            time: latest.time,
            date: latest.date
          });
          setTimeout(() => setNewBookingNotification(null), 8000);
        }

        const merged = mergeAppointments(prev, incomingApts);
        persistActiveAppointments(merged);
        return merged;
      });
    });

    // 2. Subscribe to real-time incoming pets via Firestore
    const unsubPets = subscribeToBusinessPets(currentBizId, (incomingPets) => {
      if (!incomingPets) return;

      setPets((prev) => {
        const map = new Map<string, Pet>();
        for (const p of prev) if (p?.id) map.set(p.id, p);
        for (const incoming of incomingPets) {
          if (!incoming?.id) continue;
          const existing = map.get(incoming.id);
          if (existing) {
            map.set(incoming.id, mergePetRecords(existing, incoming));
          } else {
            map.set(incoming.id, incoming);
          }
        }
        const merged = Array.from(map.values());
        persistActivePets(merged);
        return merged;
      });
    });

    // 2b. Subscribe to real-time incoming reviews via Firestore
    const unsubReviews = subscribeToBusinessReviews(currentBizId, (incomingReviews) => {
      if (!incomingReviews) return;

      setSalonConfig((prev) => {
        if ((prev.id || 'biz_main') !== currentBizId) return prev;
        const merged = normalizeAndMergeReviews(currentBizId, prev.reviews, incomingReviews);
        const updated: SalonConfig = {
          ...prev,
          reviews: merged
        };
        persistActiveConfig(updated);
        return updated;
      });
    });

    // 2c. Subscribe to real-time incoming sales via Firestore (Mejora 3)
    const unsubSales = subscribeToBusinessSales(currentBizId, (incomingSales) => {
      if (!incomingSales) return;
      setSales((prev) => {
        const map = new Map<string, SaleRecord>();
        for (const s of prev) if (s?.id) map.set(s.id, s);
        for (const s of incomingSales) if (s?.id) map.set(s.id, s);
        const merged = Array.from(map.values());
        merged.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
        persistActiveSales(merged);
        return merged;
      });
    });

    // 3. Periodic server polling (every 8 seconds via Express) + throttled Cloud Firestore focus sync
    // Real-time Firestore updates already arrive via onSnapshot above without burning read quota.
    let lastFirestoreSyncAt = Date.now();
    const pollServerSync = async (includeFirestore = false) => {
      try {
        const latest = await fetchLatestAppointmentsAndPets(currentBizId, { includeFirestore });
        if (latest) {
          if (latest.appointments && latest.appointments.length > 0) {
            setAppointments((prev) => {
              const prevIds = new Set(prev.map((a) => a.id));
              const brandNew = latest.appointments.filter(
                (a) =>
                  !prevIds.has(a.id) &&
                  normalizeAppointmentStatus(a.status, a.statusLabel) === 'pendiente'
              );

              if (brandNew.length > 0) {
                const newest = brandNew[0];
                setNewBookingNotification({
                  id: newest.id,
                  tutorName: newest.tutorName || 'Cliente',
                  petName: newest.petName || 'Mascota',
                  serviceName: newest.serviceName || 'Servicio de peluquería',
                  time: newest.time,
                  date: newest.date
                });
                setTimeout(() => setNewBookingNotification(null), 8000);
              }

              const merged = mergeAppointments(prev, latest.appointments);
              persistActiveAppointments(merged);
              return merged;
            });
          }

          if (latest.pets && latest.pets.length > 0) {
            setPets((prev) => {
              const map = new Map<string, Pet>();
              for (const p of prev) if (p?.id) map.set(p.id, p);
              for (const incoming of latest.pets) {
                if (!incoming?.id) continue;
                const existing = map.get(incoming.id);
                map.set(incoming.id, existing ? mergePetRecords(existing, incoming) : incoming);
              }
              const merged = Array.from(map.values());
              persistActivePets(merged);
              return merged;
            });
          }

          if (latest.sales && latest.sales.length > 0) {
            setSales((prev) => {
              const map = new Map<string, SaleRecord>();
              for (const s of prev) if (s?.id) map.set(s.id, s);
              for (const s of latest.sales!) if (s?.id) map.set(s.id, s);
              const merged = Array.from(map.values()).sort((a, b) =>
                (b.createdAt || '').localeCompare(a.createdAt || '')
              );
              persistActiveSales(merged);
              return merged;
            });
          }
        }
      } catch (err) {
        console.warn('Background server polling error:', err);
      }
    };

    pollServerSync(false);
    const pollInterval = setInterval(() => pollServerSync(false), 8000);

    const onFocus = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return;
      }
      const now = Date.now();
      const shouldSyncFirestore = now - lastFirestoreSyncAt > 300000;
      if (shouldSyncFirestore) {
        lastFirestoreSyncAt = now;
      }
      pollServerSync(shouldSyncFirestore);
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);

    return () => {
      unsubApts();
      unsubPets();
      unsubReviews();
      unsubSales();
      clearInterval(pollInterval);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onFocus);
    };
  }, [activeAccount?.businessId, salonConfig?.id]);

  // Auto-sync: Guarantee any appointment that has been started (en_salon, en_corte, por_retirar, completado)
  // is registered in sales state and persisted permanently (Mejora 3)
  useEffect(() => {
    if (!appointments || appointments.length === 0) return;
    const currentBizId = activeAccount?.businessId || salonConfig?.id || 'biz_main';

    const existingSalesMap = new Map<string, SaleRecord>();
    for (const s of sales) {
      if (s?.id) existingSalesMap.set(s.appointmentId || s.id, s);
    }

    let hasAdded = false;
    for (const apt of appointments) {
      const isStarted =
        apt.status === 'en_salon' ||
        apt.status === 'en_corte' ||
        apt.status === 'por_retirar' ||
        apt.status === 'completado';

      if (!isStarted) continue;

      const key = apt.id;
      if (processedSalesRef.current.has(key)) continue;
      if (!existingSalesMap.has(key)) {
        let priceVal = Number(apt.salesRecordedAmount);
        if (!priceVal || isNaN(priceVal) || priceVal <= 0) {
          priceVal = Number(String(apt.price).replace(/[^0-9.,]/g, '').replace(',', '.'));
        }
        if (!priceVal || isNaN(priceVal) || priceVal <= 0) {
          const matched = salonConfig.services?.find(
            (s) => s.name?.toLowerCase().trim() === apt.serviceName?.toLowerCase().trim()
          );
          if (matched) {
            priceVal = Number(matched.price);
          }
        }

        if (priceVal > 0) {
          const dateIso = apt.serviceStartedAt || apt.createdAt || new Date().toISOString();
          const autoSale: SaleRecord = {
            id: apt.saleRecordId || `sale_${apt.id}`,
            appointmentId: apt.id,
            businessId: currentBizId,
            petId: apt.petId,
            petName: apt.petName,
            breed: apt.breed,
            tutorName: apt.tutorName,
            tutorPhone: apt.tutorPhone,
            serviceName: apt.serviceName,
            amount: priceVal,
            servicePrice: priceVal,
            finalPrice: priceVal,
            currency: apt.currency || salonConfig.currency || 'MXN',
            groomer: apt.groomer || 'Personal de turno',
            paymentStatus: apt.paymentStatus || 'cobrado',
            date: apt.date || dateIso.split('T')[0],
            time: apt.time || (isArrivalOrderAppointment(apt) ? getTranslations(currentLanguage).inSalonView.arrivalOrderValue : 'En servicio'),
            createdAt: apt.createdAt || dateIso,
            serviceStartedAt: apt.serviceStartedAt || dateIso,
            status: (apt.status as any) || 'en_salon'
          };
          existingSalesMap.set(key, autoSale);
          processedSalesRef.current.add(key);
          hasAdded = true;
          recordSaleInFirestore(currentBizId, autoSale).catch(() => {});
          fetch(`/api/businesses/${encodeURIComponent(currentBizId)}/sales`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ sale: autoSale })
          }).catch(() => {});
        }
      }
    }

    if (hasAdded) {
      const merged = Array.from(existingSalesMap.values());
      setSales(merged);
      persistActiveSales(merged);
    }
  }, [appointments, salonConfig.services, salonConfig.currency, activeAccount?.businessId, salonConfig?.id]);

  // Immediate Persistent Auto-Save to IndexedDB, Mirror, and Server API
  useEffect(() => {
    if (!isDbInitialized.current) return;
    if (salonConfig) {
      persistActiveConfig(salonConfig);
    }
  }, [salonConfig]);

  useEffect(() => {
    if (!isDbInitialized.current) return;
    persistActivePets(pets);
  }, [pets]);

  useEffect(() => {
    if (!isDbInitialized.current) return;
    persistActiveAppointments(appointments);
  }, [appointments]);

  useEffect(() => {
    if (!isDbInitialized.current) return;
    saveLanguage(currentLanguage);
    saveAppLanguage(currentLanguage);
  }, [currentLanguage]);

  useEffect(() => {
    if (!isDbInitialized.current) return;
    persistActiveBookedRetentions(bookedRetentions);
  }, [bookedRetentions]);

  // Immediate language switcher that persists locally AND syncs to the active business config
  const handleUpdateLanguage = (newLang: AppLanguage, options?: { skipRemoteSync?: boolean }) => {
    const resolved = resolveAppLanguage(newLang);
    setCurrentLanguage(resolved);
    saveLanguage(resolved);
    saveAppLanguage(resolved);

    if (activeAccount) {
      const latestConfig = salonConfigRef.current;
      if (latestConfig.language === resolved && options?.skipRemoteSync) {
        return;
      }
      if (latestConfig.language === resolved && resolved === currentLanguage) {
        return;
      }
      const updatedConfig: SalonConfig = {
        ...latestConfig,
        language: resolved,
        updatedAt: options?.skipRemoteSync && latestConfig.updatedAt
          ? latestConfig.updatedAt
          : new Date().toISOString()
      };
      salonConfigRef.current = updatedConfig;
      setSalonConfig(updatedConfig);
      persistActiveConfig(updatedConfig).catch(() => {});
      if (!options?.skipRemoteSync) {
        const currentBizId = activeAccount.businessId || updatedConfig.id || 'biz_main';
        syncBusinessToServer(
          currentBizId,
          updatedConfig,
          pets,
          appointments,
          bookedRetentions,
          sales
        ).catch(() => {});
      }
    }
  };

  // Derived dynamic Retention Pets directly from real Pet state
  const retentionPets: RetentionPet[] = useMemo(() => {
    return deriveRetentionPets(pets, salonConfig.name, bookedRetentions, appointments, currentLanguage);
  }, [pets, salonConfig.name, bookedRetentions, appointments, currentLanguage]);

  // Active selected pet (fallback to first pet or clean default)
  const currentPet: Pet = useMemo(() => {
    return pets.find((p) => p.id === selectedPetId) || pets[0] || {
      id: '#PET-1000',
      name: 'Sin Mascota',
      breed: 'Mestizo',
      age: '1 año',
      gender: 'Macho',
      weightKg: 10,
      isVip: false,
      photoUrl: '',
      tutor: { name: 'Tutor', phone: '', rawPhone: '' },
      habitualMood: 'tranquilo',
      healthAllergies: '',
      handlingObservations: '',
      lastVisit: {
        id: 'v-0',
        date: 'Hoy',
        serviceName: 'Baño',
        price: 20,
        currency: salonConfig.currency,
        mood: 'tranquilo',
        paid: true,
        photos: {}
      },
      visitHistory: [],
      recommendedIntervalWeeks: 6
    };
  }, [pets, selectedPetId, salonConfig.currency]);

  // Account switching / login handler
  const handleAccountChanged = (newData: BusinessAccountData, newAccount: UserAccount) => {
    const targetBizId = newAccount.businessId || newData.config?.id || 'biz_main';
    const normalizedConfig: SalonConfig = {
      ...newData.config,
      id: targetBizId,
      email: newData.config?.email || newAccount.email,
      reviews: normalizeAndMergeReviews(targetBizId, newData.config?.reviews)
    };

    const initialApts = mergeAppointments(newData.appointments || []);
    setActiveAccount(newAccount);
    setSalonConfig(normalizedConfig);
    if (isValidAppLanguage(normalizedConfig.language)) {
      setCurrentLanguage(normalizedConfig.language);
      saveLanguage(normalizedConfig.language);
      saveAppLanguage(normalizedConfig.language);
    }
    setPets(sortPetsByAgendaDate(newData.pets || [], initialApts));
    setAppointments(initialApts);
    setBookedRetentions(newData.bookedRetentions || []);
    setSales(newData.sales || []);
    if (newData.pets.length > 0) {
      setSelectedPetId(newData.pets[0].id);
    }

    setAccountsList((prev) => {
      const exists = prev.some((a) => a.id === newAccount.id);
      if (!exists) return [...prev, newAccount];
      return prev.map((a) => (a.id === newAccount.id ? newAccount : a));
    });

    // Reconcile remote cloud/server location, reviews, appointments, pets, and sales after login/switch
    fetchBusinessProfile(targetBizId, { publicOnly: false })
      .then((profile) => {
        const effectiveConfig: SalonConfig = profile?.config
          ? {
              ...normalizedConfig,
              ...profile.config,
              id: targetBizId,
              bookingSlug:
                profile.config.bookingSlug ||
                normalizedConfig.bookingSlug ||
                slugify(normalizedConfig.name || targetBizId, targetBizId)
            }
          : {
              ...normalizedConfig,
              id: targetBizId,
              bookingSlug:
                normalizedConfig.bookingSlug ||
                slugify(normalizedConfig.name || targetBizId, targetBizId)
            };
        const effectiveSlug =
          extractSlugOnly(effectiveConfig.bookingSlug) ||
          slugify(effectiveConfig.name || targetBizId, targetBizId);
        if (hasPendingCloudSync(targetBizId)) {
          syncBusinessWithStatus(
            targetBizId,
            effectiveConfig,
            newData.pets,
            initialApts,
            newData.bookedRetentions,
            newData.sales
          ).catch(() => {});
        } else {
          verifyAndRepairPublicLink(targetBizId, effectiveSlug, effectiveConfig).catch(() => {});
        }

        if (!profile || !profile.config || profile.businessId !== targetBizId) return;
        setSalonConfig((prev) => {
          if ((prev.id || 'biz_main') !== targetBizId) return prev;
          const prevUpdatedMs = parseTimestampMs(prev.updatedAt);
          const remoteUpdatedMs = parseTimestampMs(profile.updatedAt || profile.config.updatedAt);
          const localStrictlyNewer = prevUpdatedMs > 0 && remoteUpdatedMs > 0 && prevUpdatedMs > remoteUpdatedMs;
          const mergedReviews = normalizeAndMergeReviews(targetBizId, prev.reviews, profile.config.reviews);
          const resolvedLang = localStrictlyNewer
            ? (isValidAppLanguage(prev.language) ? prev.language : profile.config.language)
            : (isValidAppLanguage(profile.config.language) ? profile.config.language : prev.language);

          if (isValidAppLanguage(resolvedLang)) {
            setCurrentLanguage(resolvedLang);
            saveLanguage(resolvedLang);
            saveAppLanguage(resolvedLang);
          }

          return {
            ...prev,
            ...profile.config,
            id: targetBizId,
            email: profile.config.email || prev.email || newAccount.email,
            name: localStrictlyNewer ? (prev.name || profile.config.name) : (profile.config.name || prev.name),
            logoUrl: profile.config.logoUrl || prev.logoUrl,
            country: localStrictlyNewer
              ? (prev.country !== undefined ? prev.country : profile.config.country)
              : (profile.config.country !== undefined ? profile.config.country : prev.country),
            city: localStrictlyNewer
              ? (prev.city !== undefined ? prev.city : profile.config.city)
              : (profile.config.city !== undefined ? profile.config.city : prev.city),
            address: localStrictlyNewer
              ? (prev.address !== undefined ? prev.address : profile.config.address)
              : (profile.config.address !== undefined ? profile.config.address : prev.address),
            language: isValidAppLanguage(resolvedLang) ? resolvedLang : prev.language,
            bookingSlug: localStrictlyNewer
              ? (prev.bookingSlug || profile.config.bookingSlug)
              : (profile.config.bookingSlug || prev.bookingSlug),
            reviewSlug: localStrictlyNewer
              ? (prev.reviewSlug || profile.config.reviewSlug)
              : (profile.config.reviewSlug || prev.reviewSlug),
            useSpecificTimeBooking: localStrictlyNewer
              ? (prev.useSpecificTimeBooking !== undefined ? prev.useSpecificTimeBooking : profile.config.useSpecificTimeBooking)
              : (profile.config.useSpecificTimeBooking !== undefined ? profile.config.useSpecificTimeBooking : prev.useSpecificTimeBooking),
            dailyMaxAppointments: localStrictlyNewer
              ? (prev.dailyMaxAppointments ?? profile.config.dailyMaxAppointments)
              : (profile.config.dailyMaxAppointments ?? prev.dailyMaxAppointments),
            dailyQuotaByDay: localStrictlyNewer
              ? (prev.dailyQuotaByDay ?? profile.config.dailyQuotaByDay)
              : (profile.config.dailyQuotaByDay ?? prev.dailyQuotaByDay),
            showGeneralHoursInDailyMode: localStrictlyNewer
              ? (prev.showGeneralHoursInDailyMode ?? profile.config.showGeneralHoursInDailyMode)
              : (profile.config.showGeneralHoursInDailyMode ?? prev.showGeneralHoursInDailyMode),
            generalOpenTime: localStrictlyNewer
              ? (prev.generalOpenTime !== undefined ? prev.generalOpenTime : profile.config.generalOpenTime)
              : (profile.config.generalOpenTime !== undefined ? profile.config.generalOpenTime : prev.generalOpenTime),
            generalCloseTime: localStrictlyNewer
              ? (prev.generalCloseTime !== undefined ? prev.generalCloseTime : profile.config.generalCloseTime)
              : (profile.config.generalCloseTime !== undefined ? profile.config.generalCloseTime : prev.generalCloseTime),
            activeDays: localStrictlyNewer
              ? (prev.activeDays ?? profile.config.activeDays)
              : (profile.config.activeDays ?? prev.activeDays),
            customizeHoursByDay: localStrictlyNewer
              ? (prev.customizeHoursByDay !== undefined ? prev.customizeHoursByDay : profile.config.customizeHoursByDay)
              : (profile.config.customizeHoursByDay !== undefined ? profile.config.customizeHoursByDay : prev.customizeHoursByDay),
            customHoursByDay: localStrictlyNewer
              ? (prev.customHoursByDay ?? profile.config.customHoursByDay)
              : (profile.config.customHoursByDay ?? prev.customHoursByDay),
            openTime: localStrictlyNewer ? (prev.openTime || profile.config.openTime) : (profile.config.openTime || prev.openTime),
            closeTime: localStrictlyNewer ? (prev.closeTime || profile.config.closeTime) : (profile.config.closeTime || prev.closeTime),
            hasDoubleShift: localStrictlyNewer
              ? (prev.hasDoubleShift !== undefined ? prev.hasDoubleShift : profile.config.hasDoubleShift)
              : (profile.config.hasDoubleShift !== undefined ? profile.config.hasDoubleShift : prev.hasDoubleShift),
            morningOpen: localStrictlyNewer ? (prev.morningOpen || profile.config.morningOpen) : (profile.config.morningOpen || prev.morningOpen),
            morningClose: localStrictlyNewer ? (prev.morningClose || profile.config.morningClose) : (profile.config.morningClose || prev.morningClose),
            lunchStart: localStrictlyNewer ? (prev.lunchStart || profile.config.lunchStart) : (profile.config.lunchStart || prev.lunchStart),
            lunchEnd: localStrictlyNewer ? (prev.lunchEnd || profile.config.lunchEnd) : (profile.config.lunchEnd || prev.lunchEnd),
            afternoonOpen: localStrictlyNewer ? (prev.afternoonOpen || profile.config.afternoonOpen) : (profile.config.afternoonOpen || prev.afternoonOpen),
            afternoonClose: localStrictlyNewer ? (prev.afternoonClose || profile.config.afternoonClose) : (profile.config.afternoonClose || prev.afternoonClose),
            appointmentIntervalMinutes: localStrictlyNewer
              ? (prev.appointmentIntervalMinutes ?? profile.config.appointmentIntervalMinutes)
              : (profile.config.appointmentIntervalMinutes ?? prev.appointmentIntervalMinutes),
            allowMultipleBookingsPerSlot: localStrictlyNewer
              ? (prev.allowMultipleBookingsPerSlot !== undefined ? prev.allowMultipleBookingsPerSlot : profile.config.allowMultipleBookingsPerSlot)
              : (profile.config.allowMultipleBookingsPerSlot !== undefined ? profile.config.allowMultipleBookingsPerSlot : prev.allowMultipleBookingsPerSlot),
            maxBookingsPerSlot: localStrictlyNewer
              ? (prev.maxBookingsPerSlot ?? profile.config.maxBookingsPerSlot)
              : (profile.config.maxBookingsPerSlot ?? prev.maxBookingsPerSlot),
            allowSimultaneousStaff: localStrictlyNewer
              ? (prev.allowSimultaneousStaff !== undefined ? prev.allowSimultaneousStaff : profile.config.allowSimultaneousStaff)
              : (profile.config.allowSimultaneousStaff !== undefined ? profile.config.allowSimultaneousStaff : prev.allowSimultaneousStaff),
            maxSimultaneousAppointments: localStrictlyNewer
              ? (prev.maxSimultaneousAppointments ?? profile.config.maxSimultaneousAppointments)
              : (profile.config.maxSimultaneousAppointments ?? prev.maxSimultaneousAppointments),
            simultaneousCapacity: localStrictlyNewer
              ? (prev.simultaneousCapacity ?? profile.config.simultaneousCapacity)
              : (profile.config.simultaneousCapacity ?? prev.simultaneousCapacity),
            staffMembers: localStrictlyNewer
              ? (Array.isArray(prev.staffMembers) ? prev.staffMembers : profile.config.staffMembers)
              : (Array.isArray(profile.config.staffMembers) ? profile.config.staffMembers : prev.staffMembers),
            reviews: mergedReviews,
            updatedAt: localStrictlyNewer
              ? prev.updatedAt
              : (profile.updatedAt || profile.config.updatedAt || prev.updatedAt)
          };
        });

        if (profile.appointments && profile.appointments.length > 0) {
          setAppointments((prev) => {
            const merged = mergeAppointments(prev, profile.appointments);
            persistActiveAppointments(merged);
            return merged;
          });
        }

        if (profile.pets && profile.pets.length > 0) {
          setPets((prev) => {
            const map = new Map<string, Pet>();
            for (const p of prev) if (p?.id) map.set(p.id, p);
            for (const incoming of profile.pets!) {
              if (!incoming?.id) continue;
              const existing = map.get(incoming.id);
              map.set(incoming.id, existing ? mergePetRecords(existing, incoming) : incoming);
            }
            const merged = Array.from(map.values());
            persistActivePets(merged);
            return merged;
          });
        }

        if (profile.sales && profile.sales.length > 0) {
          setSales((prev) => {
            const map = new Map<string, SaleRecord>();
            for (const s of prev) if (s?.id) map.set(s.id, s);
            for (const s of profile.sales!) if (s?.id) map.set(s.id, s);
            const merged = Array.from(map.values()).sort((a, b) =>
              (b.createdAt || '').localeCompare(a.createdAt || '')
            );
            persistActiveSales(merged);
            return merged;
          });
        }
      })
      .catch(() => {});
  };

  // Logout handler (keeps data safely stored in IndexedDB without deleting it)
  const handleLoggedOut = () => {
    setActiveAccount(null);
  };

  const handleUpdatePet = async (updated: Pet): Promise<void> => {
    let nextPets: Pet[] = [];
    setPets((prev) => {
      const exists = prev.some((p) => p.id === updated.id);
      const list = exists
        ? prev.map((p) => (p.id === updated.id ? updated : p))
        : [updated, ...prev];
      nextPets = sortPetsByAgendaDate(list, appointments);
      return nextPets;
    });

    // When a pet receives a new completed visit or recommendation, clear it from bookedRetentions
    // so it naturally re-enters the Por Volver cycle for its NEXT cycle!
    const cleanId = updated.id.replace('#', '');
    const updatedBooked = bookedRetentions.filter((id) => id !== updated.id && id !== cleanId);
    setBookedRetentions(updatedBooked);

    // Atomically persist to IndexedDB AND local sync mirror immediately
    await persistActiveBusinessData({
      pets: nextPets.length > 0 ? nextPets : [updated, ...pets.filter((p) => p.id !== updated.id)],
      bookedRetentions: updatedBooked
    });

    // Background sync to Cloud Firestore & Server API
    const currentBizId = activeAccount?.businessId || salonConfig?.id || 'biz_main';
    syncBusinessToServer(
      currentBizId,
      salonConfig,
      nextPets.length > 0 ? nextPets : [updated, ...pets.filter((p) => p.id !== updated.id)],
      appointments,
      updatedBooked
    ).catch((err) => {
      console.warn('Background server sync warning on pet update:', err);
    });
  };

  const handleSelectPetForProfile = (petId: string) => {
    setSelectedPetId(petId);
    setCurrentTab('ficha');
  };

  const handleSelectPetFromList = (pet: Pet) => {
    setSelectedPetId(pet.id);
    setCurrentTab('ficha');
  };

  const handleMarkAsBooked = (retId: string) => {
    const cleanPetId = retId.replace('ret-', '').replace('#', '');
    const matchedPet = pets.find((p) => p.id.replace('#', '') === cleanPetId);
    const petKey = matchedPet ? matchedPet.id : retId;

    setBookedRetentions((prev) => {
      if (prev.includes(petKey)) {
        return prev.filter((id) => id !== petKey);
      }
      return [...prev, petKey];
    });
  };

  const handleBookFromRetention = (retPet: RetentionPet) => {
    // Find real pet by petId or name
    const cleanPetId = retPet.petId.replace('#', '').toLowerCase();
    const matched =
      pets.find((p) => p.id.replace('#', '').toLowerCase() === cleanPetId) ||
      pets.find((p) => p.name.trim().toLowerCase() === retPet.name.trim().toLowerCase()) ||
      null;

    if (matched) {
      setBookingFromRetention({
        isOpen: true,
        pet: matched,
        targetDate: retPet.nextRecommendedDate
      });
    }
  };

  const handleOpenWhatsApp = (retPet: RetentionPet) => {
    const textEncoded = encodeURIComponent(retPet.suggestedMessage);
    const cleanPhone = retPet.rawPhone || retPet.tutorPhone.replace(/\D/g, '');
    const waUrl = `https://wa.me/${cleanPhone}?text=${textEncoded}`;
    window.open(waUrl, '_blank', 'noopener,noreferrer');
  };

  const handleAddNewPet = () => {
    const currentBizId = activeAccount?.businessId || salonConfig?.id || 'biz_main';
    const newId = `#PET-${Math.floor(1000 + Math.random() * 9000)}`;
    const newPet: Pet = {
      id: newId,
      name: 'Nueva Mascota',
      breed: 'Mestizo',
      age: '2 años',
      gender: 'Macho',
      weightKg: 10,
      isVip: false,
      isManualEntry: true,
      photoUrl: 'https://images.unsplash.com/photo-1543466835-00a7907e9de1?w=400&auto=format&fit=crop&q=80',
      tutor: {
        name: 'Tutor Responsable',
        phone: `${salonConfig.phonePrefix} 11 0000-0000`,
        rawPhone: `${salonConfig.phonePrefix.replace('+', '')}1100000000`
      },
      habitualMood: 'tranquilo',
      healthAllergies: 'Sin afecciones registradas.',
      handlingObservations: 'Manejo habitual sin restricciones.',
      lastVisit: undefined,
      visitHistory: [],
      recommendedIntervalWeeks: 6
    };

    setPets((prev) => {
      const next = [newPet, ...prev];
      persistActivePets(next);
      return next;
    });
    syncPetToBackend(currentBizId, newPet).catch(() => {});
    setSelectedPetId(newId);
    setCurrentTab('ficha');
  };

  const handleAddNewReview = (review: ClientReview) => {
    const currentBizId = activeAccount?.businessId || salonConfig?.id || 'biz_main';
    setSalonConfig((prev) => {
      const merged = normalizeAndMergeReviews(currentBizId, [review], prev.reviews);
      const updated: SalonConfig = {
        ...prev,
        reviews: merged
      };
      persistActiveConfig(updated);
      return updated;
    });
  };

  const handleRefreshReviews = async () => {
    const currentBizId = activeAccount?.businessId || salonConfig?.id || 'biz_main';
    if (!currentBizId) return;
    try {
      const remoteReviews = await fetchBusinessReviews(currentBizId);
      setSalonConfig((prev) => {
        if ((prev.id || 'biz_main') !== currentBizId) return prev;
        const merged = normalizeAndMergeReviews(currentBizId, prev.reviews, remoteReviews);
        if (merged.length === (prev.reviews || []).length) {
          const prevIds = new Set((prev.reviews || []).map((r) => r.id));
          const allMatch = merged.every((r) => prevIds.has(r.id));
          if (allMatch) return prev;
        }
        const updated: SalonConfig = {
          ...prev,
          reviews: merged
        };
        persistActiveConfig(updated);
        return updated;
      });
    } catch (err) {
      console.warn('Could not refresh reviews:', err);
    }
  };

  // Cross-Module Automation: Persist appointment & petSnapshot; defer Pet ficha creation until service starts or completes (Etapa 6)
  const handleAddNewAppointment = async (
    newApt: Appointment,
    newPetData?: Partial<Pet>
  ): Promise<AppointmentSaveResult> => {
    const prevAppointments = appointments;
    const prevPets = pets;
    try {
      const currentBizId = activeAccount?.businessId || salonConfig?.id || 'biz_main';
      const nowIso = new Date().toISOString();

      // 1. Duplicate Prevention: Check for existing appointment by ID or semantic match
      const existingApt = appointments.find(
        (a) =>
          a.id === newApt.id ||
          (a.petName?.trim().toLowerCase() === newApt.petName?.trim().toLowerCase() &&
            a.tutorName?.trim().toLowerCase() === newApt.tutorName?.trim().toLowerCase() &&
            isDateMatching(a.date, newApt.date) &&
            (a.time || '') === (newApt.time || '') &&
            a.serviceName === newApt.serviceName)
      );

      const existingPet = pets.find(
        (p) =>
          p.id === newApt.petId ||
          (p.name.toLowerCase() === newApt.petName.toLowerCase() &&
            p.tutor.name.toLowerCase() === newApt.tutorName.toLowerCase())
      );

      const incomingPhoto = newApt.beforePhotoUrl || newPetData?.photoUrl || existingPet?.photoUrl;
      const parsedWeight = Number(newPetData?.weightKg) || existingPet?.weightKg || 10;
      const parsedSize = (newPetData as any)?.size || newApt.size || existingPet?.size || 'mediano';
      const resolvedPetId =
        existingPet?.id || newApt.petId || `#PET-${Math.floor(1000 + Math.random() * 9000)}`;

      const petSnapshotPayload: Partial<Pet> = {
        id: resolvedPetId,
        name: newApt.petName,
        breed: newApt.breed || newPetData?.breed || 'Mestizo',
        size: parsedSize,
        weightKg: parsedWeight,
        gender: newPetData?.gender || existingPet?.gender || 'Macho',
        age: newPetData?.age || existingPet?.age || '1 año',
        photoUrl: incomingPhoto,
        habitualMood: (newPetData?.habitualMood as any) || existingPet?.habitualMood || 'tranquilo',
        healthAllergies: newPetData?.healthAllergies,
        handlingObservations: newPetData?.handlingObservations,
        tutor: {
          name: newApt.tutorName || '',
          phone: newApt.tutorPhone || '',
          rawPhone: (newApt.tutorPhone || '').replace(/\D/g, '')
        }
      };

      const resolvedApt: Appointment = existingApt
        ? {
            ...existingApt,
            ...newApt,
            id: existingApt.id,
            businessId: currentBizId,
            petId: resolvedPetId,
            size: parsedSize,
            petSnapshot: petSnapshotPayload,
            updatedAt: nowIso
          }
        : {
            ...newApt,
            businessId: currentBizId,
            petId: resolvedPetId,
            size: parsedSize,
            petSnapshot: petSnapshotPayload,
            createdAt: newApt.createdAt || nowIso,
            updatedAt: nowIso
          };

      const updatedAppointments = mergeAppointments([resolvedApt], appointments);
      setAppointments(updatedAppointments);

      const canonStatus = normalizeAppointmentStatus(resolvedApt.status, resolvedApt.statusLabel);
      const isAptCompleted = canonStatus === 'completado';
      const shouldMaterializePet = isAppointmentActiveServiceOrCompleted(
        resolvedApt.status,
        resolvedApt.statusLabel
      );

      let updatedPets: Pet[] = pets;

      if (existingPet) {
        updatedPets = pets.map((p) => {
          if (p.id !== existingPet.id) return p;
          return {
            ...p,
            breed: resolvedApt.breed || newPetData?.breed || p.breed,
            size: parsedSize,
            age: newPetData?.age || p.age || '1 año',
            gender: newPetData?.gender || p.gender || 'Macho',
            weightKg: parsedWeight,
            photoUrl: incomingPhoto || p.photoUrl,
            habitualMood: (newPetData?.habitualMood as any) || p.habitualMood || 'tranquilo',
            healthAllergies:
              newPetData?.healthAllergies !== undefined
                ? newPetData.healthAllergies
                : p.healthAllergies,
            handlingObservations:
              newPetData?.handlingObservations !== undefined
                ? newPetData.handlingObservations
                : p.handlingObservations,
            tutor: {
              ...p.tutor,
              name: resolvedApt.tutorName || p.tutor.name,
              phone: resolvedApt.tutorPhone || p.tutor.phone,
              rawPhone: (resolvedApt.tutorPhone || '').replace(/\D/g, '')
            },
            lastVisit: isAptCompleted
              ? {
                  id: `v-${Date.now()}`,
                  date: resolvedApt.date || 'Hoy',
                  serviceName: resolvedApt.serviceName,
                  price: resolvedApt.price,
                  currency: resolvedApt.currency,
                  mood: (newPetData?.habitualMood as any) || p.habitualMood || 'tranquilo',
                  paid: resolvedApt.paymentStatus === 'cobrado',
                  photos: {
                    beforeUrl: incomingPhoto || p.lastVisit?.photos?.beforeUrl
                  }
                }
              : p.lastVisit,
            visitHistory: isAptCompleted
              ? [
                  {
                    id: `v-${Date.now()}`,
                    date: resolvedApt.date || 'Hoy',
                    serviceName: resolvedApt.serviceName,
                    price: resolvedApt.price,
                    currency: resolvedApt.currency,
                    mood: (newPetData?.habitualMood as any) || p.habitualMood || 'tranquilo',
                    paid: resolvedApt.paymentStatus === 'cobrado',
                    photos: {
                      beforeUrl: incomingPhoto || p.lastVisit?.photos?.beforeUrl
                    }
                  },
                  ...(p.visitHistory || [])
                ]
              : p.visitHistory || [],
            recommendedIntervalWeeks: p.recommendedIntervalWeeks || 4
          };
        });
      } else if (shouldMaterializePet) {
        const createdPet = materializePetFromAppointment(resolvedApt, undefined, petSnapshotPayload);
        updatedPets = [createdPet, ...pets];
      }

      const sortedPets = sortPetsByAgendaDate(updatedPets, updatedAppointments);
      setPets(sortedPets);

      // 3. Atomically persist to IndexedDB AND local mirror immediately
      await persistActiveBusinessData({
        appointments: updatedAppointments,
        pets: sortedPets
      });

      // 4. Save to Cloud Firestore & Server API with atomic quota check
      const saveResult = await createInternalAppointmentWithResult(
        currentBizId,
        resolvedApt,
        petSnapshotPayload
      );

      if (
        !saveResult.success &&
        (saveResult.code === 'SLOT_FULL' ||
          saveResult.code === 'DAILY_QUOTA_FULL' ||
          saveResult.code === 'CLOSED_DAY' ||
          saveResult.code === 'OUTSIDE_HOURS')
      ) {
        // Roll back optimistic state on quota conflict
        setAppointments(prevAppointments);
        setPets(prevPets);
        await persistActiveBusinessData({
          appointments: prevAppointments,
          pets: prevPets
        });
        return saveResult;
      }

      return saveResult.success ? saveResult : { success: true };
    } catch (err) {
      console.error('[HANDLE ADD APPOINTMENT ERROR]', err);
      setAppointments(prevAppointments);
      setPets(prevPets);
      return { success: false, code: 'ERROR' };
    }
  };

  const handleUpdateAppointmentStatus = async (
    appointmentId: string,
    status: string,
    statusLabel: string,
    extraPatch?: Partial<Appointment>
  ): Promise<boolean> => {
    const currentBizId = activeAccount?.businessId || salonConfig?.id || 'biz_main';
    const targetApt = appointments.find((a) => a.id === appointmentId);
    const canonStatus = normalizeAppointmentStatus(status, statusLabel);

    let createdSale: SaleRecord | null = null;
    let salePatch: Partial<Appointment> = {};

    // MEJORA 3: Fuente de ingresos al pulsar «Comenzar servicio» o «Comenzar corte»
    const isStartingService = canonStatus === 'en_salon';
    if (isStartingService && targetApt) {
      const alreadyHasSale =
        Boolean(targetApt.saleRecordId) ||
        (targetApt.salesRecordedAmount !== undefined && Number(targetApt.salesRecordedAmount) > 0) ||
        sales.some((s) => s.appointmentId === appointmentId);

      if (!alreadyHasSale) {
        let rawPrice = Number(targetApt.price);
        if (isNaN(rawPrice) || rawPrice <= 0) {
          const cleaned = String(targetApt.price || '').replace(/[^0-9.,]/g, '').replace(',', '.');
          rawPrice = parseFloat(cleaned);
        }
        if (isNaN(rawPrice) || rawPrice <= 0) {
          const matchedService = salonConfig.services?.find(
            (s) => s.name?.toLowerCase().trim() === targetApt.serviceName?.toLowerCase().trim()
          );
          if (matchedService) {
            rawPrice = Number(matchedService.price) || 0;
          }
        }
        if (isNaN(rawPrice) || rawPrice <= 0) {
          if (extraPatch?.price) {
            rawPrice = Number(extraPatch.price) || 0;
          }
        }

        if (rawPrice > 0) {
          const saleId = targetApt.saleRecordId || `sale_${appointmentId}`;
          const nowIso = new Date().toISOString();

          createdSale = {
            id: saleId,
            appointmentId: targetApt.id,
            businessId: currentBizId,
            petId: targetApt.petId,
            petName: targetApt.petName,
            breed: targetApt.breed,
            tutorName: targetApt.tutorName,
            tutorPhone: targetApt.tutorPhone,
            serviceName: targetApt.serviceName,
            amount: rawPrice,
            servicePrice: rawPrice,
            finalPrice: rawPrice,
            currency: targetApt.currency || salonConfig.currency || 'MXN',
            groomer: targetApt.groomer || 'Personal de turno',
            paymentStatus: targetApt.paymentStatus || 'cobrado',
            date: targetApt.date || nowIso.split('T')[0],
            time: targetApt.time || (isArrivalOrderAppointment(targetApt) ? getTranslations(currentLanguage).inSalonView.arrivalOrderValue : 'En servicio'),
            createdAt: nowIso,
            serviceStartedAt: nowIso,
            status: 'en_salon'
          };

          salePatch = {
            serviceStartedAt: nowIso,
            salesRecordedAmount: rawPrice,
            saleRecordId: saleId
          };
        }
      }
    }

    // Etapa 6: Materialize/update Pet ficha when entering En Salón or Completing service
    let materializedPetToSync: Pet | null = null;
    let petIdPatch: Partial<Appointment> = {};
    if (targetApt && isAppointmentActiveServiceOrCompleted(canonStatus, statusLabel)) {
      const existingPet = pets.find((p) => doesAppointmentMatchPet(targetApt, p));
      const resolvedPet = materializePetFromAppointment(targetApt, existingPet);
      materializedPetToSync = resolvedPet;
      if (targetApt.petId !== resolvedPet.id) {
        petIdPatch = { petId: resolvedPet.id };
      }

      setPets((prev) => {
        const hasMatch = prev.some((p) => p.id === resolvedPet.id);
        const nextList = hasMatch
          ? prev.map((p) => (p.id === resolvedPet.id ? mergePetRecords(p, resolvedPet) : p))
          : [resolvedPet, ...prev];
        const sorted = sortPetsByAgendaDate(nextList, appointments);
        persistActivePets(sorted);
        return sorted;
      });
    }

    const mergedPatch = { ...(extraPatch || {}), ...salePatch, ...petIdPatch };

    const updatedList = appointments.map((a) =>
      a.id === appointmentId
        ? { ...a, status: canonStatus as any, statusLabel, ...mergedPatch }
        : a
    );
    setAppointments(updatedList);

    // 1. Guardar la venta registrada permanentemente si fue creada
    if (createdSale) {
      const saleToSave = createdSale;
      setSales((prev) => {
        const next = [saleToSave, ...prev.filter((s) => s.appointmentId !== appointmentId && s.id !== saleToSave.id)];
        persistActiveSales(next);
        return next;
      });

      recordSaleInFirestore(currentBizId, createdSale).catch(() => {});
      fetch(`/api/businesses/${encodeURIComponent(currentBizId)}/sales`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sale: createdSale })
      }).catch(() => {});
    }

    // 2. Guarantee persistence in local IndexedDB & localStorage cache first
    await persistActiveAppointments(updatedList);

    // 3. Guarantee persistence in Backend Server API & Cloud Firestore
    try {
      await Promise.all([
        updateAppointmentStatusOnServer(currentBizId, appointmentId, canonStatus, statusLabel, mergedPatch),
        materializedPetToSync ? syncPetToBackend(currentBizId, materializedPetToSync) : Promise.resolve(true)
      ]);
    } catch (err) {
      console.warn('Error syncing appointment status update:', err);
    }

    return true;
  };

  const handleSaveWhatsAppTemplate = async (template: WhatsAppTemplate) => {
    const currentTemplates = salonConfig.whatsappTemplates || [];
    const exists = currentTemplates.some(
      (t) => t.id === template.id || t.title.toLowerCase().trim() === template.title.toLowerCase().trim()
    );
    const updatedTemplates = exists
      ? currentTemplates.map((t) =>
          t.id === template.id || t.title.toLowerCase().trim() === template.title.toLowerCase().trim()
            ? template
            : t
        )
      : [...currentTemplates, template];

    const updatedConfig: SalonConfig = {
      ...salonConfig,
      whatsappTemplates: updatedTemplates
    };

    setSalonConfig(updatedConfig);
    await persistActiveConfig(updatedConfig);

    const currentBizId = activeAccount?.businessId || salonConfig?.id || 'biz_main';
    try {
      await syncBusinessToServer(currentBizId, updatedConfig, pets, appointments, bookedRetentions);
    } catch (err) {
      console.warn('Error syncing template to server:', err);
    }
  };

  const urgentCount = useMemo(() => {
    return retentionPets.filter((p) => (p.urgency === 'esta_semana' || p.urgency === 'urgente') && !p.alreadyBooked).length;
  }, [retentionPets]);

  const inSalonAppointmentsCount = useMemo(() => {
    return appointments.filter((a) => {
      const canon = normalizeAppointmentStatus(a.status, a.statusLabel);
      return canon === 'en_salon' || canon === 'por_retirar';
    }).length;
  }, [appointments]);

  const appTr = getTranslations(currentLanguage);

  const renderMainContent = () => {
    // 1. PUBLIC REVIEWS FLOW (Independent public rating form for customers)
    if (urlReviewId) {
      const targetSlugOrId =
        urlReviewId === 'default_review'
          ? salonConfig.reviewSlug || salonConfig.bookingSlug || salonConfig.id || 'biz_main'
          : urlReviewId;

      return (
        <PublicReviewPage
          businessIdOrSlug={targetSlugOrId}
          onReviewSubmitted={(newReview) => {
            handleAddNewReview(newReview);
          }}
        />
      );
    }

    // 1b. ADMIN PREVIEW FLOW FOR REVIEWS ("Probar flujo" from Ajustes -> Calificaciones)
    if (previewReviewId) {
      return (
        <div className="relative">
          <div className="sticky top-0 z-50 bg-[#2e004e] text-white px-4 py-2.5 text-xs flex items-center justify-between shadow-md border-b-2 border-[#f9b900]">
            <span className="font-bold flex items-center gap-1.5 text-[#ffdea1]">
              <span className="material-symbols-outlined text-sm text-[#f9b900]">visibility</span>
              <span>{appTr.publicReview.previewBannerTitle}</span>
            </span>
            <button
              type="button"
              onClick={() => setPreviewReviewId(null)}
              className="px-3 py-1 bg-[#f9b900] text-[#261900] font-bold rounded-lg text-xs hover:bg-[#ffdea1] cursor-pointer"
            >
              {appTr.settings.backToSettings}
            </button>
          </div>
          <PublicReviewPage
            businessIdOrSlug={previewReviewId}
            onReviewSubmitted={(newReview) => {
              handleAddNewReview(newReview);
            }}
          />
        </div>
      );
    }

    // 2. PUBLIC BOOKING LINK FLOW
    if (urlBookingId) {
      return (
        <PublicBookingPage
          businessIdOrSlug={urlBookingId}
          isPreviewMode={false}
          onAppointmentCreated={(newApt, newPetData) => {
            handleAddNewAppointment(newApt, newPetData);
          }}
        />
      );
    }

    // 2b. ADMIN PREVIEW FLOW ("Probar flujo" inside Ajustes)
    if (previewBookingId) {
      return (
        <PublicBookingPage
          businessIdOrSlug={previewBookingId}
          isPreviewMode={true}
          onClosePreview={() => setPreviewBookingId(null)}
          onAppointmentCreated={(newApt, newPetData) => {
            handleAddNewAppointment(newApt, newPetData);
          }}
        />
      );
    }

    // 3. LOGGED-OUT SCREEN: Multi-account login / creation
    if (!activeAccount) {
      return (
        <LoginScreen
          accountsList={accountsList}
          onLoginSuccess={handleAccountChanged}
        />
      );
    }

    // 4. ADMIN SALON DASHBOARD
    return (
      <div className="min-h-screen bg-[#fcf8ff] text-[#1a1a26] flex flex-col font-sans selection:bg-[#f9b900] selection:text-[#261900]">
        {/* Top Application Header */}
        <Header
          currentTab={currentTab}
          onSelectTab={setCurrentTab}
          salonName={salonConfig.name}
          logoUrl={salonConfig.logoUrl}
          urgentCount={urgentCount}
          inSalonCount={inSalonAppointmentsCount}
          currentLanguage={currentLanguage}
          activeAccount={activeAccount}
          onOpenAccountModal={() => setIsAccountModalOpen(true)}
        />

        {/* Floating Real-Time New Booking Notification Banner */}
        {newBookingNotification && (
          <aside
            role="alert"
            aria-live="polite"
            className="fixed top-3 sm:top-5 left-1/2 -translate-x-1/2 z-50 w-[calc(100%-1.5rem)] sm:w-full max-w-lg bg-[#2e004e] text-white rounded-2xl shadow-2xl border-2 border-[#f9b900] p-3.5 sm:p-4 animate-in fade-in slide-in-from-top-4 duration-300 pointer-events-auto box-border"
          >
            <div className="flex items-start gap-3">
              <div className="w-9 h-9 rounded-xl bg-[#f9b900] text-[#261900] flex items-center justify-center shrink-0 shadow-xs mt-0.5">
                <span className="material-symbols-outlined text-xl">notifications_active</span>
              </div>

              <div className="flex-1 min-w-0">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] sm:text-xs font-black uppercase tracking-wider text-[#f9b900]">
                    {appTr.agenda.onlineBookingsAlertTitle}
                  </span>
                  <button
                    type="button"
                    onClick={() => setNewBookingNotification(null)}
                    className="text-white/60 hover:text-white p-1 rounded-lg hover:bg-white/10 transition-colors shrink-0 cursor-pointer"
                    title={appTr.common.close}
                  >
                    <span className="material-symbols-outlined text-base">close</span>
                  </button>
                </div>

                <div className="mt-1 space-y-0.5 text-xs">
                  <div className="font-black text-white break-words">
                    <span className="text-white/70 font-medium">{appTr.agenda.tutorLabel} </span>
                    {newBookingNotification.tutorName}
                  </div>
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-white/90">
                    <span className="font-extrabold text-[#ffdea1] break-words">
                      🐾 {newBookingNotification.petName}
                    </span>
                    <span className="text-white/40">•</span>
                    <span className="text-white break-words font-medium">
                      ✂️ {newBookingNotification.serviceName}
                    </span>
                    <span className="text-white/40">•</span>
                    <span className="text-emerald-300 font-bold whitespace-nowrap">
                      🕒 {newBookingNotification.time || appTr.agenda.arrivalOrderBadge}
                    </span>
                  </div>
                </div>

                <div className="mt-2.5 flex items-center justify-between gap-2 pt-2 border-t border-white/10">
                  <span className="text-[10px] text-white/60">{appTr.agenda.onlineBadge}</span>
                  <button
                    type="button"
                    onClick={() => {
                      setCurrentTab('agenda');
                      setNewBookingNotification(null);
                    }}
                    className="px-3.5 py-1.5 bg-[#f9b900] hover:bg-[#ffdea1] text-[#261900] font-black text-xs rounded-xl shadow-xs transition-all active:scale-95 cursor-pointer flex items-center gap-1.5 shrink-0"
                  >
                    <span className="material-symbols-outlined text-sm">calendar_month</span>
                    <span>{appTr.agenda.reviewPendingBtn}</span>
                  </button>
                </div>
              </div>
            </div>
          </aside>
        )}

        {/* Screen Mode Layout Container */}
        <div className="flex-1 w-full flex justify-center md:pt-16">
          <main className="w-full bg-[#fcf8ff] min-h-screen transition-all shadow-sm">
            {/* Screen: Agenda del Día */}
            {currentTab === 'agenda' && (
              <AgendaView
                appointments={appointments}
                pets={pets}
                onSelectPet={handleSelectPetFromList}
                onNavigateToRetention={() => setCurrentTab('retencion')}
                onAddNewAppointment={handleAddNewAppointment}
                onUpdateAppointmentStatus={handleUpdateAppointmentStatus}
                salonConfig={salonConfig}
                onSaveWhatsAppTemplate={handleSaveWhatsAppTemplate}
                urgentRetentionCount={urgentCount}
                totalRetentionCount={retentionPets.filter((p) => !p.alreadyBooked).length}
                currentLanguage={currentLanguage}
                onNavigateToInSalon={() => setCurrentTab('en_salon')}
              />
            )}

            {/* Screen: En Salón */}
            {currentTab === 'en_salon' && (
              <InSalonView
                appointments={appointments}
                pets={pets}
                salonConfig={salonConfig}
                currentLanguage={currentLanguage}
                onUpdateAppointmentStatus={handleUpdateAppointmentStatus}
                onSelectPetForProfile={handleSelectPetForProfile}
                onNavigateToAgenda={() => setCurrentTab('agenda')}
                onCompleteAndRegisterVisit={(_apt, pet) => {
                  setPets((prev) => {
                    const exists = prev.some((p) => p.id === pet.id);
                    if (exists) return prev;
                    const next = sortPetsByAgendaDate([pet, ...prev], appointments);
                    persistActivePets(next);
                    return next;
                  });
                  setSelectedPetId(pet.id);
                  setCurrentTab('ficha');
                }}
              />
            )}

            {/* Screen: Ajustes y Negocio */}
            {currentTab === 'onboarding' && (
              <AjustesView
                config={salonConfig}
                sales={sales}
                onUpdateConfig={(updated, options) => {
                  const enriched: SalonConfig = {
                    ...updated,
                    email: updated.email || activeAccount?.email || salonConfig.email
                  };
                  salonConfigRef.current = enriched;
                  setSalonConfig(enriched);
                  if (!options?.skipRemoteSync) {
                    syncBusinessToServer(enriched.id || 'biz_main', enriched, pets, appointments, bookedRetentions, sales);
                  }
                }}
                onPreviewClientFlow={() => {
                  setPreviewBookingId(salonConfig.id || salonConfig.bookingSlug || 'biz_main');
                }}
                onPreviewReviewFlow={() => {
                  setPreviewReviewId(salonConfig.reviewSlug || salonConfig.bookingSlug || salonConfig.id || 'biz_main');
                }}
                appointments={appointments}
                onAddNewReview={handleAddNewReview}
                onRefreshReviews={handleRefreshReviews}
                currentLanguage={currentLanguage}
                onUpdateLanguage={handleUpdateLanguage}
                activeAccount={activeAccount}
                onOpenAccountModal={() => setIsAccountModalOpen(true)}
              />
            )}

            {/* Screen: Por Volver */}
            {currentTab === 'retencion' && (
              <RetentionView
                retentionPets={retentionPets}
                onSelectPetForProfile={handleSelectPetForProfile}
                onMarkAsBooked={handleMarkAsBooked}
                onOpenWhatsApp={handleOpenWhatsApp}
                onBookAppointment={handleBookFromRetention}
                currentLanguage={currentLanguage}
              />
            )}

            {/* Screen: Ficha Mascota */}
            {currentTab === 'ficha' && (
              <PetProfileView
                pet={currentPet}
                onUpdatePet={handleUpdatePet}
                onNavigateOnboarding={() => setCurrentTab('onboarding')}
                salonConfig={salonConfig}
                appointments={appointments}
                onAppointmentCompleted={async (appointmentId: string) => {
                  await handleUpdateAppointmentStatus(appointmentId, 'completado', 'COMPLETADO');
                }}
              />
            )}

            {/* Screen: Directorio de Mascotas / Clientes */}
            {currentTab === 'mascotas' && (
              <PetListView
                pets={pets}
                appointments={appointments}
                selectedPetId={selectedPetId}
                onSelectPet={handleSelectPetFromList}
                onAddNewPet={handleAddNewPet}
                currentLanguage={currentLanguage}
              />
            )}
          </main>
        </div>

        {/* Modal Agendar Cita desde Por Volver */}
        {bookingFromRetention.isOpen && bookingFromRetention.pet && (
          <NewAppointmentView
            onClose={() => setBookingFromRetention({ isOpen: false, pet: null })}
            onAppointmentCreated={async (newApt, newPetData) => {
              const res = await handleAddNewAppointment(newApt, newPetData);
              const succeeded = typeof res === 'object' && res !== null ? res.success : res !== false;
              if (succeeded) {
                const petKey = bookingFromRetention.pet?.id || newApt.petId;
                if (petKey) {
                  setBookedRetentions((prev) => (prev.includes(petKey) ? prev : [...prev, petKey]));
                }
                setBookingFromRetention({ isOpen: false, pet: null });
              }
              return res;
            }}
            salonName={salonConfig.name}
            salonAddress={salonConfig.address}
            salonPhone={salonConfig.phone}
            simultaneousCapacity={getSlotBookingCapacity(salonConfig)}
            existingAppointments={appointments}
            existingPets={pets}
            isOnlineClientPortal={false}
            salonConfig={salonConfig}
            initialPet={bookingFromRetention.pet}
            initialDate={bookingFromRetention.targetDate}
          />
        )}

        {/* Account Switcher & SaaS Management Modal */}
        <AccountAuthModal
          isOpen={isAccountModalOpen}
          onClose={() => setIsAccountModalOpen(false)}
          activeAccount={activeAccount}
          accountsList={accountsList}
          onAccountChanged={handleAccountChanged}
          onLoggedOut={handleLoggedOut}
        />

        {/* Mobile Bottom Navigation Bar */}
        <BottomNav
          currentTab={currentTab}
          onSelectTab={setCurrentTab}
          urgentCount={urgentCount}
          inSalonCount={inSalonAppointmentsCount}
          currentLanguage={currentLanguage}
        />
      </div>
    );
  };

  return (
    <LanguageProvider language={currentLanguage} onChangeLanguage={handleUpdateLanguage}>
      {renderMainContent()}
    </LanguageProvider>
  );
}
