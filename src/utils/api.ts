import { SalonConfig, SalonService, Appointment, Pet, ClientReview, ReviewRequestState, SaleRecord } from '../types';
import { decodePublicProfileToken, extractSlugOnly, cleanSlugInput } from './slugUtils';
import {
  getBusinessFromFirestore,
  saveBusinessToFirestoreWithResult,
  FirestoreSaveResult,
  SaveBusinessOptions,
  SaveSlugMode,
  SlugSyncStatus,
  SlugOwnershipHints,
  verifyPublicLinkInFirestore,
  repairPublicBusinessInFirestore,
  checkSlugAvailabilityInFirestore,
  addAppointmentToFirestoreWithTimeout,
  addAppointmentToFirestoreResultWithTimeout,
  updateAppointmentInFirestore,
  subscribeToBusinessAppointments,
  subscribeToBusinessPets,
  subscribeToBusinessConfig,
  subscribeToPublicBusinessConfig,
  subscribeToPublicOccupancy,
  addReviewToFirestore,
  subscribeToBusinessReviews,
  updateReviewRequestStateInFirestore,
  subscribeToBusinessSales,
  recordSaleInFirestore,
  fetchSalesFromFirestore,
  upsertPetInFirestore,
  fetchAppointmentsAndPetsFromFirestore,
  getLastFirestoreReadErrorKind,
  isQuotaExhausted
} from './firebase';
import {
  normalizeAndMergeReviews,
  reconcileBusinessSources,
  mergeAppointments
} from './syncHelpers';
import { AppLanguage, getLocaleForLanguage, getTranslations, resolveAppLanguage } from './translations';

export {
  subscribeToBusinessAppointments,
  subscribeToBusinessPets,
  subscribeToBusinessConfig,
  subscribeToPublicBusinessConfig,
  subscribeToPublicOccupancy,
  subscribeToBusinessReviews,
  updateReviewRequestStateInFirestore,
  subscribeToBusinessSales,
  recordSaleInFirestore,
  fetchSalesFromFirestore
};

export interface PublicBusinessResult {
  businessId: string;
  firestoreDocId?: string;
  config: SalonConfig;
  services: SalonService[];
  appointments: Appointment[];
  pets?: Pet[];
  sales?: SaleRecord[];
  updatedAt?: string;
}

export function getApiUrl(path: string): string {
  if (typeof window !== 'undefined') {
    return path;
  }
  const port = process.env.PORT || '3000';
  return `http://localhost:${port}${path.startsWith('/') ? path : '/' + path}`;
}

async function fetchServerProfile(
  rawTarget: string,
  cleanTarget: string,
  options?: { publicOnly?: boolean }
): Promise<{ result: PublicBusinessResult | null; networkError: boolean }> {
  const targetsToTry = [cleanTarget];
  if (rawTarget !== cleanTarget && !targetsToTry.includes(rawTarget)) {
    targetsToTry.push(rawTarget);
  }
  const isPublic = options?.publicOnly !== false;
  let networkError = false;

  for (const target of targetsToTry) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 3000);
    try {
      const url = getApiUrl(`/api/businesses/${encodeURIComponent(target)}${isPublic ? '?public=1' : ''}`);
      const res = await fetch(url, {
        cache: 'no-store',
        headers: { 'Cache-Control': 'no-cache, no-store' },
        signal: controller.signal
      });
      clearTimeout(timeoutId);
      const contentType = res.headers.get('content-type') || '';

      // Ensure the response is valid JSON and not an HTML fallback page from static routing
      if (res.ok && contentType.includes('application/json')) {
        const data = await res.json();
        if (data && data.businessId && data.config) {
          const rawSvcs = data.services && data.services.length > 0 ? data.services : data.config.services || [];
          const cleanSvcs = rawSvcs.filter((s: SalonService) => s && s.id && s.active !== false);
          const mergedReviews = normalizeAndMergeReviews(data.businessId, data.config.reviews);
          const resolvedUpdatedAt = data.updatedAt || data.config.updatedAt;
          const resolvedConfig: SalonConfig = {
            ...data.config,
            id: data.businessId,
            currency: data.config.currency || 'USD',
            services: cleanSvcs,
            reviews: mergedReviews,
            updatedAt: resolvedUpdatedAt
          };

          return {
            result: {
              businessId: data.businessId,
              config: resolvedConfig,
              services: cleanSvcs,
              appointments: data.appointments || [],
              pets: isPublic ? [] : data.pets || [],
              sales: isPublic ? [] : data.sales || [],
              updatedAt: resolvedUpdatedAt
            },
            networkError: false
          };
        }
      }
    } catch {
      clearTimeout(timeoutId);
      networkError = true;
    }
  }
  return { result: null, networkError };
}

async function fetchFirestoreProfile(
  rawTarget: string,
  cleanTarget: string,
  options?: { summaryOnly?: boolean; publicOnly?: boolean; forceFresh?: boolean }
): Promise<PublicBusinessResult | null> {
  try {
    let firestoreResult = await getBusinessFromFirestore(rawTarget, options);
    if (!firestoreResult && cleanTarget !== rawTarget) {
      firestoreResult = await getBusinessFromFirestore(cleanTarget, options);
    }

    if (firestoreResult && firestoreResult.businessId && firestoreResult.config) {
      const cleanSvcs = (firestoreResult.services && firestoreResult.services.length > 0
        ? firestoreResult.services
        : firestoreResult.config.services || []
      ).filter((s) => s && s.id && s.active !== false);

      const mergedReviews = normalizeAndMergeReviews(
        firestoreResult.businessId,
        firestoreResult.config.reviews
      );
      const resolvedUpdatedAt = firestoreResult.updatedAt || firestoreResult.config.updatedAt;

      const resolvedConfig: SalonConfig = {
        ...firestoreResult.config,
        id: firestoreResult.businessId,
        currency: firestoreResult.config.currency || 'USD',
        services: cleanSvcs,
        reviews: mergedReviews,
        updatedAt: resolvedUpdatedAt
      };

      return {
        businessId: firestoreResult.businessId,
        firestoreDocId: firestoreResult.firestoreDocId || firestoreResult.businessId,
        config: resolvedConfig,
        services: cleanSvcs,
        appointments: firestoreResult.appointments || [],
        pets: firestoreResult.pets || [],
        updatedAt: resolvedUpdatedAt
      };
    }
  } catch (err) {
    console.warn('[FIRESTORE PROFILE FETCH ERROR]', err);
  }
  return null;
}

const resolvedBizIdCache = new Map<string, string>();

function rememberResolvedBusinessId(idOrSlug: string | undefined, canonicalId: string): void {
  if (!idOrSlug || !canonicalId) return;
  const raw = idOrSlug.trim();
  const clean = extractSlugOnly(raw) || raw;
  resolvedBizIdCache.set(raw, canonicalId);
  resolvedBizIdCache.set(clean, canonicalId);
}

async function resolveCanonicalBusinessId(businessIdOrSlug: string): Promise<string> {
  const raw = (businessIdOrSlug || '').trim();
  if (!raw) return 'biz_main';
  if (raw.startsWith('biz_') || raw === 'default') return raw;

  const clean = extractSlugOnly(raw) || raw;
  const memHit = resolvedBizIdCache.get(raw) || resolvedBizIdCache.get(clean);
  if (memHit) return memHit;

  if (typeof window !== 'undefined') {
    try {
      const cachedRaw =
        localStorage.getItem(`agendacan_public_biz_${clean}`) ||
        localStorage.getItem(`agendacan_public_biz_${raw}`);
      if (cachedRaw) {
        const parsed = JSON.parse(cachedRaw);
        if (parsed?.businessId) {
          rememberResolvedBusinessId(raw, parsed.businessId);
          return parsed.businessId;
        }
      }
    } catch {}
  }

  try {
    const profile = await fetchBusinessProfile(raw);
    if (profile?.businessId) {
      rememberResolvedBusinessId(raw, profile.businessId);
      return profile.businessId;
    }
  } catch {}

  return raw;
}

export type PublicLookupFailureReason = 'quota_exceeded' | 'network_error' | 'permission_denied' | 'not_found';

export interface BusinessProfileLookupOutcome {
  profile: PublicBusinessResult | null;
  reason?: PublicLookupFailureReason;
}

export async function fetchBusinessProfileWithStatus(
  idOrSlug: string,
  options?: { summaryOnly?: boolean; publicOnly?: boolean; forceFresh?: boolean }
): Promise<BusinessProfileLookupOutcome> {
  if (!idOrSlug) return { profile: null, reason: 'not_found' };
  const rawTarget = idOrSlug.trim();
  const cleanTarget = extractSlugOnly(idOrSlug) || rawTarget;
  const effectiveOptions = {
    summaryOnly: options?.summaryOnly,
    publicOnly: options?.publicOnly ?? true,
    forceFresh: options?.forceFresh
  };

  // 1. Query both Server API and Cloud Firestore in parallel
  const [serverSettled, firestoreSettled] = await Promise.allSettled([
    fetchServerProfile(rawTarget, cleanTarget, { publicOnly: effectiveOptions.publicOnly }),
    fetchFirestoreProfile(rawTarget, cleanTarget, effectiveOptions)
  ]);

  const serverPayload = serverSettled.status === 'fulfilled' ? serverSettled.value : { result: null, networkError: false };
  const serverResult = serverPayload.result;
  const firestoreResult = firestoreSettled.status === 'fulfilled' ? firestoreSettled.value : null;

  let resolvedResult: PublicBusinessResult | null = null;
  if (firestoreResult && serverResult) {
    if (firestoreResult.businessId === serverResult.businessId) {
      const reconciled = reconcileBusinessSources(firestoreResult, serverResult);
      resolvedResult = reconciled
        ? {
            ...reconciled,
            firestoreDocId: firestoreResult.firestoreDocId || firestoreResult.businessId
          }
        : null;
    } else {
      resolvedResult =
        serverResult.businessId === rawTarget || serverResult.businessId === cleanTarget
          ? serverResult
          : firestoreResult;
    }
  } else {
    resolvedResult = firestoreResult || serverResult;
  }

  if (resolvedResult && resolvedResult.businessId && resolvedResult.config) {
    rememberResolvedBusinessId(rawTarget, resolvedResult.businessId);
    if (resolvedResult.config.bookingSlug) {
      rememberResolvedBusinessId(resolvedResult.config.bookingSlug, resolvedResult.businessId);
    }
    if (resolvedResult.config.reviewSlug) {
      rememberResolvedBusinessId(resolvedResult.config.reviewSlug, resolvedResult.businessId);
    }
    if (typeof window !== 'undefined') {
      try {
        const serialized = JSON.stringify(resolvedResult);
        localStorage.setItem(`agendacan_public_biz_${resolvedResult.businessId}`, serialized);
        if (resolvedResult.config.bookingSlug) {
          localStorage.setItem(
            `agendacan_public_biz_${extractSlugOnly(resolvedResult.config.bookingSlug)}`,
            serialized
          );
        }
        if (resolvedResult.config.reviewSlug) {
          localStorage.setItem(
            `agendacan_public_biz_${extractSlugOnly(resolvedResult.config.reviewSlug)}`,
            serialized
          );
        }
      } catch {}
    }
    return { profile: resolvedResult };
  }

  // 2. Fallback: Local storage & IndexedDB cache (strictly for the requested business, NEVER demo data)
  if (typeof window !== 'undefined') {
    try {
      const keysToTry = [`agendacan_public_biz_${cleanTarget}`];
      if (rawTarget !== cleanTarget) {
        keysToTry.push(`agendacan_public_biz_${rawTarget}`);
      }
      if (cleanTarget === 'biz_main' || rawTarget === 'biz_main') {
        keysToTry.push('agendacan_public_biz_biz_main');
      }

      for (const k of keysToTry) {
        const cachedRaw = localStorage.getItem(k);
        if (cachedRaw) {
          const cached = JSON.parse(cachedRaw);
          if (cached && cached.config && cached.businessId) {
            return {
              profile: {
                ...cached,
                config: {
                  ...cached.config,
                  reviews: normalizeAndMergeReviews(cached.businessId, cached.config.reviews)
                }
              }
            };
          }
        }
      }

      // Check local IndexedDB business store (covers owners/devices where localStorage mirror hit 5MB quota)
      const { findBusinessInLocalSaaSDb } = await import('./saasDb');
      const localSaaS = await findBusinessInLocalSaaSDb(rawTarget);
      if (localSaaS && localSaaS.config) {
        return {
          profile: {
            businessId: localSaaS.businessId,
            firestoreDocId: localSaaS.businessId,
            config: localSaaS.config,
            services: localSaaS.services || [],
            appointments: localSaaS.appointments || [],
            pets: localSaaS.pets || [],
            sales: localSaaS.sales || [],
            updatedAt: localSaaS.updatedAt
          }
        };
      }
    } catch {}
  }

  // 3. Query params check ?businessId= or ?bid=
  if (typeof window !== 'undefined' && window.location?.search) {
    try {
      const searchParams = new URLSearchParams(window.location.search);
      const queryBizId = searchParams.get('businessId') || searchParams.get('bid');
      if (queryBizId && queryBizId !== cleanTarget && queryBizId !== rawTarget) {
        const fbResult = await getBusinessFromFirestore(queryBizId, options);
        if (fbResult && fbResult.config) {
          return {
            profile: {
              businessId: fbResult.businessId,
              firestoreDocId: fbResult.firestoreDocId || fbResult.businessId,
              config: fbResult.config,
              services: fbResult.services || fbResult.config.services || [],
              appointments: fbResult.appointments || [],
              updatedAt: fbResult.updatedAt
            }
          };
        }

        const resQuery = await fetch(`/api/businesses/${encodeURIComponent(queryBizId)}`);
        const qContentType = resQuery.headers.get('content-type') || '';
        if (resQuery.ok && qContentType.includes('application/json')) {
          const data = await resQuery.json();
          if (data && data.businessId && data.config) {
            return {
              profile: {
                businessId: data.businessId,
                config: {
                  ...data.config,
                  reviews: normalizeAndMergeReviews(data.businessId, data.config.reviews)
                },
                services: data.services || data.config.services || [],
                appointments: data.appointments || [],
                updatedAt: data.updatedAt || data.config.updatedAt
              }
            };
          }
        }
      }
    } catch {}
  }

  // 4. Backward-compatibility: Check for legacy URL token (&p=...)
  if (typeof window !== 'undefined' && window.location?.search) {
    try {
      const searchParams = new URLSearchParams(window.location.search);
      const token = searchParams.get('p') || searchParams.get('token');
      if (token) {
        const decoded = decodePublicProfileToken(token);
        if (decoded && decoded.config) {
          return {
            profile: {
              businessId: decoded.businessId,
              config: decoded.config,
              services: decoded.services || decoded.config.services || [],
              appointments: []
            }
          };
        }
      }
    } catch (err) {
      console.warn('Error reading URL token:', err);
    }
  }

  // 5. Distinguish Firestore quota, permission, or network failures from genuine not_found
  const lastReadErr = getLastFirestoreReadErrorKind();
  let failureReason: PublicLookupFailureReason = 'not_found';
  if (lastReadErr === 'quota-exceeded') {
    failureReason = 'quota_exceeded';
  } else if (lastReadErr === 'permission-denied') {
    failureReason = 'permission_denied';
  } else if (
    lastReadErr === 'offline' ||
    (typeof navigator !== 'undefined' && navigator.onLine === false) ||
    serverPayload.networkError
  ) {
    failureReason = 'network_error';
  }
  return {
    profile: null,
    reason: failureReason
  };
}

/**
 * Universal resolution of a business profile for public booking and reviews.
 * NEVER falls back to demo data or another business!
 */
export async function fetchBusinessProfile(
  idOrSlug: string,
  options?: { summaryOnly?: boolean; publicOnly?: boolean; forceFresh?: boolean }
): Promise<PublicBusinessResult | null> {
  const outcome = await fetchBusinessProfileWithStatus(idOrSlug, options);
  return outcome.profile;
}

export type { SaveSlugMode, SlugSyncStatus, SaveBusinessOptions, SlugOwnershipHints };

export interface SyncBusinessDetailedResult {
  ok: boolean;
  configSaved?: boolean;
  firestoreOk: boolean;
  serverOk: boolean;
  slugSyncStatus?: SlugSyncStatus;
  bookingSlugStatus?: SlugSyncStatus;
  reviewSlugStatus?: SlugSyncStatus;
  firestoreErrorCode?: FirestoreSaveResult['errorCode'];
  firestoreErrorMessage?: string;
  conflictBusinessName?: string;
  conflictSlugType?: 'booking' | 'review';
}

export type VerifiedLinkBadgeStatus = 'published' | 'pending_sync' | 'conflict' | 'quota_limited';

export interface VerifiedPublicLinkState {
  status: VerifiedLinkBadgeStatus;
  conflictBusinessName?: string;
  repaired?: boolean;
}

export function getPendingCloudSyncKey(businessId: string): string {
  return `agendacan_pending_cloud_sync_${businessId}`;
}

export function markPendingCloudSync(businessId: string, pending: boolean): void {
  if (typeof window === 'undefined' || !businessId) return;
  try {
    const key = getPendingCloudSyncKey(businessId);
    if (pending) {
      localStorage.setItem(key, new Date().toISOString());
    } else {
      localStorage.removeItem(key);
    }
  } catch {}
}

export function hasPendingCloudSync(businessId: string): boolean {
  if (typeof window === 'undefined' || !businessId) return false;
  try {
    return Boolean(localStorage.getItem(getPendingCloudSyncKey(businessId)));
  } catch {
    return false;
  }
}

/**
 * Checks slug availability across both Cloud Firestore and Express Server API.
 */
export async function checkSlugAvailabilityCombined(
  slug: string,
  currentBusinessId: string,
  hints?: SlugOwnershipHints
): Promise<{ available: boolean; conflictBusinessName?: string }> {
  const clean = extractSlugOnly(slug) || cleanSlugInput(slug);
  if (!clean) return { available: false };

  const fsTask = checkSlugAvailabilityInFirestore(clean, currentBusinessId, hints).catch(() => ({
    available: true
  }));

  const srvTask = (async (): Promise<{ available: boolean; conflictBusinessName?: string }> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    try {
      const qs = new URLSearchParams({ businessId: currentBusinessId });
      if (hints?.userId) qs.set('userId', hints.userId);
      if (hints?.email) qs.set('email', hints.email);
      if (hints?.businessName) qs.set('businessName', hints.businessName);
      if (hints?.checkType) qs.set('type', hints.checkType);
      const res = await fetch(
        getApiUrl(`/api/slugs/${encodeURIComponent(clean)}/check?${qs.toString()}`),
        { cache: 'no-store', signal: controller.signal }
      );
      clearTimeout(timer);
      const ct = res.headers.get('content-type') || '';
      if (res.ok && ct.includes('application/json')) {
        const data = await res.json();
        return {
          available: Boolean(data?.available),
          conflictBusinessName: data?.conflictBusinessName
        };
      }
    } catch {
      clearTimeout(timer);
    }
    return { available: true };
  })();

  const [fsRes, srvRes] = await Promise.all([fsTask, srvTask]);
  if (!fsRes.available) return fsRes;
  if (!srvRes.available) return srvRes;
  return { available: true };
}

/**
 * Verifies that a business's public link is published on Cloud Firestore (slugs + publicBusinesses),
 * attempting non-destructive self-repair when config is available and remote docs are missing.
 */
export async function verifyAndRepairPublicLink(
  businessId: string,
  slug: string,
  configToRepair?: SalonConfig,
  ownerHints?: { userId?: string; email?: string; businessName?: string }
): Promise<VerifiedPublicLinkState> {
  const cleanId = String(businessId || '').trim();
  const cleanSlug = extractSlugOnly(slug) || cleanSlugInput(slug) || String(slug || '').trim();
  if (!cleanId || !cleanSlug) {
    return { status: 'pending_sync' };
  }

  const resolvedHints = {
    userId: ownerHints?.userId || configToRepair?.userId,
    email: ownerHints?.email || configToRepair?.email,
    businessName: ownerHints?.businessName || configToRepair?.name
  };

  const check = await verifyPublicLinkInFirestore(cleanId, cleanSlug, resolvedHints);
  if (check.status === 'published') {
    markPendingCloudSync(cleanId, false);
    return { status: 'published' };
  }
  if (check.status === 'conflict') {
    return { status: 'conflict', conflictBusinessName: check.conflictBusinessName };
  }
  if (check.status === 'quota_exceeded' || isQuotaExhausted()) {
    return { status: 'quota_limited' };
  }

  // Attempt automatic repair when missing_slug or missing_business and local config is known
  if ((check.status === 'missing_slug' || check.status === 'missing_business') && configToRepair) {
    const repairRes = await repairPublicBusinessInFirestore(
      cleanId,
      {
        ...configToRepair,
        id: cleanId,
        bookingSlug: cleanSlug
      },
      {
        saveSlugMode: 'config',
        ownerUid: resolvedHints.userId,
        ownerEmail: resolvedHints.email
      }
    );
    if (repairRes.success && repairRes.bookingSlugStatus !== 'conflict') {
      markPendingCloudSync(cleanId, false);
      return { status: 'published', repaired: true };
    }
    if (repairRes.errorCode === 'slug-conflict' || repairRes.bookingSlugStatus === 'conflict') {
      return { status: 'conflict', conflictBusinessName: repairRes.conflictBusinessName };
    }
    if (repairRes.errorCode === 'resource-exhausted') {
      return { status: 'quota_limited' };
    }
  }

  return { status: 'pending_sync' };
}

const inFlightSyncs = new Map<string, Promise<SyncBusinessDetailedResult>>();

/**
 * Persists business configuration to Cloud Firestore (+ publicBusinesses + slugs) and Server API,
 * returning explicit status for each backend so the UI never displays false cloud confirmation.
 */
export async function syncBusinessWithStatus(
  businessId: string,
  config: SalonConfig,
  pets?: Pet[],
  appointments?: Appointment[],
  bookedRetentions?: string[],
  sales?: SaleRecord[],
  options?: SaveBusinessOptions
): Promise<SyncBusinessDetailedResult> {
  const targetId = businessId || config.id || 'biz_main';
  const saveSlugMode: SaveSlugMode = options?.saveSlugMode || 'config';
  const cleanSlug = extractSlugOnly(config.bookingSlug) || config.bookingSlug;
  const cleanReviewSlug = extractSlugOnly(config.reviewSlug) || config.reviewSlug || '';
  const syncTimestamp = config.updatedAt || new Date().toISOString();

  const configToSync: SalonConfig = {
    ...config,
    id: targetId,
    updatedAt: syncTimestamp,
    reviews: normalizeAndMergeReviews(targetId, config.reviews)
  };

  const dedupKey = [
    saveSlugMode,
    targetId,
    syncTimestamp,
    configToSync.country || '',
    configToSync.city || '',
    configToSync.address || '',
    cleanSlug,
    cleanReviewSlug,
    configToSync.language || '',
    String(configToSync.useSpecificTimeBooking !== false),
    String(configToSync.allowMultipleBookingsPerSlot === true),
    String(configToSync.maxBookingsPerSlot ?? configToSync.simultaneousCapacity ?? ''),
    JSON.stringify(configToSync.staffMembers || []),
    String(configToSync.dailyMaxAppointments ?? ''),
    JSON.stringify(configToSync.dailyQuotaByDay || {}),
    String(Boolean(configToSync.showGeneralHoursInDailyMode)),
    configToSync.generalOpenTime || '',
    configToSync.generalCloseTime || '',
    configToSync.openTime || '',
    configToSync.closeTime || '',
    String(configToSync.hasDoubleShift !== false),
    configToSync.morningOpen || '',
    configToSync.morningClose || '',
    configToSync.lunchStart || '',
    configToSync.lunchEnd || '',
    configToSync.afternoonOpen || '',
    configToSync.afternoonClose || '',
    String(configToSync.appointmentIntervalMinutes ?? ''),
    String(Boolean(configToSync.customizeHoursByDay)),
    JSON.stringify(configToSync.customHoursByDay || {}),
    (configToSync.activeDays || []).join(','),
    String((configToSync.services || []).length)
  ].join('|');

  const existingFlight = inFlightSyncs.get(dedupKey);
  if (existingFlight) {
    return existingFlight;
  }

  const runSync = async (): Promise<SyncBusinessDetailedResult> => {
    const isExplicitSlugClaim = saveSlugMode === 'booking_slug' || saveSlugMode === 'review_slug';

    // Update local public mirror eagerly for config saves (for explicit slug claims, caller updates local mirror once verified!)
    if (typeof window !== 'undefined' && !isExplicitSlugClaim) {
      try {
        let existingCached: Partial<PublicBusinessResult> | null = null;
        try {
          const prevRaw =
            localStorage.getItem(`agendacan_public_biz_${targetId}`) ||
            (cleanSlug ? localStorage.getItem(`agendacan_public_biz_${cleanSlug}`) : null) ||
            (cleanReviewSlug ? localStorage.getItem(`agendacan_public_biz_${cleanReviewSlug}`) : null);
          if (prevRaw) {
            const parsedPrev = JSON.parse(prevRaw);
            if (parsedPrev && parsedPrev.businessId === targetId) {
              existingCached = parsedPrev;
            }
          }
        } catch {}

        const publicData: PublicBusinessResult = {
          businessId: targetId,
          config: configToSync,
          services: configToSync.services || [],
          appointments:
            appointments && appointments.length > 0
              ? appointments
              : existingCached?.appointments || appointments || [],
          pets:
            pets && pets.length > 0
              ? pets
              : existingCached?.pets || pets || [],
          sales:
            sales && sales.length > 0
              ? sales
              : existingCached?.sales || sales || [],
          updatedAt: syncTimestamp
        };
        const serialized = JSON.stringify(publicData);
        localStorage.setItem(`agendacan_public_biz_${targetId}`, serialized);
        if (cleanSlug) {
          localStorage.setItem(`agendacan_public_biz_${cleanSlug}`, serialized);
        }
        if (cleanReviewSlug) {
          localStorage.setItem(`agendacan_public_biz_${cleanReviewSlug}`, serialized);
        }
      } catch (e) {
        console.warn('Error updating local public cache in syncBusinessWithStatus:', e);
      }
    }

    const firestorePromise: Promise<FirestoreSaveResult> = saveBusinessToFirestoreWithResult(
      targetId,
      configToSync,
      appointments,
      pets,
      options
    ).catch((err: any) => ({
      success: false,
      configSaved: false,
      errorCode: 'unknown' as const,
      errorMessage: err?.message || 'Firestore sync error'
    }));

    const postToExpress = async (): Promise<boolean> => {
      try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 4000);
        const res = await fetch(getApiUrl('/api/businesses'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({
            businessId: targetId,
            config: configToSync,
            pets,
            appointments,
            bookedRetentions,
            sales
          })
        });
        clearTimeout(timeoutId);
        const contentType = res.headers.get('content-type') || '';
        if (res.ok && contentType.includes('application/json')) {
          const data = await res.json().catch(() => null);
          return Boolean(data && data.success !== false);
        }
      } catch (err) {
        console.warn('Server API sync not reachable:', err);
      }
      return false;
    };

    let firestoreRes: FirestoreSaveResult;
    let serverSuccess = false;

    if (isExplicitSlugClaim) {
      // Wait for Firestore ownership verification before writing Express / local mirror so rejected slug never leaks
      firestoreRes = await firestorePromise;
      if (firestoreRes.errorCode !== 'slug-conflict') {
        serverSuccess = await postToExpress();
      }
    } else {
      const [fsResult, srvResult] = await Promise.all([firestorePromise, postToExpress()]);
      firestoreRes = fsResult;
      serverSuccess = srvResult;
    }

    const shouldMarkPending = !firestoreRes.success && firestoreRes.errorCode !== 'slug-conflict';
    markPendingCloudSync(targetId, shouldMarkPending);

    console.log(
      `[SYNC REPORT] Business ${targetId} (${saveSlugMode}): Server=${serverSuccess}, Firestore=${firestoreRes.success}, SlugStatus=${firestoreRes.slugSyncStatus || 'unknown'}`
    );

    return {
      ok: firestoreRes.success || serverSuccess,
      configSaved: firestoreRes.configSaved ?? firestoreRes.success,
      firestoreOk: firestoreRes.success,
      serverOk: serverSuccess,
      slugSyncStatus: firestoreRes.slugSyncStatus,
      bookingSlugStatus: firestoreRes.bookingSlugStatus,
      reviewSlugStatus: firestoreRes.reviewSlugStatus,
      firestoreErrorCode: firestoreRes.errorCode,
      firestoreErrorMessage: firestoreRes.errorMessage,
      conflictBusinessName: firestoreRes.conflictBusinessName,
      conflictSlugType: firestoreRes.conflictSlugType
    };
  };

  const promise = runSync().finally(() => {
    setTimeout(() => {
      inFlightSyncs.delete(dedupKey);
    }, 1500);
  });
  inFlightSyncs.set(dedupKey, promise);
  return promise;
}

/**
 * Persists the business configuration to Cloud Firestore and Server API in parallel.
 */
export async function syncBusinessToServer(
  businessId: string,
  config: SalonConfig,
  pets?: Pet[],
  appointments?: Appointment[],
  bookedRetentions?: string[],
  sales?: SaleRecord[],
  options?: SaveBusinessOptions
): Promise<boolean> {
  const res = await syncBusinessWithStatus(
    businessId,
    config,
    pets,
    appointments,
    bookedRetentions,
    sales,
    options
  );
  return res.ok;
}

export interface AppointmentSaveResult {
  success: boolean;
  code?: 'DAILY_QUOTA_FULL' | 'SLOT_FULL' | 'CLOSED_DAY' | 'OUTSIDE_HOURS' | 'ERROR';
  error?: string;
  limit?: number;
  occupied?: number;
  remaining?: number;
}

function rollbackLocalPublicAptCache(keys: string[], appointmentId: string) {
  if (typeof window === 'undefined') return;
  for (const key of keys) {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) continue;
      const existing: Appointment[] = JSON.parse(raw);
      localStorage.setItem(key, JSON.stringify(existing.filter((a) => a.id !== appointmentId)));
    } catch {}
  }
}

/**
 * Submits a new public appointment with sequential daily-quota enforcement across Server API and Cloud Firestore.
 */
export async function createPublicAppointmentWithResult(
  businessIdOrSlug: string,
  appointment: Appointment,
  petData?: Partial<Pet>
): Promise<AppointmentSaveResult> {
  const canonicalBizId = await resolveCanonicalBusinessId(businessIdOrSlug);
  const now = new Date().toISOString();

  const appointmentToSave: Appointment = {
    ...appointment,
    businessId: canonicalBizId,
    status: 'pendiente',
    statusLabel: 'POR CONFIRMAR',
    createdFromPublic: true,
    petSnapshot: petData || appointment.petSnapshot,
    createdAt: appointment.createdAt || now,
    updatedAt: now
  };

  const cacheKeys = Array.from(
    new Set([`agendacan_public_apts_${canonicalBizId}`, `agendacan_public_apts_${businessIdOrSlug}`])
  );

  // 1. Check/Save on Server API first so server-side synchronous lock catches concurrency immediately
  let serverOk = false;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 3500);
  try {
    const res = await fetch(getApiUrl(`/api/businesses/${encodeURIComponent(canonicalBizId)}/appointments`), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        appointment: appointmentToSave,
        petData
      })
    });
    clearTimeout(timeoutId);
    const contentType = res.headers.get('content-type') || '';
    if (res.status === 409 && contentType.includes('application/json')) {
      const conflictData = await res.json().catch(() => null);
      return {
        success: false,
        code: (conflictData?.code as any) || 'DAILY_QUOTA_FULL',
        error: conflictData?.error,
        limit: conflictData?.limit,
        occupied: conflictData?.occupied,
        remaining: 0
      };
    }
    serverOk = res.ok && contentType.includes('application/json');
  } catch (err) {
    clearTimeout(timeoutId);
    console.warn('Could not post public appointment to server API:', err);
  }

  // 2. Run Firestore transactional write
  const fsResult = await addAppointmentToFirestoreResultWithTimeout(canonicalBizId, appointmentToSave, petData, 4500)
    .catch(() => ({ success: false, code: 'ERROR' as const }));

  if (
    !fsResult.success &&
    (fsResult.code === 'DAILY_QUOTA_FULL' ||
      fsResult.code === 'SLOT_FULL' ||
      fsResult.code === 'CLOSED_DAY' ||
      fsResult.code === 'OUTSIDE_HOURS')
  ) {
    if (serverOk) {
      fetch(getApiUrl(`/api/businesses/${encodeURIComponent(canonicalBizId)}/appointments/${encodeURIComponent(appointmentToSave.id)}`), {
        method: 'DELETE'
      }).catch(() => {});
    }
    rollbackLocalPublicAptCache(cacheKeys, appointmentToSave.id);
    return {
      success: false,
      code: fsResult.code,
      limit: fsResult.limit,
      occupied: fsResult.occupied,
      remaining: 0
    };
  }

  const ok = serverOk || fsResult.success;
  if (ok && typeof window !== 'undefined') {
    for (const key of cacheKeys) {
      try {
        const existingRaw = localStorage.getItem(key);
        const existing: Appointment[] = existingRaw ? JSON.parse(existingRaw) : [];
        const deduped = [appointmentToSave, ...existing.filter((a) => a.id !== appointmentToSave.id)];
        localStorage.setItem(key, JSON.stringify(deduped.slice(0, 50)));
      } catch {}
    }
  }

  return ok ? { success: true } : { success: false, code: 'ERROR' };
}

/**
 * Backwards-compatible boolean wrapper for createPublicAppointment.
 */
export async function createPublicAppointment(
  businessIdOrSlug: string,
  appointment: Appointment,
  petData?: Partial<Pet>
): Promise<boolean> {
  const res = await createPublicAppointmentWithResult(businessIdOrSlug, appointment, petData);
  return res.success;
}

/**
 * Submits an internal appointment created from Agenda with quota enforcement across Server & Firestore.
 */
export async function createInternalAppointmentWithResult(
  businessIdOrSlug: string,
  appointment: Appointment,
  petData?: Partial<Pet>
): Promise<AppointmentSaveResult> {
  const canonicalBizId = await resolveCanonicalBusinessId(businessIdOrSlug);
  const now = new Date().toISOString();
  const appointmentToSave: Appointment = {
    ...appointment,
    businessId: canonicalBizId,
    petSnapshot: petData || appointment.petSnapshot,
    createdAt: appointment.createdAt || now,
    updatedAt: now
  };
  const cacheKeys = [`agendacan_public_apts_${canonicalBizId}`];

  let serverOk = false;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 4500);
  try {
    const res = await fetch(getApiUrl(`/api/businesses/${encodeURIComponent(canonicalBizId)}/appointments`), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        appointment: appointmentToSave,
        petData
      }),
      signal: controller.signal
    });
    clearTimeout(timeoutId);
    const contentType = res.headers.get('content-type') || '';
    if (res.status === 409 && contentType.includes('application/json')) {
      const conflictData = await res.json().catch(() => null);
      return {
        success: false,
        code: (conflictData?.code as any) || 'DAILY_QUOTA_FULL',
        error: conflictData?.error,
        limit: conflictData?.limit,
        occupied: conflictData?.occupied,
        remaining: 0
      };
    }
    serverOk = res.ok && contentType.includes('application/json');
  } catch (err) {
    clearTimeout(timeoutId);
    console.warn('[SERVER APPOINTMENT POST ERROR/TIMEOUT]', err);
  }

  const fsResult = await addAppointmentToFirestoreResultWithTimeout(canonicalBizId, appointmentToSave, petData, 4500)
    .catch(() => ({ success: false, code: 'ERROR' as const }));

  if (
    !fsResult.success &&
    (fsResult.code === 'DAILY_QUOTA_FULL' ||
      fsResult.code === 'SLOT_FULL' ||
      fsResult.code === 'CLOSED_DAY' ||
      fsResult.code === 'OUTSIDE_HOURS')
  ) {
    if (serverOk) {
      fetch(getApiUrl(`/api/businesses/${encodeURIComponent(canonicalBizId)}/appointments/${encodeURIComponent(appointmentToSave.id)}`), {
        method: 'DELETE'
      }).catch(() => {});
    }
    rollbackLocalPublicAptCache(cacheKeys, appointmentToSave.id);
    return {
      success: false,
      code: fsResult.code,
      limit: fsResult.limit,
      occupied: fsResult.occupied,
      remaining: 0
    };
  }

  const ok = serverOk || fsResult.success;
  if (ok && typeof window !== 'undefined') {
    try {
      const key = cacheKeys[0];
      const existingRaw = localStorage.getItem(key);
      const existing: Appointment[] = existingRaw ? JSON.parse(existingRaw) : [];
      const updated = [appointmentToSave, ...existing.filter((a) => a.id !== appointmentToSave.id)];
      localStorage.setItem(key, JSON.stringify(updated.slice(0, 50)));
    } catch {}
  }

  return ok ? { success: true } : { success: false, code: 'ERROR' };
}

export async function createInternalAppointment(
  businessIdOrSlug: string,
  appointment: Appointment,
  petData?: Partial<Pet>
): Promise<boolean> {
  const res = await createInternalAppointmentWithResult(businessIdOrSlug, appointment, petData);
  return res.success;
}

/**
 * Updates an appointment's status on the backend server and Firestore,
 * ensuring synchronization across devices, reloads, and offline recovery.
 */
export async function updateAppointmentStatusOnServer(
  businessIdOrSlug: string,
  appointmentId: string,
  status: string,
  statusLabel: string,
  extraPatch?: Partial<Appointment>
): Promise<boolean> {
  const canonicalBizId = await resolveCanonicalBusinessId(businessIdOrSlug);
  const now = new Date().toISOString();
  const patch: Partial<Appointment> = {
    status: status as any,
    statusLabel,
    updatedAt: now,
    ...(extraPatch || {})
  };

  // Run Server API and Cloud Firestore concurrently for speed and cross-device consistency
  const serverTask = fetch(
    getApiUrl(`/api/businesses/${encodeURIComponent(canonicalBizId)}/appointments/${encodeURIComponent(appointmentId)}`),
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch)
    }
  )
    .then((res) => res.ok)
    .catch((err) => {
      console.warn('[SERVER APPOINTMENT STATUS UPDATE ERROR]', err);
      return false;
    });

  const firestoreTask = updateAppointmentInFirestore(canonicalBizId, appointmentId, patch)
    .catch((err) => {
      console.warn('[FIRESTORE APPOINTMENT STATUS UPDATE ERROR]', err);
      return false;
    });

  // Local storage mirror update
  if (typeof window !== 'undefined') {
    try {
      const key = `agendacan_public_apts_${canonicalBizId}`;
      const raw = localStorage.getItem(key);
      if (raw) {
        const list: Appointment[] = JSON.parse(raw);
        const updated = list.map((a) => (a.id === appointmentId ? { ...a, ...patch } : a));
        localStorage.setItem(key, JSON.stringify(updated));
      }
    } catch {}
  }

  const [serverOk, firestoreOk] = await Promise.all([serverTask, firestoreTask]);
  return serverOk || firestoreOk;
}

/**
 * Persists a materialized or manually edited Pet ficha to both Cloud Firestore and Server API.
 */
export async function syncPetToBackend(businessIdOrSlug: string, pet: Pet): Promise<boolean> {
  if (!businessIdOrSlug || !pet || !pet.id) return false;
  const canonicalBizId = await resolveCanonicalBusinessId(businessIdOrSlug);

  const firestoreTask = upsertPetInFirestore(canonicalBizId, pet).catch(() => false);
  const serverTask = (async () => {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 3500);
    try {
      const res = await fetch(getApiUrl(`/api/businesses/${encodeURIComponent(canonicalBizId)}/pets`), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({ pet })
      });
      clearTimeout(timeoutId);
      return res.ok;
    } catch {
      clearTimeout(timeoutId);
      return false;
    }
  })();

  const [fsOk, srvOk] = await Promise.all([firestoreTask, serverTask]);
  return fsOk || srvOk;
}

/**
 * Fetches and reconciles the latest appointments, pets, and sales from BOTH
 * Server API and Cloud Firestore for background/focus synchronization across devices.
 */
export async function fetchLatestAppointmentsAndPets(
  businessIdOrSlug: string,
  options?: { includeFirestore?: boolean }
): Promise<{ appointments: Appointment[]; pets: Pet[]; sales?: SaleRecord[] } | null> {
  if (!businessIdOrSlug) return null;
  const canonicalBizId = await resolveCanonicalBusinessId(businessIdOrSlug);
  const includeFirestore = options?.includeFirestore !== false;

  const serverFetch = (async () => {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 3000);
    try {
      const res = await fetch(
        getApiUrl(`/api/businesses/${encodeURIComponent(canonicalBizId)}/appointments`),
        {
          cache: 'no-store',
          headers: { 'Cache-Control': 'no-cache, no-store' },
          signal: controller.signal
        }
      );
      clearTimeout(timeoutId);
      const contentType = res.headers.get('content-type') || '';
      if (res.ok && contentType.includes('application/json')) {
        const data = await res.json();
        if (data && Array.isArray(data.appointments)) {
          return {
            appointments: data.appointments as Appointment[],
            pets: Array.isArray(data.pets) ? (data.pets as Pet[]) : [],
            sales: Array.isArray(data.sales) ? (data.sales as SaleRecord[]) : []
          };
        }
      }
    } catch {
      clearTimeout(timeoutId);
    }
    return null;
  })();

  const firestoreFetch = includeFirestore
    ? fetchAppointmentsAndPetsFromFirestore(canonicalBizId).catch(() => null)
    : Promise.resolve(null);

  const [serverSettled, firestoreSettled] = await Promise.allSettled([serverFetch, firestoreFetch]);
  const serverData = serverSettled.status === 'fulfilled' ? serverSettled.value : null;
  const firestoreData = firestoreSettled.status === 'fulfilled' ? firestoreSettled.value : null;

  if (!serverData && !firestoreData) {
    return null;
  }

  const mergedAppointments = mergeAppointments(
    serverData?.appointments || [],
    firestoreData?.appointments || []
  );

  const petsMap = new Map<string, Pet>();
  for (const p of serverData?.pets || []) if (p?.id) petsMap.set(p.id, p);
  for (const p of firestoreData?.pets || []) {
    if (!p?.id) continue;
    const prev = petsMap.get(p.id);
    petsMap.set(p.id, prev ? { ...prev, ...p } : p);
  }

  const salesMap = new Map<string, SaleRecord>();
  for (const s of serverData?.sales || []) if (s?.id) salesMap.set(s.id, s);
  for (const s of firestoreData?.sales || []) if (s?.id) salesMap.set(s.id, s);

  return {
    appointments: mergedAppointments,
    pets: Array.from(petsMap.values()),
    sales: Array.from(salesMap.values()).sort((a, b) =>
      (b.createdAt || '').localeCompare(a.createdAt || '')
    )
  };
}

/**
 * Fetches dedicated sales records directly from the server API.
 */
export async function fetchBusinessSales(businessIdOrSlug: string): Promise<SaleRecord[]> {
  if (!businessIdOrSlug) return [];
  try {
    const res = await fetch(`/api/businesses/${encodeURIComponent(businessIdOrSlug)}/sales`);
    if (res.ok) {
      const data = await res.json();
      if (data && Array.isArray(data.sales)) {
        return data.sales;
      }
    }
  } catch (err) {
    console.warn('Could not fetch sales from server API:', err);
  }
  return [];
}

export interface ReviewBusinessSummary {
  businessId: string;
  name?: string;
  bookingSlug?: string;
  reviewSlug?: string;
  language?: string;
  country?: string;
  city?: string;
  address?: string;
  currency?: string;
  logoUrl?: string;
}

export interface SubmitReviewResult {
  success: boolean;
  review?: ClientReview;
  error?: string;
  errorCode?: string;
  persistedTo?: ('firestore' | 'server')[];
}

/**
 * Submits a public client rating and review for a business.
 * Persists to both Cloud Firestore and Server API without redundant reads or unsafe fallbacks.
 */
export async function submitPublicReview(
  businessIdOrSlug: string,
  review: ClientReview,
  options?: {
    firestoreDocId?: string;
    businessSummary?: ReviewBusinessSummary;
    language?: AppLanguage;
  }
): Promise<SubmitReviewResult> {
  const effectiveLang = resolveAppLanguage(options?.language || options?.businessSummary?.language);
  const tReview = getTranslations(effectiveLang).publicReview;
  const trimmedTarget = (businessIdOrSlug || '').trim();
  const trimmedName = String(review?.clientName || '').trim().slice(0, 120);
  const parsedStars = Number(review?.stars);

  if (!trimmedTarget || !review || !trimmedName || !Number.isFinite(parsedStars) || parsedStars < 1 || parsedStars > 5) {
    return {
      success: false,
      errorCode: 'invalid-argument',
      error: !trimmedName ? tReview.errMissingName : tReview.errMissingStars
    };
  }

  // 1. Resolve canonical businessId and Firestore docId (reuse pre-resolved profile if provided)
  let targetBizId = options?.businessSummary?.businessId?.trim() || trimmedTarget;
  let targetDocId = options?.firestoreDocId?.trim() || '';
  let resolvedSlug = options?.businessSummary?.bookingSlug
    ? extractSlugOnly(options.businessSummary.bookingSlug)
    : '';
  let resolvedReviewSlug = options?.businessSummary?.reviewSlug
    ? extractSlugOnly(options.businessSummary.reviewSlug)
    : '';
  let businessSummary: ReviewBusinessSummary | undefined = options?.businessSummary
    ? {
        ...options.businessSummary,
        businessId: targetBizId
      }
    : undefined;

  if (!businessSummary || !targetDocId) {
    try {
      const resolvedProfile = await fetchBusinessProfile(trimmedTarget);
      if (resolvedProfile && resolvedProfile.businessId) {
        targetBizId = resolvedProfile.businessId;
        targetDocId = resolvedProfile.firestoreDocId || resolvedProfile.businessId;
        resolvedSlug = resolvedProfile.config?.bookingSlug
          ? extractSlugOnly(resolvedProfile.config.bookingSlug)
          : resolvedSlug;
        resolvedReviewSlug = resolvedProfile.config?.reviewSlug
          ? extractSlugOnly(resolvedProfile.config.reviewSlug)
          : resolvedReviewSlug;
        if (!businessSummary) {
          businessSummary = {
            businessId: resolvedProfile.businessId,
            name: resolvedProfile.config?.name,
            bookingSlug: resolvedProfile.config?.bookingSlug,
            reviewSlug: resolvedProfile.config?.reviewSlug,
            language: resolvedProfile.config?.language,
            country: resolvedProfile.config?.country,
            city: resolvedProfile.config?.city,
            address: resolvedProfile.config?.address,
            currency: resolvedProfile.config?.currency,
            logoUrl: resolvedProfile.config?.logoUrl
          };
        }
      }
    } catch {}
  }

  if (!targetDocId) {
    targetDocId = targetBizId;
  }

  const now = new Date().toISOString();
  const safeStars = Math.round(Math.min(5, Math.max(1, parsedStars)) * 10) / 10;
  const finalLang = resolveAppLanguage(options?.language || businessSummary?.language || effectiveLang);

  const cleanReview: ClientReview = {
    ...review,
    id: review.id || `rev_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
    businessId: targetBizId,
    stars: safeStars,
    clientName: trimmedName,
    comment: review.comment ? String(review.comment).trim().slice(0, 2000) : '',
    date: review.date || new Date().toLocaleDateString(getLocaleForLanguage(finalLang), { day: 'numeric', month: 'long', year: 'numeric' }),
    createdAt: review.createdAt || now,
    verified: true
  };

  // 2. Run Cloud Firestore and Server API saves in parallel
  const firestoreTask = addReviewToFirestore(targetBizId, cleanReview, targetDocId, finalLang).catch((err) => {
    console.warn('[FIRESTORE SUBMIT REVIEW WARN]', err);
    return {
      success: false,
      errorCode: err?.code || 'unknown',
      errorMessage: getTranslations(finalLang).publicReview.errSaveFailed
    };
  });

  const serverTask = (async (): Promise<boolean> => {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 4500);
    try {
      const res = await fetch(getApiUrl(`/api/businesses/${encodeURIComponent(targetBizId)}/reviews`), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          review: cleanReview,
          businessSummary
        })
      });
      clearTimeout(timeoutId);
      const contentType = res.headers.get('content-type') || '';
      if (res.ok && contentType.includes('application/json')) {
        const data = await res.json().catch(() => null);
        return Boolean(data && data.success !== false);
      }
      return false;
    } catch (err) {
      clearTimeout(timeoutId);
      console.warn('Server API review post warn:', err);
      return false;
    }
  })();

  const [firestoreOutcome, serverSuccess] = await Promise.all([firestoreTask, serverTask]);
  const firestoreSuccess = Boolean(firestoreOutcome?.success);
  const overallSuccess = firestoreSuccess || serverSuccess;

  const persistedTo: ('firestore' | 'server')[] = [];
  if (firestoreSuccess) persistedTo.push('firestore');
  if (serverSuccess) persistedTo.push('server');

  // 3. ONLY update local caches if real persistent storage confirmed saving the review
  if (overallSuccess && typeof window !== 'undefined') {
    try {
      const cacheKey = `agendacan_reviews_${targetBizId}`;
      const raw = localStorage.getItem(cacheKey);
      const existing: ClientReview[] = raw ? JSON.parse(raw) : [];
      const updated = normalizeAndMergeReviews(targetBizId, existing, [cleanReview]);
      localStorage.setItem(cacheKey, JSON.stringify(updated));

      const keysToPatch = [`agendacan_public_biz_${targetBizId}`];
      if (resolvedSlug) keysToPatch.push(`agendacan_public_biz_${resolvedSlug}`);
      if (resolvedReviewSlug) keysToPatch.push(`agendacan_public_biz_${resolvedReviewSlug}`);
      if (trimmedTarget !== targetBizId && trimmedTarget !== resolvedSlug && trimmedTarget !== resolvedReviewSlug) {
        keysToPatch.push(`agendacan_public_biz_${trimmedTarget}`);
      }
      for (const pubKey of keysToPatch) {
        const pubRaw = localStorage.getItem(pubKey);
        if (pubRaw) {
          const parsed = JSON.parse(pubRaw);
          if (parsed && parsed.config) {
            parsed.config.reviews = normalizeAndMergeReviews(
              targetBizId,
              parsed.config.reviews,
              [cleanReview]
            );
            localStorage.setItem(pubKey, JSON.stringify(parsed));
          }
        }
      }
    } catch {}
  }

  if (!overallSuccess) {
    return {
      success: false,
      errorCode: firestoreOutcome?.errorCode || 'save-failed',
      error:
        firestoreOutcome?.errorMessage ||
        getTranslations(finalLang).publicReview.errSaveFailed,
      persistedTo
    };
  }

  return {
    success: true,
    review: cleanReview,
    persistedTo
  };
}

/**
 * Fetches all valid reviews for a business by merging Server API and Cloud Firestore.
 */
export async function fetchBusinessReviews(businessIdOrSlug: string): Promise<ClientReview[]> {
  if (!businessIdOrSlug) return [];

  const [serverRes, firestoreRes] = await Promise.allSettled([
    (async () => {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 3500);
      try {
        const res = await fetch(getApiUrl(`/api/businesses/${encodeURIComponent(businessIdOrSlug)}/reviews`), {
          cache: 'no-store',
          headers: { 'Cache-Control': 'no-cache, no-store' },
          signal: controller.signal
        });
        clearTimeout(timeoutId);
        const contentType = res.headers.get('content-type') || '';
        if (res.ok && contentType.includes('application/json')) {
          const data = await res.json();
          return Array.isArray(data?.reviews) ? (data.reviews as ClientReview[]) : [];
        }
      } catch {
        clearTimeout(timeoutId);
      }
      return [] as ClientReview[];
    })(),
    (async () => {
      try {
        const biz = await getBusinessFromFirestore(businessIdOrSlug);
        return {
          businessId: biz?.businessId || '',
          reviews: biz?.config?.reviews || []
        };
      } catch {}
      return { businessId: '', reviews: [] as ClientReview[] };
    })()
  ]);

  const serverReviews = serverRes.status === 'fulfilled' ? serverRes.value : [];
  const fbBizId = firestoreRes.status === 'fulfilled' ? firestoreRes.value.businessId : '';
  const fbReviews = firestoreRes.status === 'fulfilled' ? firestoreRes.value.reviews : [];

  const targetBizId = fbBizId || (businessIdOrSlug.startsWith('biz_') ? businessIdOrSlug : undefined);
  return normalizeAndMergeReviews(targetBizId, fbReviews, serverReviews);
}
