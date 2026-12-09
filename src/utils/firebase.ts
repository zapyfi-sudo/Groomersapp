import { initializeApp, getApps, getApp, FirebaseApp } from 'firebase/app';
import {
  getAuth,
  Auth,
  GoogleAuthProvider,
  signInWithPopup,
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  signOut,
  updateProfile,
  User as FirebaseUser,
  onAuthStateChanged
} from 'firebase/auth';
import {
  getFirestore,
  Firestore,
  doc,
  getDoc,
  setDoc,
  updateDoc,
  deleteDoc,
  collection,
  query,
  where,
  limit,
  getDocs,
  getDocFromServer,
  getDocsFromServer,
  getDocFromCache,
  getDocsFromCache,
  onSnapshot,
  writeBatch,
  runTransaction,
  DocumentReference,
  DocumentSnapshot,
  Query,
  QuerySnapshot,
  DocumentData
} from 'firebase/firestore';
import {
  getStorage,
  FirebaseStorage,
  ref as storageRef,
  uploadString,
  getDownloadURL
} from 'firebase/storage';
import firebaseConfigRaw from '../../firebase-applet-config.json';
import { SalonConfig, Appointment, Pet, SalonService, MedicationProduct, ClientReview, ReviewRequestState, SaleRecord } from '../types';
import { slugify, cleanSlugInput, extractSlugOnly } from './slugUtils';
import { AppLanguage, getAuthErrorMessage, getTranslations, resolveAppLanguage } from './translations';
import {
  normalizeAndMergeReviews,
  mergeAppointments,
  isAppointmentActiveServiceOrCompleted,
  materializePetFromAppointment
} from './syncHelpers';
import {
  toCalendarDateKey,
  getDailyQuotaLimitForDate,
  isSpecificTimeBookingEnabled,
  isAppointmentConsumingQuota,
  isDateMatching,
  getSlotBookingCapacity,
  getAppointmentDurationMinutes,
  countOverlappingAppointmentsForSlot,
  parseTimeToMinutes,
  validateCustomAppointmentTime
} from './scheduleUtils';

const firebaseConfig = {
  projectId: (typeof import.meta !== 'undefined' && import.meta.env?.VITE_FIREBASE_PROJECT_ID) || firebaseConfigRaw.projectId,
  appId: (typeof import.meta !== 'undefined' && import.meta.env?.VITE_FIREBASE_APP_ID) || firebaseConfigRaw.appId,
  apiKey: (typeof import.meta !== 'undefined' && import.meta.env?.VITE_FIREBASE_API_KEY) || firebaseConfigRaw.apiKey,
  authDomain: (typeof import.meta !== 'undefined' && import.meta.env?.VITE_FIREBASE_AUTH_DOMAIN) || firebaseConfigRaw.authDomain,
  firestoreDatabaseId: (typeof import.meta !== 'undefined' && import.meta.env?.VITE_FIREBASE_DATABASE_ID) || firebaseConfigRaw.firestoreDatabaseId,
  storageBucket: (typeof import.meta !== 'undefined' && import.meta.env?.VITE_FIREBASE_STORAGE_BUCKET) || firebaseConfigRaw.storageBucket,
  messagingSenderId: (typeof import.meta !== 'undefined' && import.meta.env?.VITE_FIREBASE_MESSAGING_SENDER_ID) || firebaseConfigRaw.messagingSenderId,
  measurementId: (typeof import.meta !== 'undefined' && import.meta.env?.VITE_FIREBASE_MEASUREMENT_ID) || firebaseConfigRaw.measurementId
};

// Initialize Firebase App
export const app: FirebaseApp =
  getApps().length > 0 ? getApp() : initializeApp(firebaseConfig);

// Initialize Firebase Authentication
export const auth: Auth = getAuth(app);

// Initialize Firestore with specific database ID if configured
export const db: Firestore = firebaseConfig.firestoreDatabaseId
  ? getFirestore(app, firebaseConfig.firestoreDatabaseId)
  : getFirestore(app);

// Initialize Firebase Cloud Storage
export const storage: FirebaseStorage = firebaseConfig.storageBucket
  ? getStorage(app, `gs://${firebaseConfig.storageBucket}`)
  : getStorage(app);

/**
 * Uploads a base64 DataURL or binary image to Firebase Cloud Storage
 * and returns the permanent public download URL.
 * Falls back safely to the compressed dataUrl if offline or storage warning.
 */
export async function uploadImageToStorage(
  storagePath: string,
  dataUrlOrBase64: string
): Promise<string> {
  if (!dataUrlOrBase64) return '';
  // If it's already a remote URL (http/https), return it directly
  if (dataUrlOrBase64.startsWith('http://') || dataUrlOrBase64.startsWith('https://')) {
    return dataUrlOrBase64;
  }
  // Must be a base64 DataURL
  if (!dataUrlOrBase64.startsWith('data:')) {
    return dataUrlOrBase64;
  }

  try {
    const fileRef = storageRef(storage, storagePath);
    await uploadString(fileRef, dataUrlOrBase64, 'data_url');
    const downloadUrl = await getDownloadURL(fileRef);
    console.log(`[STORAGE UPLOAD SUCCESS] Saved ${storagePath} -> ${downloadUrl.substring(0, 60)}...`);
    return downloadUrl;
  } catch (err) {
    console.warn(`[STORAGE UPLOAD WARN] Failed to upload ${storagePath} to Firebase Storage, keeping local compressed version:`, err);
    return dataUrlOrBase64;
  }
}

/**
 * Real Google Authentication using Firebase Auth signInWithPopup
 */
export async function authWithGoogle(): Promise<{
  uid: string;
  email: string;
  displayName: string;
  photoURL?: string;
}> {
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: 'select_account' });
  const result = await signInWithPopup(auth, provider);
  const user = result.user;
  return {
    uid: user.uid,
    email: user.email || '',
    displayName: user.displayName || '',
    photoURL: user.photoURL || undefined
  };
}

/**
 * Real Email & Password Registration using Firebase Auth createUserWithEmailAndPassword
 */
export async function registerWithEmailPassword(
  email: string,
  password: string,
  displayName?: string
): Promise<{
  uid: string;
  email: string;
  displayName: string;
}> {
  const cleanEmail = email.trim().toLowerCase();
  const cred = await createUserWithEmailAndPassword(auth, cleanEmail, password);
  if (displayName && cred.user) {
    try {
      await updateProfile(cred.user, { displayName: displayName.trim() });
    } catch (e) {
      console.warn('Could not update profile displayName:', e);
    }
  }
  return {
    uid: cred.user.uid,
    email: cred.user.email || cleanEmail,
    displayName: displayName?.trim() || cred.user.displayName || ''
  };
}

/**
 * Real Email & Password Login using Firebase Auth
 */
export async function loginWithEmailPassword(
  email: string,
  password: string
): Promise<FirebaseUser> {
  const cleanEmail = email.trim().toLowerCase();
  const cred = await signInWithEmailAndPassword(auth, cleanEmail, password);
  return cred.user;
}

/**
 * Sign out from Firebase Auth
 */
export async function logoutFirebaseAuth(): Promise<void> {
  try {
    await signOut(auth);
  } catch (err) {
    console.warn('Error signing out from Firebase Auth:', err);
  }
}

/**
 * Translates Firebase Auth error codes into helpful Spanish user messages with exact console actions
 */
export function translateFirebaseAuthError(err: any, lang: AppLanguage = 'es-LA'): string {
  const code = err?.code || '';
  const currentHost = typeof window !== 'undefined' ? window.location.hostname : 'domain';
  const projectId = firebaseConfig.projectId || 'third-strength-vh7nb';

  if (lang !== 'es-LA') {
    if (code === 'auth/operation-not-allowed' || code === 'auth/unauthorized-domain') {
      return `${getAuthErrorMessage(err, lang)} (${currentHost} / ${projectId})`;
    }
    return getAuthErrorMessage(err, lang);
  }

  switch (code) {
    case 'auth/email-already-in-use':
      return 'Este correo electrónico ya está registrado en Firebase. Inicia sesión con tu contraseña o con Google.';
    case 'auth/invalid-email':
      return 'El formato del correo electrónico ingresado no es válido.';
    case 'auth/weak-password':
      return 'La contraseña debe tener al menos 6 caracteres.';
    case 'auth/popup-closed-by-user':
      return 'Se cerró la ventana de inicio de sesión de Google antes de completar la autenticación.';
    case 'auth/popup-blocked':
      return 'El navegador bloqueó la ventana emergente de Google. Por favor permite las ventanas emergentes (popups) para este sitio.';
    case 'auth/cancelled-popup-request':
      return 'Ya hay una solicitud de autenticación en curso.';
    case 'auth/account-exists-with-different-credential':
      return 'Ya existe una cuenta con este correo vinculada a otro método de acceso. Inicia sesión con tu método original.';
    case 'auth/wrong-password':
    case 'auth/invalid-credential':
      return 'Credenciales inválidas o contraseña incorrecta. Verifica tu correo y contraseña.';
    case 'auth/user-not-found':
      return 'No existe ninguna cuenta registrada con este correo.';
    case 'auth/too-many-requests':
      return 'Demasiados intentos fallidos. Por favor espera unos momentos antes de intentar nuevamente.';
    case 'auth/network-request-failed':
      return 'Error de conexión de red. Verifica tu conexión a internet.';
    case 'auth/operation-not-allowed':
      return `El método de acceso (Correo y Contraseña o Google) está deshabilitado en Firebase. Debes habilitarlo en Firebase Console (Proyecto: ${projectId}) → Authentication → pestaña "Sign-in method" → activar "Correo electrónico/contraseña".`;
    case 'auth/unauthorized-domain': {
      const uniqueDomains = Array.from(new Set([currentHost, 'groomers-app.vercel.app'])).filter(Boolean);
      return `Dominio no autorizado en Firebase (${currentHost}). Para permitir el acceso con Google, agrega ${uniqueDomains.map((d) => `"${d}"`).join(' y ')} en Firebase Console (Proyecto: ${projectId}) → Authentication → pestaña "Settings" → "Authorized domains".`;
    }
    default:
      return err?.message || 'Ocurrió un error en la autenticación. Por favor intenta nuevamente.';
  }
}

// Connectivity check (as per Firebase skill)
let connectionTested = false;
export async function testFirestoreConnection(): Promise<boolean> {
  if (connectionTested) return true;
  try {
    await getDocFromServer(doc(db, 'slugs', '_ping_test'));
    connectionTested = true;
    return true;
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.warn('Firestore client is offline or network restricted.');
      return false;
    }
    // If permission or not found, it still reached the server
    connectionTested = true;
    return true;
  }
}

/**
 * Recursively removes all `undefined` values from an object or array.
 * Firestore strictly forbids `undefined` anywhere in document payloads.
 */
export function cleanFirestoreData<T>(obj: T): T {
  if (obj === null || obj === undefined) {
    return null as any;
  }
  if (Array.isArray(obj)) {
    return obj
      .filter((item) => item !== undefined)
      .map((item) => cleanFirestoreData(item)) as any;
  }
  if (typeof obj === 'object' && !(obj instanceof Date)) {
    const cleaned: Record<string, any> = {};
    for (const [key, value] of Object.entries(obj)) {
      if (value !== undefined) {
        cleaned[key] = cleanFirestoreData(value);
      }
    }
    return cleaned as any;
  }
  return obj;
}

export interface FirestoreBusinessData {
  businessId: string;
  name: string;
  bookingSlug: string;
  reviewSlug?: string;
  currency?: string;
  config: SalonConfig;
  services?: SalonService[];
  medicationProducts?: MedicationProduct[];
  appointments?: Appointment[];
  pets?: Pet[];
  updatedAt: string;
}

export interface PublicSlotSummary {
  id: string;
  businessId?: string;
  date: string;
  time: string;
  status: Appointment['status'];
  statusLabel: string;
  groomer: string;
  serviceName: string;
  serviceDurationMin?: number;
  bookingMode?: 'specific_time' | 'daily_quota';
  isArrivalOrder?: boolean;
}

export interface PublicOccupancyDoc {
  dateKey: string;
  count: number;
  slots: PublicSlotSummary[];
  updatedAt: string;
}

export interface PublicBusinessDoc {
  businessId: string;
  name: string;
  bookingSlug: string;
  reviewSlug?: string;
  currency: string;
  language?: string;
  config: SalonConfig;
  services: SalonService[];
  medicationProducts: MedicationProduct[];
  publishedAt: string;
  updatedAt: string;
}

export type SaveSlugMode = 'config' | 'booking_slug' | 'review_slug' | 'all';

export type SlugSyncStatus = 'synced' | 'conflict' | 'pending' | 'skipped';

export interface SaveBusinessOptions {
  saveSlugMode?: SaveSlugMode;
  ownerUid?: string;
  ownerEmail?: string;
}

export interface SlugOwnershipHints {
  checkType?: 'booking' | 'review' | 'any';
  userId?: string;
  email?: string;
  businessName?: string;
}

export interface FirestoreSaveResult {
  success: boolean;
  configSaved?: boolean;
  slugSyncStatus?: SlugSyncStatus;
  bookingSlugStatus?: SlugSyncStatus;
  reviewSlugStatus?: SlugSyncStatus;
  errorCode?: 'slug-conflict' | 'resource-exhausted' | 'permission-denied' | 'timeout' | 'unknown';
  errorMessage?: string;
  conflictBusinessName?: string;
  conflictSlugType?: 'booking' | 'review';
}

export type PublicLinkVerificationStatus =
  | 'published'
  | 'missing_slug'
  | 'missing_business'
  | 'conflict'
  | 'quota_exceeded'
  | 'error';

export interface PublicLinkVerificationResult {
  status: PublicLinkVerificationStatus;
  slug: string;
  conflictBusinessName?: string;
  hasPublicDoc?: boolean;
  hasSlugDoc?: boolean;
  aliasBusinessId?: string;
}

export function buildPublicSlugCandidates(slugOrId?: string): string[] {
  const raw = String(slugOrId || '').trim();
  if (!raw) return [];
  const extracted = extractSlugOnly(raw);
  const cleaned = cleanSlugInput(raw);
  const slugified = slugify(raw);
  return Array.from(new Set([raw, extracted, cleaned, slugified].filter(Boolean)));
}

export function sanitizePublicReview(review: ClientReview): ClientReview {
  const { tutorPhone: _omitPhone, ...rest } = review as any;
  return rest as ClientReview;
}

export function sanitizePublicAppointment(apt: Appointment, businessId: string): Appointment {
  return {
    id: apt.id,
    businessId: apt.businessId || businessId,
    petId: '',
    petName: '',
    breed: '',
    tutorName: '',
    serviceName: apt.serviceName || '',
    ...(Number(apt.serviceDurationMin) > 0 ? { serviceDurationMin: Number(apt.serviceDurationMin) } : {}),
    time: apt.time || '',
    date: apt.date || '',
    status: apt.status || 'pendiente',
    statusLabel: apt.statusLabel || 'POR CONFIRMAR',
    groomer: apt.groomer || '',
    price: 0,
    currency: '',
    paymentStatus: 'por_cobrar',
    paymentStatusLabel: '',
    bookingMode: apt.bookingMode,
    isArrivalOrder: apt.isArrivalOrder
  };
}

export function toPublicSlotSummary(apt: Appointment, businessId: string): PublicSlotSummary {
  return {
    id: apt.id,
    businessId: apt.businessId || businessId,
    date: apt.date || '',
    time: apt.time || '',
    status: apt.status || 'pendiente',
    statusLabel: apt.statusLabel || 'POR CONFIRMAR',
    groomer: apt.groomer || '',
    serviceName: apt.serviceName || '',
    ...(Number(apt.serviceDurationMin) > 0 ? { serviceDurationMin: Number(apt.serviceDurationMin) } : {}),
    ...(apt.bookingMode ? { bookingMode: apt.bookingMode } : {}),
    ...(apt.isArrivalOrder !== undefined ? { isArrivalOrder: Boolean(apt.isArrivalOrder) } : {})
  };
}

export function sanitizePublicConfig(config: SalonConfig, businessId: string): SalonConfig {
  const safeServices = (config.services || []).filter((s) => s && s.id && s.active !== false);
  const safeMeds = (config.medicationProducts || []).filter((m) => m && m.id && m.active !== false);
  const safeReviews = normalizeAndMergeReviews(businessId, config.reviews).map(sanitizePublicReview);
  const resolvedCap = getSlotBookingCapacity(config);

  return {
    id: businessId,
    name: config.name || 'Groomer Aida',
    logoUrl: config.logoUrl || '',
    country: config.country ?? '',
    city: config.city ?? '',
    language: config.language,
    phonePrefix: config.phonePrefix || '+593',
    phone: config.phone || '',
    address: config.address ?? '',
    googleMapsUrl: config.googleMapsUrl,
    googleMapsPlaceName: config.googleMapsPlaceName,
    coordinates: config.coordinates,
    allowMultipleBookingsPerSlot: config.allowMultipleBookingsPerSlot === true,
    maxBookingsPerSlot: config.maxBookingsPerSlot,
    allowSimultaneousStaff: config.allowMultipleBookingsPerSlot === true,
    maxSimultaneousAppointments: resolvedCap,
    workingDays: config.workingDays,
    openTime: config.openTime,
    closeTime: config.closeTime,
    currency: config.currency || 'USD',
    services: safeServices,
    simultaneousCapacity: resolvedCap,
    staffMembers: Array.isArray(config.staffMembers)
      ? config.staffMembers.map((st) => ({
          id: st.id,
          name: st.name,
          role: st.role,
          specialty: st.specialty,
          assignedServiceIds: Array.isArray(st.assignedServiceIds) ? st.assignedServiceIds : undefined,
          active: st.active,
          shiftAvailability: st.shiftAvailability
        }))
      : [],
    morningOpen: config.morningOpen,
    morningClose: config.morningClose,
    lunchStart: config.lunchStart,
    lunchEnd: config.lunchEnd,
    afternoonOpen: config.afternoonOpen,
    afternoonClose: config.afternoonClose,
    hasDoubleShift: config.hasDoubleShift,
    appointmentIntervalMinutes: config.appointmentIntervalMinutes,
    bookingSlotInterval: config.bookingSlotInterval,
    bookingSlotMode: config.bookingSlotMode,
    bookingSlug: config.bookingSlug,
    reviewSlug: config.reviewSlug,
    activeDays: config.activeDays,
    customizeHoursByDay: config.customizeHoursByDay === true,
    customHoursByDay: config.customHoursByDay,
    useSpecificTimeBooking: config.useSpecificTimeBooking,
    dailyMaxAppointments: config.dailyMaxAppointments,
    dailyQuotaByDay: config.dailyQuotaByDay,
    showGeneralHoursInDailyMode: config.showGeneralHoursInDailyMode,
    generalOpenTime: config.generalOpenTime,
    generalCloseTime: config.generalCloseTime,
    hasMedicationProductsEnabled: config.hasMedicationProductsEnabled,
    medicationProducts: safeMeds,
    medicationFee: config.medicationFee || 0,
    reviews: safeReviews,
    updatedAt: config.updatedAt
  };
}

export function buildPublicBusinessPayload(businessId: string, config: SalonConfig): PublicBusinessDoc {
  const now = new Date().toISOString();
  const cleanSlug =
    extractSlugOnly(config.bookingSlug) ||
    cleanSlugInput(config.bookingSlug) ||
    slugify(config.name || 'salon', 'salon');
  const cleanReviewSlug =
    extractSlugOnly(config.reviewSlug) ||
    cleanSlugInput(config.reviewSlug) ||
    '';

  const pubConfig = sanitizePublicConfig(
    {
      ...config,
      id: businessId,
      bookingSlug: cleanSlug,
      ...(cleanReviewSlug ? { reviewSlug: cleanReviewSlug } : {})
    },
    businessId
  );

  let payload: PublicBusinessDoc = {
    businessId,
    name: pubConfig.name,
    bookingSlug: cleanSlug,
    ...(cleanReviewSlug ? { reviewSlug: cleanReviewSlug } : {}),
    currency: pubConfig.currency || 'USD',
    ...(pubConfig.language ? { language: pubConfig.language } : {}),
    config: pubConfig,
    services: pubConfig.services,
    medicationProducts: pubConfig.medicationProducts || [],
    publishedAt: now,
    updatedAt: pubConfig.updatedAt || now
  };

  try {
    if (JSON.stringify(payload).length > 720000) {
      const compactServices = pubConfig.services.map((s) => ({
        ...s,
        imageUrl: s.imageUrl && s.imageUrl.startsWith('data:') ? undefined : s.imageUrl,
        galleryUrls: Array.isArray(s.galleryUrls)
          ? s.galleryUrls.filter((u) => u && !u.startsWith('data:'))
          : undefined
      }));
      payload = {
        ...payload,
        services: compactServices,
        config: {
          ...pubConfig,
          services: compactServices,
          reviews: (pubConfig.reviews || []).slice(0, 20)
        }
      };
      if (JSON.stringify(payload).length > 880000 && payload.config.logoUrl?.startsWith('data:')) {
        payload.config.logoUrl = '';
      }
    }
  } catch {}

  return cleanFirestoreData(payload);
}

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write'
}

export interface FirestoreErrorInfo {
  error: string;
  code?: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function buildFirestoreErrorInfo(
  error: unknown,
  operationType: OperationType,
  path: string | null
): FirestoreErrorInfo {
  const errObj = error as any;
  return {
    error: error instanceof Error ? error.message : String(error),
    code: errObj?.code,
    operationType,
    path,
    authInfo: {
      userId: auth?.currentUser?.uid || null,
      email: auth?.currentUser?.email || null,
      emailVerified: auth?.currentUser?.emailVerified ?? null,
      isAnonymous: auth?.currentUser?.isAnonymous ?? null,
      tenantId: auth?.currentUser?.tenantId || null,
      providerInfo:
        auth?.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email
        })) || []
    }
  };
}

export function logFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): FirestoreErrorInfo {
  const errInfo = buildFirestoreErrorInfo(error, operationType, path);
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  return errInfo;
}

// Separate circuit breakers for Firestore read vs write quota exhaustion
let writeQuotaExhaustedUntil = 0;
let readQuotaExhaustedUntil = 0;
let lastFirestoreReadErrorKind: 'quota-exceeded' | 'permission-denied' | 'offline' | null = null;

export function getLastFirestoreReadErrorKind(): 'quota-exceeded' | 'permission-denied' | 'offline' | null {
  if (isReadQuotaExhausted()) return 'quota-exceeded';
  return lastFirestoreReadErrorKind;
}

export function resetLastFirestoreReadErrorKind(): void {
  if (!isReadQuotaExhausted()) {
    lastFirestoreReadErrorKind = null;
  }
}

export function isQuotaExhausted(): boolean {
  return Date.now() < writeQuotaExhaustedUntil;
}

export function isReadQuotaExhausted(): boolean {
  return Date.now() < readQuotaExhaustedUntil;
}

export function markQuotaExhausted(cooldownMs = 60000 * 5): void {
  writeQuotaExhaustedUntil = Date.now() + cooldownMs;
  console.warn(
    `[FIRESTORE WRITE QUOTA GUARD] Write quota limit reached. Pausing remote Firestore writes for ${Math.round(
      cooldownMs / 1000
    )}s.`
  );
}

export function markReadQuotaExhausted(cooldownMs = 60000 * 5): void {
  const wasActive = isReadQuotaExhausted();
  readQuotaExhaustedUntil = Date.now() + cooldownMs;
  lastFirestoreReadErrorKind = 'quota-exceeded';
  if (!wasActive) {
    console.warn(
      `[FIRESTORE READ QUOTA GUARD] Read quota limit reached. Falling back to local cache/server for ${Math.round(
        cooldownMs / 1000
      )}s.`
    );
  }
}

function classifyQuotaError(err: any): 'read' | 'write' | 'unknown' | null {
  const code = err?.code || '';
  const msg = String(err?.message || '');
  if (code !== 'resource-exhausted' && !msg.includes('Quota limit exceeded') && !msg.includes('resource-exhausted')) {
    return null;
  }
  if (msg.includes('Free daily read units')) return 'read';
  if (msg.includes('Free daily write units')) return 'write';
  return 'unknown';
}

function recordReadFailure(err: any): void {
  const quotaKind = classifyQuotaError(err);
  if (quotaKind === 'read' || quotaKind === 'unknown') {
    markReadQuotaExhausted();
    return;
  }
  const code = err?.code || '';
  const msg = String(err?.message || '').toLowerCase();
  if (code === 'permission-denied') {
    lastFirestoreReadErrorKind = 'permission-denied';
  } else if (code === 'unavailable' || msg.includes('offline')) {
    lastFirestoreReadErrorKind = 'offline';
  }
}

async function getDocFresh<T = DocumentData>(ref: DocumentReference<T>, forceFresh = false): Promise<DocumentSnapshot<T>> {
  if (isReadQuotaExhausted()) {
    lastFirestoreReadErrorKind = 'quota-exceeded';
    return getDocFromCache(ref);
  }
  try {
    return forceFresh ? await getDocFromServer(ref) : await getDoc(ref);
  } catch (err: any) {
    recordReadFailure(err);
    try {
      return await getDocFromCache(ref);
    } catch {
      throw err;
    }
  }
}

async function getDocsFresh<T = DocumentData>(q: Query<T>, forceFresh = false): Promise<QuerySnapshot<T>> {
  if (isReadQuotaExhausted()) {
    lastFirestoreReadErrorKind = 'quota-exceeded';
    return getDocsFromCache(q);
  }
  try {
    return forceFresh ? await getDocsFromServer(q) : await getDocs(q);
  } catch (err: any) {
    recordReadFailure(err);
    try {
      return await getDocsFromCache(q);
    } catch {
      throw err;
    }
  }
}

async function hydrateOwnerBusinessResult(
  businessId: string,
  data: FirestoreBusinessData,
  firestoreDocId?: string
): Promise<{
  businessId: string;
  config: SalonConfig;
  appointments?: Appointment[];
  pets?: Pet[];
  sales?: SaleRecord[];
}> {
  const docIdsToQuery = Array.from(new Set([businessId, firestoreDocId].filter(Boolean) as string[]));

  const reviewQueries = docIdsToQuery.map((id) =>
    getDocsFresh(collection(db, 'businesses', id, 'reviews'))
  );

  const [subAptsRes, subPetsRes, subSalesRes, ...subReviewsSettled] = await Promise.allSettled([
    getDocsFresh(collection(db, 'businesses', businessId, 'appointments')),
    getDocsFresh(collection(db, 'businesses', businessId, 'pets')),
    getDocsFresh(collection(db, 'businesses', businessId, 'sales')),
    ...reviewQueries
  ]);

  const subReviews: ClientReview[] = [];
  for (const res of subReviewsSettled) {
    if (res.status === 'fulfilled') {
      res.value.forEach((rDoc) => {
        const rData = rDoc.data() as ClientReview;
        subReviews.push({ ...rData, id: rData?.id || rDoc.id });
      });
    }
  }

  const subApts: Appointment[] = [];
  if (subAptsRes.status === 'fulfilled') {
    subAptsRes.value.forEach((aDoc) => {
      const aData = aDoc.data() as Appointment;
      if (aData) subApts.push({ ...aData, id: aData.id || aDoc.id });
    });
  }

  const subPets: Pet[] = [];
  if (subPetsRes.status === 'fulfilled') {
    subPetsRes.value.forEach((pDoc) => {
      const pData = pDoc.data() as Pet;
      if (pData) subPets.push({ ...pData, id: pData.id || pDoc.id });
    });
  }

  const subSales: SaleRecord[] = [];
  if (subSalesRes.status === 'fulfilled') {
    subSalesRes.value.forEach((sDoc) => {
      const sData = sDoc.data() as SaleRecord;
      if (sData) subSales.push({ ...sData, id: sData.id || sDoc.id });
    });
  }

  const mergedReviews = normalizeAndMergeReviews(businessId, data.config?.reviews, subReviews);
  const mergedAppointments = mergeAppointments(data.appointments || [], subApts);

  const petsMap = new Map<string, Pet>();
  for (const p of data.pets || []) {
    if (p?.id) petsMap.set(p.id, p);
  }
  for (const p of subPets) {
    if (p?.id) petsMap.set(p.id, p);
  }
  const mergedPets = Array.from(petsMap.values());

  const salesMap = new Map<string, SaleRecord>();
  for (const s of ((data as any).sales as SaleRecord[]) || []) {
    if (s?.id) salesMap.set(s.id, s);
  }
  for (const s of subSales) {
    if (s?.id) salesMap.set(s.id, s);
  }
  const mergedSales = Array.from(salesMap.values()).sort((a, b) =>
    (b.createdAt || '').localeCompare(a.createdAt || '')
  );

  const config: SalonConfig = {
    ...data.config,
    id: businessId,
    reviews: mergedReviews,
    updatedAt: data.config?.updatedAt || data.updatedAt
  };

  return {
    businessId,
    config,
    appointments: mergedAppointments,
    pets: mergedPets,
    sales: mergedSales
  };
}

/**
 * Searches Firestore for an existing business owned by the user (by Firebase UID or Email).
 */
export async function findBusinessByOwner(
  uid: string,
  email?: string
): Promise<{
  businessId: string;
  config: SalonConfig;
  appointments?: Appointment[];
  pets?: Pet[];
  sales?: SaleRecord[];
} | null> {
  if (!uid && !email) return null;

  const pickBestDoc = (docs: QuerySnapshot<DocumentData>['docs']) => {
    return docs.slice().sort((a, b) => {
      const dA = a.data() || {};
      const dB = b.data() || {};
      const timeA = String(dA.config?.updatedAt || dA.updatedAt || '');
      const timeB = String(dB.config?.updatedAt || dB.updatedAt || '');
      return timeB.localeCompare(timeA);
    })[0];
  };

  try {
    // 1. Search by config.userId == uid
    if (uid) {
      const qUid = query(collection(db, 'businesses'), where('config.userId', '==', uid));
      const snapUid = await getDocsFresh(qUid);
      if (!snapUid.empty) {
        const d = pickBestDoc(snapUid.docs);
        const data = d.data() as FirestoreBusinessData;
        return await hydrateOwnerBusinessResult(data.businessId || d.id, data, d.id);
      }

      // Check direct document with ID uid
      const directDoc = await getDocFresh(doc(db, 'businesses', uid));
      if (directDoc.exists()) {
        const data = directDoc.data() as FirestoreBusinessData;
        return await hydrateOwnerBusinessResult(data.businessId || directDoc.id, data, directDoc.id);
      }
    }

    // 2. Search by email if available
    if (email) {
      const cleanEmail = email.trim().toLowerCase();
      const qEmail = query(collection(db, 'businesses'), where('config.email', '==', cleanEmail));
      const snapEmail = await getDocsFresh(qEmail);
      if (!snapEmail.empty) {
        const d = pickBestDoc(snapEmail.docs);
        const data = d.data() as FirestoreBusinessData;
        return await hydrateOwnerBusinessResult(data.businessId || d.id, data, d.id);
      }
    }

    return null;
  } catch (err) {
    console.warn('[FIRESTORE FIND BIZ WARNING]', err);
    return null;
  }
}

/**
 * Determines whether a Firestore business/publicBusiness document belongs to the SAME business
 * (canonical businessId match, config.id match, or legacy UID-keyed document for the same owner/business).
 * Never conflates two distinct SaaS businesses (`biz_...`) owned by the same user.
 */
function isSameBusinessRecord(
  docId: string,
  docData: Record<string, any> | null | undefined,
  currentBusinessId: string,
  ownerHints?: { userId?: string; email?: string; businessName?: string; slug?: string }
): boolean {
  const cleanCurrent = String(currentBusinessId || '').trim();
  const cleanDocId = String(docId || '').trim();
  if (!cleanCurrent || !cleanDocId) return false;
  if (cleanDocId === cleanCurrent) return true;
  if (!docData) return false;
  if (docData.businessId === cleanCurrent) return true;
  if (docData.config?.id === cleanCurrent) return true;

  // Legacy UID-keyed single-business document (docId is not a separate `biz_...` SaaS business)
  const isLegacyNonBizDoc = !cleanDocId.startsWith('biz_') && cleanDocId !== 'default';
  const docUid = String(docData.config?.userId || docData.userId || '').trim();
  const docEmail = String(docData.config?.email || docData.email || '').trim().toLowerCase();
  const hintUid = String(ownerHints?.userId || '').trim();
  const hintEmail = String(ownerHints?.email || '').trim().toLowerCase();

  const matchesOwner =
    (Boolean(hintUid) && (cleanDocId === hintUid || (Boolean(docUid) && docUid === hintUid))) ||
    (Boolean(hintEmail) && Boolean(docEmail) && docEmail === hintEmail);

  if (isLegacyNonBizDoc && matchesOwner) {
    const docBizRef = String(docData.businessId || '').trim();
    if (!docBizRef || docBizRef === cleanDocId || docBizRef === cleanCurrent) {
      const docName = String(docData.config?.name || docData.name || '').trim().toLowerCase();
      const hintName = String(ownerHints?.businessName || '').trim().toLowerCase();
      const docSlug = extractSlugOnly(docData.bookingSlug || docData.config?.bookingSlug);
      const hintSlug = extractSlugOnly(ownerHints?.slug);
      if ((hintName && docName === hintName) || (hintSlug && docSlug === hintSlug)) {
        return true;
      }
    }
  }

  return false;
}

async function resolveSlugDocOwnership(
  slug: string,
  currentBusinessId: string,
  ownerHints?: { userId?: string; email?: string; businessName?: string }
): Promise<{
  state: 'free' | 'owned_by_self' | 'owned_by_alias' | 'conflict';
  slugDocData?: Record<string, any> | null;
  aliasBusinessId?: string;
  conflictBusinessName?: string;
}> {
  const slugRef = doc(db, 'slugs', slug);
  const slugSnap = await getDoc(slugRef);
  if (!slugSnap.exists()) {
    return { state: 'free', slugDocData: null };
  }

  const data = slugSnap.data() || {};
  const mappedBizId = String(data.businessId || '').trim();
  if (!mappedBizId || mappedBizId === currentBusinessId) {
    return { state: 'owned_by_self', slugDocData: data };
  }

  // Check if mappedBizId is actually an alias doc for this exact same business
  try {
    const [bizSnap, pubSnap] = await Promise.all([
      getDoc(doc(db, 'businesses', mappedBizId)).catch(() => null),
      getDoc(doc(db, 'publicBusinesses', mappedBizId)).catch(() => null)
    ]);
    const aliasData =
      (bizSnap && bizSnap.exists() ? bizSnap.data() : null) ||
      (pubSnap && pubSnap.exists() ? pubSnap.data() : null);

    if (
      aliasData &&
      isSameBusinessRecord(mappedBizId, aliasData, currentBusinessId, {
        ...ownerHints,
        slug
      })
    ) {
      return {
        state: 'owned_by_alias',
        slugDocData: data,
        aliasBusinessId: mappedBizId
      };
    }

    const realName =
      aliasData?.config?.name || aliasData?.name || data.businessName || 'Otro negocio';
    return {
      state: 'conflict',
      slugDocData: data,
      conflictBusinessName: realName
    };
  } catch {
    return {
      state: 'conflict',
      slugDocData: data,
      conflictBusinessName: data.businessName || 'Otro negocio'
    };
  }
}

/**
 * Checks whether a slug is already registered to a genuinely DIFFERENT business.
 * Recognizes canonical IDs, `config.id` aliases, and legacy UID-keyed documents belonging to the same business.
 */
export async function checkSlugAvailabilityInFirestore(
  slug: string,
  currentBusinessId: string,
  options?: SlugOwnershipHints
): Promise<{ available: boolean; conflictBusinessName?: string }> {
  const clean = cleanSlugInput(slug);
  if (!clean) return { available: false };

  const ownerHints = {
    userId: options?.userId || auth?.currentUser?.uid || undefined,
    email: options?.email || auth?.currentUser?.email || undefined,
    businessName: options?.businessName,
    slug: clean
  };

  try {
    // 1. Direct slug mapping lookup (with alias verification)
    const ownership = await resolveSlugDocOwnership(clean, currentBusinessId, ownerHints);
    if (ownership.state === 'conflict') {
      return {
        available: false,
        conflictBusinessName: ownership.conflictBusinessName || 'Otro negocio'
      };
    }

    // 2. Query businesses & publicBusinesses collections for matching bookingSlug / reviewSlug
    const [qBookingSnap, qReviewSnap, qPubBookingSnap] = await Promise.all([
      getDocs(query(collection(db, 'businesses'), where('bookingSlug', '==', clean), limit(5))),
      getDocs(query(collection(db, 'businesses'), where('reviewSlug', '==', clean), limit(5))),
      getDocs(query(collection(db, 'publicBusinesses'), where('bookingSlug', '==', clean), limit(5)))
    ]);

    for (const d of [...qBookingSnap.docs, ...qReviewSnap.docs, ...qPubBookingSnap.docs]) {
      const bizData = d.data();
      if (isSameBusinessRecord(d.id, bizData, currentBusinessId, ownerHints)) {
        continue;
      }
      return {
        available: false,
        conflictBusinessName: bizData?.config?.name || bizData?.name || 'Otro negocio'
      };
    }

    return { available: true };
  } catch (err) {
    console.warn('[FIRESTORE SLUG CHECK WARN]', err);
    return { available: true };
  }
}

// Quota guard helpers moved above getDocFresh to handle both read & write quotas cleanly.

export async function saveBusinessToFirestoreWithResult(
  businessId: string,
  config: SalonConfig,
  _appointments?: Appointment[],
  _pets?: Pet[],
  options?: SaveBusinessOptions
): Promise<FirestoreSaveResult> {
  if (isQuotaExhausted()) {
    return {
      success: false,
      configSaved: false,
      slugSyncStatus: 'pending',
      errorCode: 'resource-exhausted',
      errorMessage: 'Cuota diaria de escritura en la nube alcanzada temporalmente.'
    };
  }

  const saveSlugMode: SaveSlugMode = options?.saveSlugMode || 'config';
  const cleanId = String(businessId || config.id || 'biz_main').trim().slice(0, 128) || 'biz_main';
  const safeName = (config.name || 'Groomer Aida').trim().slice(0, 160) || 'Groomer Aida';
  const cleanSlug = (
    extractSlugOnly(config.bookingSlug) ||
    cleanSlugInput(config.bookingSlug) ||
    slugify(safeName, 'salon')
  ).slice(0, 128);
  const rawExplicitReviewSlug = (
    extractSlugOnly(config.reviewSlug) ||
    cleanSlugInput(config.reviewSlug) ||
    ''
  ).slice(0, 128);
  const cleanReviewSlug = rawExplicitReviewSlug;

  const ownerHints = {
    userId: options?.ownerUid || config.userId || auth?.currentUser?.uid || undefined,
    email: options?.ownerEmail || config.email || auth?.currentUser?.email || undefined,
    businessName: safeName,
    slug: cleanSlug
  };

  const now = new Date().toISOString();
  const safeUpdatedAt = String(config.updatedAt || now).slice(0, 64);

  // Normalize services so each has a unique ID and is bound to businessId
  const sanitizedServices: SalonService[] = (config.services || []).map((s, idx) => ({
    ...s,
    id: s.id || `svc-${Date.now()}-${idx}`,
    businessId: cleanId,
    name: (s.name || '').trim().slice(0, 160),
    durationMin: Number(s.durationMin) || 60,
    price: Number(s.price) || 0,
    pricingType: s.pricingType || 'unico',
    ...(s.imageUrl ? { imageUrl: s.imageUrl } : {}),
    ...(Array.isArray(s.galleryUrls) && s.galleryUrls.length > 0 ? { galleryUrls: s.galleryUrls.filter(Boolean).slice(0, 4) } : {}),
    active: s.active !== false
  }));

  // Normalize medications
  const sanitizedMedications: MedicationProduct[] = (config.medicationProducts || []).map((m, idx) => ({
    ...m,
    id: m.id || `med-${Date.now()}-${idx}`,
    name: (m.name || '').trim().slice(0, 160),
    price: Number(m.price) || 0,
    active: m.active !== false
  }));

  const sanitizedTemplates = (config.whatsappTemplates || []).map((t, idx) => ({
    id: t.id || `tmpl-${Date.now()}-${idx}`,
    title: (t.title || 'Plantilla').trim(),
    content: t.content || '',
    isDefault: !!t.isDefault,
    createdAt: t.createdAt || now
  }));

  const cleanConfig: SalonConfig = {
    ...config,
    id: cleanId,
    bookingSlug: cleanSlug,
    ...(cleanReviewSlug ? { reviewSlug: cleanReviewSlug } : {}),
    ...(config.language ? { language: config.language } : {}),
    name: safeName,
    country: config.country !== undefined ? String(config.country).trim() : '',
    city: config.city !== undefined ? String(config.city).trim() : '',
    address: config.address !== undefined ? String(config.address).trim() : '',
    services: sanitizedServices,
    medicationProducts: sanitizedMedications,
    whatsappTemplates: sanitizedTemplates,
    reviews: normalizeAndMergeReviews(cleanId, config.reviews),
    updatedAt: safeUpdatedAt
  };

  const businessData: FirestoreBusinessData = {
    businessId: cleanId,
    name: cleanConfig.name,
    bookingSlug: cleanSlug,
    ...(cleanReviewSlug ? { reviewSlug: cleanReviewSlug } : {}),
    currency: cleanConfig.currency || 'USD',
    config: cleanConfig,
    services: sanitizedServices,
    medicationProducts: sanitizedMedications,
    updatedAt: safeUpdatedAt
  };

  const syncSingleSlugMapping = async (
    targetSlug: string,
    type: 'booking' | 'review',
    strictOwnership: boolean
  ): Promise<{
    status: SlugSyncStatus;
    conflictBusinessName?: string;
    aliasBusinessId?: string;
  }> => {
    if (!targetSlug) return { status: 'skipped' };

    try {
      const ownership = await resolveSlugDocOwnership(targetSlug, cleanId, ownerHints);

      if (ownership.state === 'conflict') {
        return {
          status: 'conflict',
          conflictBusinessName: ownership.conflictBusinessName || 'Otro negocio'
        };
      }

      if (ownership.state === 'owned_by_alias') {
        // Already mapped to an alias document belonging to this same business; do not rewrite immutable businessId
        return {
          status: 'synced',
          aliasBusinessId: ownership.aliasBusinessId
        };
      }

      const slugRef = doc(db, 'slugs', targetSlug);
      if (ownership.state === 'owned_by_self') {
        const existingData = ownership.slugDocData || {};
        // Avoid redundant write when slug mapping metadata is already current
        if (existingData.businessName === cleanConfig.name && existingData.type === type) {
          return { status: 'synced' };
        }
        await setDoc(
          slugRef,
          cleanFirestoreData({
            slug: targetSlug,
            businessId: cleanId,
            businessName: cleanConfig.name,
            type,
            updatedAt: now.slice(0, 64)
          }),
          { merge: true }
        );
        return { status: 'synced' };
      }

      // ownership.state === 'free': claim via create
      await setDoc(
        slugRef,
        cleanFirestoreData({
          slug: targetSlug,
          businessId: cleanId,
          businessName: cleanConfig.name,
          type,
          updatedAt: now.slice(0, 64)
        })
      );
      return { status: 'synced' };
    } catch (slugErr: any) {
      if (slugErr?.code === 'permission-denied') {
        // Because payload lengths and schema are strictly enforced above, permission-denied on slugs/{slug}
        // means an existing slug document belongs to another businessId.
        return {
          status: 'conflict',
          conflictBusinessName: 'Otro negocio'
        };
      }
      const qKind = classifyQuotaError(slugErr);
      if (qKind === 'read' || qKind === 'unknown') {
        markReadQuotaExhausted();
      }
      if (qKind === 'write') {
        markQuotaExhausted();
      }
      if (strictOwnership) {
        throw slugErr;
      }
      return { status: 'pending' };
    }
  };

  const executeSave = async (): Promise<FirestoreSaveResult> => {
    try {
      // STRICT SLUG VALIDATION PATH (only when user explicitly creates/changes a booking or review link handle)
      if (saveSlugMode === 'booking_slug') {
        const avail = await checkSlugAvailabilityInFirestore(cleanSlug, cleanId, {
          checkType: 'booking',
          ...ownerHints
        });
        if (!avail.available) {
          return {
            success: false,
            configSaved: false,
            slugSyncStatus: 'conflict',
            bookingSlugStatus: 'conflict',
            conflictSlugType: 'booking',
            conflictBusinessName: avail.conflictBusinessName || 'Otro negocio',
            errorCode: 'slug-conflict',
            errorMessage: `El identificador "${cleanSlug}" ya está siendo usado por otro negocio.`
          };
        }
      } else if (saveSlugMode === 'review_slug' && cleanReviewSlug) {
        const avail = await checkSlugAvailabilityInFirestore(cleanReviewSlug, cleanId, {
          checkType: 'review',
          ...ownerHints
        });
        if (!avail.available) {
          return {
            success: false,
            configSaved: false,
            slugSyncStatus: 'conflict',
            reviewSlugStatus: 'conflict',
            conflictSlugType: 'review',
            conflictBusinessName: avail.conflictBusinessName || 'Otro negocio',
            errorCode: 'slug-conflict',
            errorMessage: `El identificador "${cleanReviewSlug}" ya está siendo usado por otro negocio.`
          };
        }
      }

      // 1. Prepare main business document and sanitized public projection
      const bizRef = doc(db, 'businesses', cleanId);
      const pubRef = doc(db, 'publicBusinesses', cleanId);

      let payloadToSave = cleanFirestoreData(businessData);
      try {
        const estimatedBytes = JSON.stringify(payloadToSave).length;
        if (estimatedBytes > 720000) {
          const compactServices = sanitizedServices.map((s) => ({
            ...s,
            imageUrl: s.imageUrl && s.imageUrl.startsWith('data:') ? undefined : s.imageUrl,
            galleryUrls: Array.isArray(s.galleryUrls)
              ? s.galleryUrls.filter((u) => u && !u.startsWith('data:'))
              : undefined
          }));
          const compactPayload: any = {
            ...payloadToSave,
            services: [],
            medicationProducts: [],
            config: {
              ...payloadToSave.config,
              services: cleanFirestoreData(compactServices),
              reviews: (payloadToSave.config?.reviews || []).slice(0, 20)
            }
          };
          payloadToSave = cleanFirestoreData(compactPayload);
          if (JSON.stringify(payloadToSave).length > 880000 && payloadToSave.config?.logoUrl?.startsWith('data:')) {
            payloadToSave.config.logoUrl = '';
          }
        }
      } catch {}

      const publicPayload = buildPublicBusinessPayload(cleanId, cleanConfig);

      // Single write + at most 1 map-cleanup updateDoc on businesses/{cleanId};
      // full atomic root replace on publicBusinesses/{cleanId} in 1 write (occupancy subcollection untouched).
      const rootWritePromise = setDoc(bizRef, payloadToSave, { merge: true }).then(async () => {
        const mapUpdates: Record<string, any> = {};
        if (!cleanConfig.dailyQuotaByDay || Object.keys(cleanConfig.dailyQuotaByDay).length === 0) {
          mapUpdates['config.dailyQuotaByDay'] = {};
        }
        if (cleanConfig.customHoursByDay !== undefined) {
          mapUpdates['config.customHoursByDay'] = cleanFirestoreData(cleanConfig.customHoursByDay);
        }
        if (Object.keys(mapUpdates).length > 0) {
          await updateDoc(bizRef, mapUpdates).catch(() => {});
        }
      });

      const pubWritePromise = setDoc(pubRef, publicPayload);

      // Persist services & medications subcollections in the background without blocking config saves
      const subcollectionPromise = (async () => {
        try {
          const batch = writeBatch(db);
          for (const svc of sanitizedServices) {
            if (svc.id) {
              const svcRef = doc(db, 'businesses', cleanId, 'services', svc.id);
              batch.set(svcRef, cleanFirestoreData(svc), { merge: true });
            }
          }
          for (const med of sanitizedMedications) {
            if (med.id) {
              const medRef = doc(db, 'businesses', cleanId, 'medications', med.id);
              batch.set(medRef, cleanFirestoreData(med), { merge: true });
            }
          }
          await batch.commit();
        } catch (subErr) {
          console.warn('[FIRESTORE SUBCOLLECTIONS WARN]', subErr);
        }
      })();

      // Always confirm general business config + publicBusinesses BEFORE / independently of slug registration
      await Promise.all([rootWritePromise, pubWritePromise]);
      await Promise.race([
        subcollectionPromise,
        new Promise<void>((resolve) => setTimeout(resolve, 1500))
      ]);

      // 2. Handle slug synchronization according to saveSlugMode
      let bookingSlugRes: { status: SlugSyncStatus; conflictBusinessName?: string; aliasBusinessId?: string } = {
        status: 'skipped'
      };
      let reviewSlugRes: { status: SlugSyncStatus; conflictBusinessName?: string; aliasBusinessId?: string } = {
        status: 'skipped'
      };

      if (saveSlugMode === 'booking_slug') {
        bookingSlugRes = await syncSingleSlugMapping(cleanSlug, 'booking', false);
        if (bookingSlugRes.status === 'conflict') {
          return {
            success: false,
            configSaved: true,
            slugSyncStatus: 'conflict',
            bookingSlugStatus: 'conflict',
            conflictSlugType: 'booking',
            conflictBusinessName: bookingSlugRes.conflictBusinessName || 'Otro negocio',
            errorCode: 'slug-conflict',
            errorMessage: `El identificador "${cleanSlug}" ya está siendo usado por otro negocio.`
          };
        }
      } else if (saveSlugMode === 'review_slug') {
        if (cleanReviewSlug) {
          reviewSlugRes = await syncSingleSlugMapping(
            cleanReviewSlug,
            cleanReviewSlug === cleanSlug ? 'booking' : 'review',
            false
          );
          if (reviewSlugRes.status === 'conflict') {
            return {
              success: false,
              configSaved: true,
              slugSyncStatus: 'conflict',
              reviewSlugStatus: 'conflict',
              conflictSlugType: 'review',
              conflictBusinessName: reviewSlugRes.conflictBusinessName || 'Otro negocio',
              errorCode: 'slug-conflict',
              errorMessage: `El identificador "${cleanReviewSlug}" ya está siendo usado por otro negocio.`
            };
          }
        }
      } else {
        // saveSlugMode === 'config' or 'all':
        // Non-blocking best-effort sync of slug mapping.
        // NEVER fail or abort general business configuration saves because of slug checks/conflicts!
        bookingSlugRes = cleanSlug
          ? await syncSingleSlugMapping(cleanSlug, 'booking', false)
          : { status: 'skipped' };

        if (cleanReviewSlug && cleanReviewSlug !== cleanSlug && config.reviewSlug) {
          reviewSlugRes = await syncSingleSlugMapping(cleanReviewSlug, 'review', false);
        }
      }

      // If slug points to a legacy alias ID for this exact same business, keep that alias's publicBusinesses projection updated too!
      const aliasTargetId = bookingSlugRes.aliasBusinessId || reviewSlugRes.aliasBusinessId;
      if (aliasTargetId && aliasTargetId !== cleanId) {
        const aliasPublicPayload = buildPublicBusinessPayload(aliasTargetId, {
          ...cleanConfig,
          id: aliasTargetId
        });
        await setDoc(doc(db, 'publicBusinesses', aliasTargetId), aliasPublicPayload).catch(() => {});
      }

      const overallSlugStatus: SlugSyncStatus =
        bookingSlugRes.status === 'conflict'
          ? 'conflict'
          : bookingSlugRes.status === 'pending'
          ? 'pending'
          : 'synced';

      console.log(
        `[FIRESTORE SUCCESS] Business "${cleanConfig.name}" (${cleanId}) saved (mode=${saveSlugMode}, slugStatus=${overallSlugStatus}).`
      );

      return {
        success: true,
        configSaved: true,
        slugSyncStatus: overallSlugStatus,
        bookingSlugStatus: bookingSlugRes.status,
        reviewSlugStatus: reviewSlugRes.status,
        ...(bookingSlugRes.status === 'conflict'
          ? { conflictBusinessName: bookingSlugRes.conflictBusinessName, conflictSlugType: 'booking' as const }
          : {})
      };
    } catch (err: any) {
      const quotaKind = classifyQuotaError(err);
      if (quotaKind) {
        markQuotaExhausted();
        return {
          success: false,
          configSaved: false,
          slugSyncStatus: 'pending',
          errorCode: 'resource-exhausted',
          errorMessage: err?.message || 'Cuota de Firestore agotada temporalmente.'
        };
      }
      if (err?.code === 'permission-denied') {
        return {
          success: false,
          configSaved: false,
          slugSyncStatus: 'pending',
          errorCode: 'permission-denied',
          errorMessage: err?.message || 'Permiso denegado al guardar en la nube.'
        };
      }
      console.error('[FIRESTORE SAVE ERROR]', err);
      return {
        success: false,
        configSaved: false,
        slugSyncStatus: 'pending',
        errorCode: 'unknown',
        errorMessage: err?.message || 'Error al guardar en la nube.'
      };
    }
  };

  const timeoutPromise = new Promise<FirestoreSaveResult>((resolve) => {
    setTimeout(() => {
      console.warn('[FIRESTORE SAVE TIMEOUT] Remote Firestore save exceeded 9500ms');
      resolve({
        success: false,
        configSaved: false,
        slugSyncStatus: 'pending',
        errorCode: 'timeout',
        errorMessage: 'Tiempo de espera agotado al sincronizar con la nube.'
      });
    }, 9500);
  });

  return Promise.race([executeSave(), timeoutPromise]);
}

/**
 * Persists business configuration, services, medications, public projection, and slug mapping to Firestore.
 */
export async function saveBusinessToFirestore(
  businessId: string,
  config: SalonConfig,
  appointments?: Appointment[],
  pets?: Pet[],
  options?: SaveBusinessOptions
): Promise<boolean> {
  const res = await saveBusinessToFirestoreWithResult(businessId, config, appointments, pets, options);
  return res.success;
}

/**
 * Verifies remotely whether both slugs/{slug} and publicBusinesses/{businessId} exist and match this businessId
 * (including verified same-business legacy alias documents).
 */
export async function verifyPublicLinkInFirestore(
  businessId: string,
  slug: string,
  ownerHints?: { userId?: string; email?: string; businessName?: string }
): Promise<PublicLinkVerificationResult> {
  const cleanId = String(businessId || '').trim();
  const cleanSlug = extractSlugOnly(slug) || cleanSlugInput(slug) || String(slug || '').trim();
  if (!cleanId || !cleanSlug) {
    return { status: 'missing_slug', slug: cleanSlug, hasPublicDoc: false, hasSlugDoc: false };
  }
  if (isReadQuotaExhausted()) {
    return { status: 'quota_exceeded', slug: cleanSlug };
  }

  try {
    const [ownership, pubSnap] = await Promise.all([
      resolveSlugDocOwnership(cleanSlug, cleanId, {
        userId: ownerHints?.userId || auth?.currentUser?.uid || undefined,
        email: ownerHints?.email || auth?.currentUser?.email || undefined,
        businessName: ownerHints?.businessName
      }),
      getDoc(doc(db, 'publicBusinesses', cleanId))
    ]);

    const hasPublicDoc = pubSnap.exists();

    if (ownership.state === 'conflict') {
      return {
        status: 'conflict',
        slug: cleanSlug,
        conflictBusinessName: ownership.conflictBusinessName || 'Otro negocio',
        hasPublicDoc,
        hasSlugDoc: false
      };
    }

    if (ownership.state === 'free') {
      return { status: 'missing_slug', slug: cleanSlug, hasPublicDoc, hasSlugDoc: false };
    }

    if (!hasPublicDoc) {
      return {
        status: 'missing_business',
        slug: cleanSlug,
        hasPublicDoc: false,
        hasSlugDoc: true,
        aliasBusinessId: ownership.aliasBusinessId
      };
    }

    return {
      status: 'published',
      slug: cleanSlug,
      hasPublicDoc: true,
      hasSlugDoc: true,
      aliasBusinessId: ownership.aliasBusinessId
    };
  } catch (err: any) {
    recordReadFailure(err);
    if (getLastFirestoreReadErrorKind() === 'quota-exceeded') {
      return { status: 'quota_exceeded', slug: cleanSlug };
    }
    return { status: 'error', slug: cleanSlug };
  }
}

/**
 * Re-publishes a missing or incomplete business + public projection + slug mapping in Firestore.
 */
export async function repairPublicBusinessInFirestore(
  businessId: string,
  config: SalonConfig,
  options?: SaveBusinessOptions
): Promise<FirestoreSaveResult> {
  return saveBusinessToFirestoreWithResult(businessId, config, undefined, undefined, {
    saveSlugMode: 'config',
    ...options
  });
}

/**
 * Deletes a service from Firestore subcollection.
 */
export async function deleteServiceFromFirestore(businessId: string, serviceId: string): Promise<boolean> {
  if (!businessId || !serviceId) return false;
  try {
    const svcRef = doc(db, 'businesses', businessId, 'services', serviceId);
    await deleteDoc(svcRef);
    return true;
  } catch (err) {
    console.warn('[FIRESTORE DELETE SERVICE WARN]', err);
    return false;
  }
}

/**
 * Resolves a public booking or review link by slug or ID directly from Firestore.
 * Reuses already-fetched root snapshots, supports nested/legacy fields, and skips subcollections when summaryOnly=true.
 */
export async function getBusinessFromFirestore(
  slugOrId: string,
  options?: { summaryOnly?: boolean; publicOnly?: boolean; forceFresh?: boolean }
): Promise<{
  businessId: string;
  firestoreDocId?: string;
  config: SalonConfig;
  services: SalonService[];
  appointments: Appointment[];
  pets: Pet[];
  updatedAt?: string;
} | null> {
  if (!slugOrId) return null;

  const raw = slugOrId.trim();
  const candidates = buildPublicSlugCandidates(raw);
  const clean = candidates[1] || cleanSlugInput(raw) || raw;
  const summaryOnly = Boolean(options?.summaryOnly);
  const publicOnly = options?.publicOnly !== false && summaryOnly ? true : Boolean(options?.publicOnly);
  const forceFresh = Boolean(options?.forceFresh);
  resetLastFirestoreReadErrorKind();

  const pickNewestDoc = (docs: QuerySnapshot<DocumentData>['docs']) => {
    return docs.slice().sort((a, b) => {
      const timeA = String(a.data()?.config?.updatedAt || a.data()?.updatedAt || '');
      const timeB = String(b.data()?.config?.updatedAt || b.data()?.updatedAt || '');
      return timeB.localeCompare(timeA);
    })[0];
  };

  const performLookup = async () => {
    try {
      let targetBizId = '';
      let cachedPublicSnap: DocumentSnapshot<DocumentData> | null = null;
      let cachedBizSnap: DocumentSnapshot<DocumentData> | null = null;

      // Strategy 1: O(1) lookup via slugs/{candidate} (single direct read per candidate; first hit stops)
      for (const candidate of candidates) {
        try {
          const slugSnap = await getDocFresh(doc(db, 'slugs', candidate), forceFresh);
          if (slugSnap.exists()) {
            const foundBizId = slugSnap.data()?.businessId || '';
            if (foundBizId) {
              targetBizId = foundBizId;
              break;
            }
          }
        } catch (err) {
          recordReadFailure(err);
          if (isReadQuotaExhausted()) return null;
        }
      }

      // Strategy 2: Direct publicBusinesses/{raw|clean} or businesses/{raw|clean} when ID looks like a businessId
      if (!targetBizId) {
        const directCandidates = Array.from(new Set([raw, clean].filter(Boolean)));
        for (const candidate of directCandidates) {
          if (publicOnly) {
            try {
              const pubSnap = await getDocFresh(doc(db, 'publicBusinesses', candidate), forceFresh);
              if (pubSnap.exists()) {
                targetBizId = pubSnap.data()?.businessId || candidate;
                cachedPublicSnap = pubSnap;
                break;
              }
            } catch (err) {
              recordReadFailure(err);
              if (isReadQuotaExhausted()) return null;
            }
          }
          try {
            const directBizSnap = await getDocFresh(doc(db, 'businesses', candidate), forceFresh);
            if (directBizSnap.exists()) {
              targetBizId = directBizSnap.data()?.businessId || candidate;
              cachedBizSnap = directBizSnap;
              break;
            }
          } catch (err) {
            recordReadFailure(err);
            if (isReadQuotaExhausted()) return null;
          }
        }
      }

      // Strategy 3: Fallback query by bookingSlug / reviewSlug / config.bookingSlug / config.reviewSlug for legacy accounts without slugs/{slug}
      if (!targetBizId) {
        const querySlugList = Array.from(new Set([clean, slugify(raw), raw].filter(Boolean)));
        for (const slugCand of querySlugList) {
          try {
            const pubSlugSnap = await getDocsFresh(
              query(collection(db, 'publicBusinesses'), where('bookingSlug', '==', slugCand), limit(3)),
              forceFresh
            );
            if (!pubSlugSnap.empty) {
              const best = pickNewestDoc(pubSlugSnap.docs);
              targetBizId = best.data()?.businessId || best.id;
              cachedPublicSnap = best;
              break;
            }
          } catch (err) {
            recordReadFailure(err);
            if (isReadQuotaExhausted()) return null;
          }
        }
      }

      if (!targetBizId) {
        const queryFields: Array<[string, string]> = [];
        for (const slugCand of Array.from(new Set([clean, slugify(raw), raw].filter(Boolean)))) {
          queryFields.push(['bookingSlug', slugCand], ['config.bookingSlug', slugCand], ['reviewSlug', slugCand], ['config.reviewSlug', slugCand]);
        }
        for (const [field, value] of queryFields) {
          if (targetBizId) break;
          try {
            const qSnap = await getDocsFresh(
              query(collection(db, 'businesses'), where(field, '==', value), limit(3)),
              forceFresh
            );
            if (!qSnap.empty) {
              const best = pickNewestDoc(qSnap.docs);
              targetBizId = best.id;
              cachedBizSnap = best;
              break;
            }
          } catch (err) {
            recordReadFailure(err);
            if (isReadQuotaExhausted()) return null;
          }
        }
      }

      // Strategy 4: Query by businessId or config.id if still unresolved
      if (!targetBizId) {
        try {
          const snapBizId = await getDocsFresh(
            query(collection(db, 'businesses'), where('businessId', '==', raw), limit(3)),
            forceFresh
          );
          if (!snapBizId.empty) {
            const best = pickNewestDoc(snapBizId.docs);
            targetBizId = best.id;
            cachedBizSnap = best;
          } else {
            const snapCfgId = await getDocsFresh(
              query(collection(db, 'businesses'), where('config.id', '==', raw), limit(3)),
              forceFresh
            );
            if (!snapCfgId.empty) {
              const best = pickNewestDoc(snapCfgId.docs);
              targetBizId = best.id;
              cachedBizSnap = best;
            }
          }
        } catch (err) {
          recordReadFailure(err);
        }
      }

      if (!targetBizId) {
        return null;
      }

      // Public-first hydration path (uses publicBusinesses + occupancy + reviews; ZERO reads of pets or sales!)
      if (publicOnly && !cachedPublicSnap) {
        try {
          const pubSnap = await getDocFresh(doc(db, 'publicBusinesses', targetBizId), forceFresh);
          if (pubSnap.exists()) {
            cachedPublicSnap = pubSnap;
          }
        } catch (err) {
          recordReadFailure(err);
        }
      }

      if (publicOnly && cachedPublicSnap && cachedPublicSnap.exists()) {
        const pubData = cachedPublicSnap.data() as PublicBusinessDoc;
        const resolvedBizId = pubData.businessId || targetBizId;
        const resolvedCurrency = pubData.config?.currency || pubData.currency || 'USD';
        const resolvedUpdatedAt = pubData.config?.updatedAt || pubData.updatedAt;

        const baseServices = (Array.isArray(pubData.config?.services) && pubData.config.services.length > 0
          ? pubData.config.services
          : Array.isArray(pubData.services)
          ? pubData.services
          : []
        ).filter((s) => s && s.id && s.active !== false);

        if (summaryOnly) {
          const summaryConfig = sanitizePublicConfig(
            {
              ...pubData.config,
              id: resolvedBizId,
              currency: resolvedCurrency,
              services: baseServices,
              updatedAt: resolvedUpdatedAt
            },
            resolvedBizId
          );

          return {
            businessId: resolvedBizId,
            firestoreDocId: targetBizId,
            config: summaryConfig,
            services: summaryConfig.services,
            appointments: [],
            pets: [],
            updatedAt: resolvedUpdatedAt
          };
        }

        const [occRes, revRes] = await Promise.allSettled([
          getDocsFresh(query(collection(db, 'publicBusinesses', resolvedBizId, 'occupancy'), limit(60)), forceFresh),
          getDocsFresh(query(collection(db, 'businesses', resolvedBizId, 'reviews'), limit(50)), forceFresh)
        ]);

        const sanitizedAppointments: Appointment[] = [];
        if (occRes.status === 'fulfilled' && !occRes.value.empty) {
          occRes.value.forEach((d) => {
            const occ = d.data() as PublicOccupancyDoc;
            for (const slot of occ?.slots || []) {
              if (slot?.id) {
                sanitizedAppointments.push(sanitizePublicAppointment(slot as any, resolvedBizId));
              }
            }
          });
        }

        const subReviews: ClientReview[] = [];
        if (revRes.status === 'fulfilled' && !revRes.value.empty) {
          revRes.value.forEach((d) => {
            const r = d.data() as ClientReview;
            subReviews.push(sanitizePublicReview({ ...r, id: r?.id || d.id }));
          });
        }

        const safeConfig = sanitizePublicConfig(
          {
            ...pubData.config,
            id: resolvedBizId,
            currency: resolvedCurrency,
            services: baseServices,
            reviews: normalizeAndMergeReviews(resolvedBizId, pubData.config?.reviews, subReviews),
            updatedAt: resolvedUpdatedAt
          },
          resolvedBizId
        );

        return {
          businessId: resolvedBizId,
          firestoreDocId: targetBizId,
          config: safeConfig,
          services: safeConfig.services,
          appointments: sanitizedAppointments,
          pets: [],
          updatedAt: resolvedUpdatedAt
        };
      }

      // Legacy / Owner root document hydration path
      if (!cachedBizSnap) {
        try {
          const directSnap = await getDocFresh(doc(db, 'businesses', targetBizId), forceFresh);
          if (directSnap.exists()) {
            cachedBizSnap = directSnap;
          } else {
            const byBizId = await getDocsFresh(
              query(collection(db, 'businesses'), where('businessId', '==', targetBizId), limit(3)),
              forceFresh
            );
            if (!byBizId.empty) {
              const best = pickNewestDoc(byBizId.docs);
              targetBizId = best.id;
              cachedBizSnap = best;
            }
          }
        } catch (err) {
          recordReadFailure(err);
        }
      }

      if (!cachedBizSnap || !cachedBizSnap.exists()) {
        return null;
      }

      const b = cachedBizSnap.data() as FirestoreBusinessData;
      const resolvedBizId = b.businessId || b.config?.id || targetBizId;
      const resolvedCurrency = b.config?.currency || b.currency || 'USD';
      const resolvedUpdatedAt = b.config?.updatedAt || b.updatedAt;

      if (summaryOnly) {
        const rootServices = (Array.isArray(b.config?.services) && b.config.services.length > 0
          ? b.config.services
          : Array.isArray(b.services)
          ? b.services
          : []
        ).filter((s) => s && s.id && s.active !== false);

        const rawSummaryConfig: SalonConfig = {
          ...b.config,
          id: resolvedBizId,
          currency: resolvedCurrency,
          services: rootServices,
          reviews: normalizeAndMergeReviews(resolvedBizId, b.config?.reviews),
          updatedAt: resolvedUpdatedAt
        };

        return {
          businessId: resolvedBizId,
          firestoreDocId: targetBizId,
          config: publicOnly ? sanitizePublicConfig(rawSummaryConfig, resolvedBizId) : rawSummaryConfig,
          services: rootServices,
          appointments: [],
          pets: [],
          updatedAt: resolvedUpdatedAt
        };
      }

      // Public fallback for unmigrated legacy accounts: skip pets & sales completely, sanitize PII
      if (publicOnly) {
        const [subServicesRes, subAptsRes, subReviewsRes] = await Promise.allSettled([
          getDocsFresh(collection(db, 'businesses', targetBizId, 'services'), forceFresh),
          getDocsFresh(query(collection(db, 'businesses', targetBizId, 'appointments'), limit(120)), forceFresh),
          getDocsFresh(query(collection(db, 'businesses', targetBizId, 'reviews'), limit(50)), forceFresh)
        ]);

        let rawServices: SalonService[] = [];
        if (subServicesRes.status === 'fulfilled' && !subServicesRes.value.empty) {
          subServicesRes.value.forEach((d) => rawServices.push(d.data() as SalonService));
        }
        const rootServices = Array.isArray(b.config?.services) && b.config.services.length > 0
          ? b.config.services
          : (Array.isArray(b.services) ? b.services : []);
        if (rawServices.length === 0) rawServices = rootServices;

        const svcMap = new Map<string, SalonService>();
        for (const svc of [...rawServices, ...rootServices]) {
          if (svc && svc.id && svc.active !== false && !svcMap.has(svc.id)) {
            svcMap.set(svc.id, {
              ...svc,
              imageUrl: svc.imageUrl?.trim() || undefined,
              galleryUrls: Array.isArray(svc.galleryUrls) ? svc.galleryUrls.filter(Boolean).slice(0, 4) : undefined
            });
          }
        }
        const services = Array.from(svcMap.values());

        const subApts: Appointment[] = [];
        if (subAptsRes.status === 'fulfilled' && !subAptsRes.value.empty) {
          subAptsRes.value.forEach((d) => {
            const apt = d.data() as Appointment;
            if (apt?.id) subApts.push(apt);
          });
        }
        const appointments = mergeAppointments(b.appointments || [], subApts).map((a) =>
          sanitizePublicAppointment(a, resolvedBizId)
        );

        const subReviews: ClientReview[] = [];
        if (subReviewsRes.status === 'fulfilled' && !subReviewsRes.value.empty) {
          subReviewsRes.value.forEach((d) => {
            const r = d.data() as ClientReview;
            subReviews.push(sanitizePublicReview({ ...r, id: r?.id || d.id }));
          });
        }

        const safeConfig = sanitizePublicConfig(
          {
            ...b.config,
            id: resolvedBizId,
            currency: resolvedCurrency,
            services,
            reviews: normalizeAndMergeReviews(resolvedBizId, b.config?.reviews, subReviews),
            updatedAt: resolvedUpdatedAt
          },
          resolvedBizId
        );

        return {
          businessId: resolvedBizId,
          firestoreDocId: targetBizId,
          config: safeConfig,
          services,
          appointments,
          pets: [],
          updatedAt: resolvedUpdatedAt
        };
      }

      // Full owner hydration path
      const [subServicesRes, subAptsRes, subPetsRes, subReviewsRes] = await Promise.allSettled([
        getDocsFresh(collection(db, 'businesses', targetBizId, 'services'), forceFresh),
        getDocsFresh(collection(db, 'businesses', targetBizId, 'appointments'), forceFresh),
        getDocsFresh(collection(db, 'businesses', targetBizId, 'pets'), forceFresh),
        getDocsFresh(collection(db, 'businesses', targetBizId, 'reviews'), forceFresh)
      ]);

      let rawServices: SalonService[] = [];
      if (subServicesRes.status === 'fulfilled' && !subServicesRes.value.empty) {
        const subList: SalonService[] = [];
        subServicesRes.value.forEach((d) => {
          subList.push(d.data() as SalonService);
        });
        if (subList.length > 0) {
          rawServices = subList;
        }
      }

      const rootServices = Array.isArray(b.config?.services) && b.config.services.length > 0
        ? b.config.services
        : (Array.isArray(b.services) ? b.services : []);

      if (rawServices.length === 0) {
        rawServices = rootServices;
      } else if (rootServices.length > 0) {
        const subMap = new Map(rawServices.map((s) => [s.id, s]));
        for (const rSvc of rootServices) {
          if (!subMap.has(rSvc.id)) {
            rawServices.push(rSvc);
          } else {
            const existing = subMap.get(rSvc.id)!;
            if (!existing.imageUrl && rSvc.imageUrl) existing.imageUrl = rSvc.imageUrl;
            if ((!existing.galleryUrls || existing.galleryUrls.length === 0) && rSvc.galleryUrls) {
              existing.galleryUrls = rSvc.galleryUrls;
            }
          }
        }
      }

      const svcMap = new Map<string, SalonService>();
      for (const svc of rawServices) {
        if (svc && svc.id && svc.active !== false) {
          svcMap.set(svc.id, {
            ...svc,
            imageUrl: svc.imageUrl?.trim() || undefined,
            galleryUrls: Array.isArray(svc.galleryUrls) ? svc.galleryUrls.filter(Boolean).slice(0, 4) : undefined
          });
        }
      }
      const services: SalonService[] = Array.from(svcMap.values());

      let appointments = b.appointments || [];
      if (subAptsRes.status === 'fulfilled' && !subAptsRes.value.empty) {
        const aptsMap = new Map<string, Appointment>();
        for (const a of appointments) {
          if (a?.id) aptsMap.set(a.id, a);
        }
        subAptsRes.value.forEach((d) => {
          const apt = d.data() as Appointment;
          if (apt?.id) aptsMap.set(apt.id, apt);
        });
        appointments = Array.from(aptsMap.values());
        appointments.sort((x, y) => (y.createdAt || y.id || '').localeCompare(x.createdAt || x.id || ''));
      }

      let pets = b.pets || [];
      if (subPetsRes.status === 'fulfilled' && !subPetsRes.value.empty) {
        const petsMap = new Map<string, Pet>();
        for (const p of pets) {
          if (p?.id) petsMap.set(p.id, p);
        }
        subPetsRes.value.forEach((d) => {
          const p = d.data() as Pet;
          if (p?.id) petsMap.set(p.id, p);
        });
        pets = Array.from(petsMap.values());
      }

      const subReviews: ClientReview[] = [];
      if (subReviewsRes.status === 'fulfilled' && !subReviewsRes.value.empty) {
        subReviewsRes.value.forEach((d) => {
          subReviews.push({ ...(d.data() as ClientReview), id: (d.data() as ClientReview)?.id || d.id });
        });
      }

      const extraReviews: ClientReview[] = [];
      if (resolvedBizId && resolvedBizId !== targetBizId) {
        try {
          const altRevSnap = await getDocsFresh(collection(db, 'businesses', resolvedBizId, 'reviews'), forceFresh);
          altRevSnap.forEach((d) => {
            extraReviews.push({ ...(d.data() as ClientReview), id: (d.data() as ClientReview)?.id || d.id });
          });
        } catch (err) {
          recordReadFailure(err);
        }
      }

      const reviews = normalizeAndMergeReviews(resolvedBizId, b.config?.reviews, subReviews, extraReviews);

      const config: SalonConfig = {
        ...b.config,
        id: resolvedBizId,
        currency: resolvedCurrency,
        services,
        reviews,
        updatedAt: resolvedUpdatedAt
      };

      return {
        businessId: resolvedBizId,
        firestoreDocId: targetBizId,
        config,
        services,
        appointments,
        pets,
        updatedAt: resolvedUpdatedAt
      };
    } catch (err) {
      recordReadFailure(err);
      console.warn('[FIRESTORE RESOLUTION WARN]', err);
      return null;
    }
  };

  try {
    const timeoutPromise = new Promise<null>((resolve) => setTimeout(() => resolve(null), 6500));
    return await Promise.race([performLookup(), timeoutPromise]);
  } catch (err) {
    recordReadFailure(err);
    console.warn('[FIRESTORE LOOKUP ERROR]', err);
    return null;
  }
}

/**
 * Persists or updates a single Pet ficha in Firestore (subcollection + parent doc).
 * Should be called only when a pet is attended/completed or created manually as a client.
 */
export async function upsertPetInFirestore(businessId: string, pet: Pet): Promise<boolean> {
  if (!businessId || !pet || !pet.id) return false;
  if (isQuotaExhausted()) return false;
  try {
    const petRef = doc(db, 'businesses', businessId, 'pets', pet.id);
    await setDoc(petRef, cleanFirestoreData(pet), { merge: true });

    try {
      const bizRef = doc(db, 'businesses', businessId);
      const bizSnap = await getDoc(bizRef);
      if (bizSnap.exists()) {
        const existingPets = (bizSnap.data()?.pets as Pet[]) || [];
        const updatedPets = [pet, ...existingPets.filter((p) => p.id !== pet.id)];
        await setDoc(bizRef, cleanFirestoreData({ pets: updatedPets }), { merge: true });
      }
    } catch {}
    return true;
  } catch (err: any) {
    if (err?.code === 'resource-exhausted' || err?.message?.includes('resource-exhausted')) {
      markQuotaExhausted();
    } else {
      console.warn('[FIRESTORE UPSERT PET ERROR]', err);
    }
    return false;
  }
}

/**
 * Fetches latest appointments, pets, and sales directly from Firestore for a business.
 */
export async function fetchAppointmentsAndPetsFromFirestore(
  businessId: string
): Promise<{ appointments: Appointment[]; pets: Pet[]; sales: SaleRecord[] } | null> {
  if (!businessId) return null;
  try {
    const bizRef = doc(db, 'businesses', businessId);
    const [bizSnapRes, subAptsRes, subPetsRes, subSalesRes] = await Promise.allSettled([
      getDocFresh(bizRef),
      getDocsFresh(collection(db, 'businesses', businessId, 'appointments')),
      getDocsFresh(collection(db, 'businesses', businessId, 'pets')),
      getDocsFresh(collection(db, 'businesses', businessId, 'sales'))
    ]);

    const rootData =
      bizSnapRes.status === 'fulfilled' && bizSnapRes.value.exists()
        ? (bizSnapRes.value.data() as FirestoreBusinessData)
        : null;

    const subApts: Appointment[] = [];
    if (subAptsRes.status === 'fulfilled') {
      subAptsRes.value.forEach((d) => {
        const a = d.data() as Appointment;
        if (a) subApts.push({ ...a, id: a.id || d.id });
      });
    }

    const subPets: Pet[] = [];
    if (subPetsRes.status === 'fulfilled') {
      subPetsRes.value.forEach((d) => {
        const p = d.data() as Pet;
        if (p) subPets.push({ ...p, id: p.id || d.id });
      });
    }

    const subSales: SaleRecord[] = [];
    if (subSalesRes.status === 'fulfilled') {
      subSalesRes.value.forEach((d) => {
        const s = d.data() as SaleRecord;
        if (s) subSales.push({ ...s, id: s.id || d.id });
      });
    }

    const appointments = mergeAppointments(rootData?.appointments || [], subApts);

    const petsMap = new Map<string, Pet>();
    for (const p of rootData?.pets || []) if (p?.id) petsMap.set(p.id, p);
    for (const p of subPets) if (p?.id) petsMap.set(p.id, p);

    const salesMap = new Map<string, SaleRecord>();
    for (const s of ((rootData as any)?.sales as SaleRecord[]) || []) if (s?.id) salesMap.set(s.id, s);
    for (const s of subSales) if (s?.id) salesMap.set(s.id, s);

    return {
      appointments,
      pets: Array.from(petsMap.values()),
      sales: Array.from(salesMap.values()).sort((a, b) =>
        (b.createdAt || '').localeCompare(a.createdAt || '')
      )
    };
  } catch (err) {
    console.warn('[FIRESTORE POLL APPOINTMENTS ERROR]', err);
    return null;
  }
}

export interface FirestoreAppointmentResult {
  success: boolean;
  code?: 'DAILY_QUOTA_FULL' | 'SLOT_FULL' | 'CLOSED_DAY' | 'OUTSIDE_HOURS' | 'ERROR';
  limit?: number;
  occupied?: number;
  remaining?: number;
}

/**
 * Adds an appointment to Firestore with atomic daily-quota concurrency control when
 * useSpecificTimeBooking === false, using a Firestore transaction over dailyQuotas/{YYYY-MM-DD}.
 * IMPORTANT (Etapa 6): Does NOT prematurely create a client Pet or fabricated lastVisit for
 * pending, confirmed, or cancelled bookings. Only materializes a Pet record when the appointment
 * is actively in service ('en_salon' / 'por_retirar') or 'completado'.
 */
export async function addAppointmentToFirestoreWithResult(
  businessId: string,
  appointment: Appointment,
  petData?: Partial<Pet>
): Promise<FirestoreAppointmentResult> {
  if (isQuotaExhausted()) return { success: false, code: 'ERROR' };
  try {
    const now = new Date().toISOString();
    const dateKey = toCalendarDateKey(appointment.date) || now.split('T')[0];

    const aptRef = doc(db, 'businesses', businessId, 'appointments', appointment.id);
    const bizRef = doc(db, 'businesses', businessId);
    const quotaRef = doc(db, 'businesses', businessId, 'dailyQuotas', dateKey);

    const appointmentPayload: Appointment = {
      ...appointment,
      businessId,
      petSnapshot: petData || appointment.petSnapshot,
      createdAt: appointment.createdAt || now,
      updatedAt: now
    };

    const shouldCreatePetFicha = isAppointmentActiveServiceOrCompleted(
      appointmentPayload.status,
      appointmentPayload.statusLabel
    );
    const materializedPet: Pet | null = shouldCreatePetFicha
      ? materializePetFromAppointment(appointmentPayload, undefined, petData)
      : null;

    // Seed baseline active appointments on dateKey outside transaction
    let seededActiveCount = 0;
    const seededActiveAptsOnDate: Appointment[] = [];
    try {
      const subSnap = await getDocsFresh(collection(db, 'businesses', businessId, 'appointments'));
      const seen = new Set<string>();
      subSnap.forEach((d) => {
        const a = d.data() as Appointment;
        if (!a || !isAppointmentConsumingQuota(a)) return;
        const aKey = toCalendarDateKey(a.date);
        if (aKey === dateKey || (!aKey && isDateMatching(a.date, appointment.date))) {
          const aid = a.id || d.id;
          if (!seen.has(aid)) {
            seen.add(aid);
            seededActiveCount++;
            seededActiveAptsOnDate.push({ ...a, id: aid });
          }
        }
      });
    } catch {}

    const txOutcome = await runTransaction(db, async (tx) => {
      const pubOccRef = doc(db, 'publicBusinesses', businessId, 'occupancy', dateKey);
      const bizSnap = await tx.get(bizRef);
      const aptSnap = await tx.get(aptRef);
      const quotaSnap = await tx.get(quotaRef);
      const pubOccSnap = await tx.get(pubOccRef);

      const bizData = bizSnap.exists() ? (bizSnap.data() as FirestoreBusinessData) : null;
      const bizConfig = bizData?.config;
      const isDailyMode = bizConfig ? !isSpecificTimeBookingEnabled(bizConfig) : appointment.bookingMode === 'daily_quota';
      const consumesSpot = isAppointmentConsumingQuota(appointmentPayload);
      const alreadyExisted = aptSnap.exists();
      const prevConsumed = alreadyExisted ? isAppointmentConsumingQuota(aptSnap.data() as Appointment) : false;

      if (isDailyMode && consumesSpot && (!alreadyExisted || !prevConsumed)) {
        const limit = getDailyQuotaLimitForDate(bizConfig, appointment.date || dateKey);
        if (limit <= 0) {
          return {
            aborted: true as const,
            code: 'CLOSED_DAY' as const,
            limit: 0,
            occupied: 0,
            remaining: 0
          };
        }

        // Compute fallback from parent doc / occupancy doc if dailyQuotas doc doesn't exist yet
        let baselineCount = seededActiveCount;
        if (bizData && Array.isArray(bizData.appointments)) {
          const parentCount = bizData.appointments.filter((a) => {
            if (!isAppointmentConsumingQuota(a)) return false;
            const aKey = toCalendarDateKey(a.date);
            return aKey === dateKey || (!aKey && isDateMatching(a.date, appointment.date));
          }).length;
          baselineCount = Math.max(baselineCount, parentCount);
        }
        if (pubOccSnap.exists()) {
          baselineCount = Math.max(baselineCount, Number(pubOccSnap.data()?.count ?? 0));
        }

        const currentCount = quotaSnap.exists()
          ? Math.max(0, Number(quotaSnap.data()?.count ?? 0))
          : baselineCount;

        if (currentCount >= limit) {
          return {
            aborted: true as const,
            code: 'DAILY_QUOTA_FULL' as const,
            limit,
            occupied: currentCount,
            remaining: 0
          };
        }

        tx.set(
          quotaRef,
          cleanFirestoreData({
            dateKey,
            count: currentCount + 1,
            updatedAt: now
          }),
          { merge: true }
        );
      } else if (!isDailyMode && consumesSpot && (!alreadyExisted || !prevConsumed) && (appointmentPayload.time || '').trim()) {
        const capacityLimit = getSlotBookingCapacity(bizConfig);
        const startMins = parseTimeToMinutes(appointmentPayload.time);
        const durationMin = getAppointmentDurationMinutes(appointmentPayload, bizConfig);

        const combinedMap = new Map<string, Partial<Appointment>>();
        for (const a of seededActiveAptsOnDate) {
          if (a?.id) combinedMap.set(a.id, a);
        }
        if (pubOccSnap.exists()) {
          const slotsList = (pubOccSnap.data()?.slots as PublicSlotSummary[]) || [];
          for (const s of slotsList) {
            if (s?.id) combinedMap.set(s.id, s as unknown as Partial<Appointment>);
          }
        }
        if (bizData && Array.isArray(bizData.appointments)) {
          for (const a of bizData.appointments) {
            if (a?.id) combinedMap.set(a.id, a);
          }
        }

        if (bizConfig) {
          const hoursCheck = validateCustomAppointmentTime({
            config: bizConfig,
            selectedDate: appointmentPayload.date || dateKey,
            timeStr: appointmentPayload.time,
            serviceDurationMin: durationMin,
            existingAppointments: Array.from(combinedMap.values()) as Appointment[],
            excludeAppointmentId: appointmentPayload.id
          });
          if (!hoursCheck.isValid) {
            if (hoursCheck.isClosedDay) {
              return {
                aborted: true as const,
                code: 'CLOSED_DAY' as const,
                limit: 0,
                occupied: 0,
                remaining: 0
              };
            }
            if (hoursCheck.isOutsideHours) {
              return {
                aborted: true as const,
                code: 'OUTSIDE_HOURS' as const,
                limit: 0,
                occupied: 0,
                remaining: 0
              };
            }
          }
        }

        const { overlappingCount } = countOverlappingAppointmentsForSlot({
          config: bizConfig,
          targetDate: appointmentPayload.date || dateKey,
          startMins,
          durationMin,
          existingAppointments: Array.from(combinedMap.values()),
          excludeAppointmentId: appointmentPayload.id
        });

        if (overlappingCount >= capacityLimit) {
          return {
            aborted: true as const,
            code: 'SLOT_FULL' as const,
            limit: capacityLimit,
            occupied: overlappingCount,
            remaining: 0
          };
        }
      }

      tx.set(aptRef, cleanFirestoreData(appointmentPayload), { merge: true });

      // Maintain public non-PII occupancy summary for public booking slot/quota availability
      const existingOccSlots: PublicSlotSummary[] = pubOccSnap.exists()
        ? ((pubOccSnap.data()?.slots as PublicSlotSummary[]) || [])
        : [];
      const nextSlot = toPublicSlotSummary(appointmentPayload, businessId);
      const occMap = new Map<string, PublicSlotSummary>();
      for (const s of existingOccSlots) {
        if (s?.id) occMap.set(s.id, s);
      }
      occMap.set(nextSlot.id, nextSlot);
      const mergedOccSlots = Array.from(occMap.values());
      const activeOccCount = mergedOccSlots.filter((s) => isAppointmentConsumingQuota(s)).length;

      tx.set(
        pubOccRef,
        cleanFirestoreData({
          dateKey,
          count: activeOccCount,
          slots: mergedOccSlots,
          updatedAt: now
        }),
        { merge: true }
      );

      if (materializedPet) {
        const petRef = doc(db, 'businesses', businessId, 'pets', materializedPet.id);
        tx.set(petRef, cleanFirestoreData(materializedPet), { merge: true });
      }

      if (bizSnap.exists() && bizData) {
        const existingApts = (bizData.appointments as Appointment[]) || [];
        const updatedApts = mergeAppointments(existingApts, [appointmentPayload]);

        const patchPayload: Record<string, any> = {
          appointments: updatedApts,
          updatedAt: now
        };

        if (materializedPet) {
          const existingPets = (bizData.pets as Pet[]) || [];
          patchPayload.pets = [
            materializedPet,
            ...existingPets.filter((p) => p.id !== materializedPet.id)
          ];
        }

        tx.set(bizRef, cleanFirestoreData(patchPayload), { merge: true });
      }

      return { aborted: false as const };
    });

    if (txOutcome.aborted) {
      return {
        success: false,
        code: txOutcome.code,
        limit: txOutcome.limit,
        occupied: txOutcome.occupied,
        remaining: txOutcome.remaining
      };
    }

    console.log(`[FIRESTORE BOOKING SAVED] Appointment "${appointment.id}" (${appointment.status}) for "${appointment.petName}" stored.`);
    return { success: true };
  } catch (err: any) {
    if (err?.code === 'resource-exhausted' || err?.message?.includes('resource-exhausted')) {
      markQuotaExhausted();
    } else {
      console.error('[FIRESTORE APPOINTMENT SAVE ERROR]', err);
    }
    return { success: false, code: 'ERROR' };
  }
}

export async function addAppointmentToFirestore(
  businessId: string,
  appointment: Appointment,
  petData?: Partial<Pet>
): Promise<boolean> {
  const res = await addAppointmentToFirestoreWithResult(businessId, appointment, petData);
  return res.success;
}

/**
 * Executes addAppointmentToFirestoreWithResult with a safety timeout.
 */
export async function addAppointmentToFirestoreResultWithTimeout(
  businessId: string,
  appointment: Appointment,
  petData?: Partial<Pet>,
  timeoutMs: number = 4500
): Promise<FirestoreAppointmentResult> {
  let timer: any;
  const timeoutPromise = new Promise<FirestoreAppointmentResult>((resolve) => {
    timer = setTimeout(() => {
      console.warn(`[FIRESTORE TIMEOUT] addAppointmentToFirestore exceeded ${timeoutMs}ms, resolving safety fallback.`);
      resolve({ success: false, code: 'ERROR' });
    }, timeoutMs);
  });

  try {
    const res = await Promise.race([
      addAppointmentToFirestoreWithResult(businessId, appointment, petData),
      timeoutPromise
    ]);
    clearTimeout(timer);
    return res;
  } catch {
    clearTimeout(timer);
    return { success: false, code: 'ERROR' };
  }
}

export async function addAppointmentToFirestoreWithTimeout(
  businessId: string,
  appointment: Appointment,
  petData?: Partial<Pet>,
  timeoutMs: number = 3500
): Promise<boolean> {
  const res = await addAppointmentToFirestoreResultWithTimeout(businessId, appointment, petData, timeoutMs);
  return res.success;
}

/**
 * Real-time listener for incoming public appointments.
 * Fires whenever a new appointment is booked anywhere (e.g. from the public link on a customer's phone).
 */
export function subscribeToBusinessAppointments(
  businessId: string,
  onUpdate: (appointments: Appointment[]) => void
): () => void {
  if (!businessId) return () => {};

  try {
    const q = collection(db, 'businesses', businessId, 'appointments');
    return onSnapshot(
      q,
      (snapshot) => {
        const list: Appointment[] = [];
        snapshot.forEach((d) => {
          list.push(d.data() as Appointment);
        });
        // Sort newest first
        list.sort((a, b) => (b.createdAt || b.id || '').localeCompare(a.createdAt || a.id || ''));
        onUpdate(list);
      },
      (err) => {
        console.warn('[FIRESTORE APPOINTMENTS LISTENER ERROR]', err);
      }
    );
  } catch (err) {
    console.warn('[FIRESTORE SUBSCRIBE ERROR]', err);
    return () => {};
  }
}

/**
 * Real-time listener for incoming pets created by online bookings.
 */
export function subscribeToBusinessPets(
  businessId: string,
  onUpdate: (pets: Pet[]) => void
): () => void {
  if (!businessId) return () => {};

  try {
    const q = collection(db, 'businesses', businessId, 'pets');
    return onSnapshot(
      q,
      (snapshot) => {
        const list: Pet[] = [];
        snapshot.forEach((d) => {
          list.push(d.data() as Pet);
        });
        onUpdate(list);
      },
      (err) => {
        console.warn('[FIRESTORE PETS LISTENER ERROR]', err);
      }
    );
  } catch (err) {
    console.warn('[FIRESTORE SUBSCRIBE PETS ERROR]', err);
    return () => {};
  }
}

/**
 * Real-time listener for business config updates (booking mode, daily quotas, general hours, location, services).
 */
export function subscribeToBusinessConfig(
  businessId: string,
  onUpdate: (config: SalonConfig, updatedAt?: string) => void
): () => void {
  if (!businessId) return () => {};
  const path = `businesses/${businessId}`;
  try {
    const bizRef = doc(db, 'businesses', businessId);
    return onSnapshot(
      bizRef,
      (snapshot) => {
        if (!snapshot.exists()) return;
        const data = snapshot.data() as FirestoreBusinessData;
        if (!data?.config) return;
        const resolvedId = data.businessId || data.config.id || businessId;
        const resolvedUpdatedAt = data.config.updatedAt || data.updatedAt;
        onUpdate(
          {
            ...data.config,
            id: resolvedId,
            currency: data.config.currency || data.currency || 'USD',
            updatedAt: resolvedUpdatedAt
          },
          resolvedUpdatedAt
        );
      },
      (err) => {
        const quotaKind = classifyQuotaError(err);
        if (quotaKind === 'read' || quotaKind === 'unknown') {
          markReadQuotaExhausted();
        }
        logFirestoreError(err, OperationType.GET, path);
      }
    );
  } catch (err) {
    console.warn('[FIRESTORE SUBSCRIBE CONFIG ERROR]', err);
    return () => {};
  }
}

/**
 * Real-time listener for sanitized public business configuration on /publicBusinesses/{businessId}.
 */
export function subscribeToPublicBusinessConfig(
  businessId: string,
  onUpdate: (config: SalonConfig, updatedAt?: string) => void
): () => void {
  if (!businessId) return () => {};
  const path = `publicBusinesses/${businessId}`;
  try {
    const pubRef = doc(db, 'publicBusinesses', businessId);
    return onSnapshot(
      pubRef,
      (snapshot) => {
        if (!snapshot.exists()) return;
        const data = snapshot.data() as PublicBusinessDoc;
        if (!data?.config) return;
        const resolvedId = data.businessId || data.config.id || businessId;
        const resolvedUpdatedAt = data.config.updatedAt || data.updatedAt;
        onUpdate(
          sanitizePublicConfig(
            {
              ...data.config,
              id: resolvedId,
              currency: data.config.currency || data.currency || 'USD',
              updatedAt: resolvedUpdatedAt
            },
            resolvedId
          ),
          resolvedUpdatedAt
        );
      },
      (err) => {
        const quotaKind = classifyQuotaError(err);
        if (quotaKind === 'read' || quotaKind === 'unknown') {
          markReadQuotaExhausted();
        }
        logFirestoreError(err, OperationType.GET, path);
      }
    );
  } catch (err) {
    console.warn('[FIRESTORE SUBSCRIBE PUBLIC CONFIG ERROR]', err);
    return () => {};
  }
}

/**
 * Real-time listener for non-PII public occupancy slots on /publicBusinesses/{businessId}/occupancy.
 */
export function subscribeToPublicOccupancy(
  businessId: string,
  onUpdate: (appointments: Appointment[]) => void
): () => void {
  if (!businessId) return () => {};
  try {
    const occCol = collection(db, 'publicBusinesses', businessId, 'occupancy');
    return onSnapshot(
      occCol,
      (snapshot) => {
        const list: Appointment[] = [];
        snapshot.forEach((d) => {
          const occ = d.data() as PublicOccupancyDoc;
          for (const slot of occ?.slots || []) {
            if (slot?.id) {
              list.push(sanitizePublicAppointment(slot as any, businessId));
            }
          }
        });
        onUpdate(list);
      },
      (err) => {
        console.warn('[FIRESTORE PUBLIC OCCUPANCY LISTENER WARN]', err);
      }
    );
  } catch (err) {
    console.warn('[FIRESTORE SUBSCRIBE PUBLIC OCCUPANCY ERROR]', err);
    return () => {};
  }
}

/**
 * Updates an appointment in Firestore (both subcollection and parent doc) and syncs public occupancy.
 */
export async function updateAppointmentInFirestore(
  businessId: string,
  appointmentId: string,
  patch: Partial<Appointment>
): Promise<boolean> {
  if (!businessId || !appointmentId) return false;
  if (isQuotaExhausted()) return false;
  try {
    const now = new Date().toISOString();
    const fullPatch = { ...patch, id: appointmentId, businessId, updatedAt: now };
    const aptRef = doc(db, 'businesses', businessId, 'appointments', appointmentId);
    const bizRef = doc(db, 'businesses', businessId);

    await runTransaction(db, async (tx) => {
      const aptSnap = await tx.get(aptRef);
      const bizSnap = await tx.get(bizRef);
      const prevApt = aptSnap.exists() ? (aptSnap.data() as Appointment) : null;
      const mergedApt: Partial<Appointment> = { ...(prevApt || {}), ...fullPatch };
      const dateKey = toCalendarDateKey(mergedApt.date);

      const prevDateKey = prevApt ? toCalendarDateKey(prevApt.date) : null;
      const movedDate = Boolean(prevDateKey && dateKey && prevDateKey !== dateKey);

      let quotaSnap: DocumentSnapshot<DocumentData> | null = null;
      let pubOccSnap: DocumentSnapshot<DocumentData> | null = null;
      let prevPubOccSnap: DocumentSnapshot<DocumentData> | null = null;
      const quotaRef = dateKey ? doc(db, 'businesses', businessId, 'dailyQuotas', dateKey) : null;
      const pubOccRef = dateKey ? doc(db, 'publicBusinesses', businessId, 'occupancy', dateKey) : null;
      const prevPubOccRef = movedDate && prevDateKey ? doc(db, 'publicBusinesses', businessId, 'occupancy', prevDateKey) : null;

      if (quotaRef && (patch.status !== undefined || patch.statusLabel !== undefined)) {
        quotaSnap = await tx.get(quotaRef);
      }
      if (pubOccRef) {
        pubOccSnap = await tx.get(pubOccRef);
      }
      if (prevPubOccRef) {
        prevPubOccSnap = await tx.get(prevPubOccRef);
      }

      if (dateKey && quotaRef && (patch.status !== undefined || patch.statusLabel !== undefined)) {
        const wasConsuming = prevApt ? isAppointmentConsumingQuota(prevApt) : true;
        const nowConsuming = isAppointmentConsumingQuota(mergedApt);
        if (wasConsuming !== nowConsuming && quotaSnap && quotaSnap.exists()) {
          const currentCount = Math.max(0, Number(quotaSnap.data()?.count ?? 0));
          const nextCount = nowConsuming ? currentCount + 1 : Math.max(0, currentCount - 1);
          tx.set(quotaRef, cleanFirestoreData({ dateKey, count: nextCount, updatedAt: now }), { merge: true });
        }
      }

      if (movedDate && prevPubOccRef && prevPubOccSnap && prevPubOccSnap.exists() && prevDateKey) {
        const prevSlots: PublicSlotSummary[] = (prevPubOccSnap.data()?.slots as PublicSlotSummary[]) || [];
        const remainingPrevSlots = prevSlots.filter((s) => s?.id !== appointmentId);
        const remainingPrevCount = remainingPrevSlots.filter((s) => isAppointmentConsumingQuota(s)).length;
        tx.set(
          prevPubOccRef,
          cleanFirestoreData({
            dateKey: prevDateKey,
            count: remainingPrevCount,
            slots: remainingPrevSlots,
            updatedAt: now
          }),
          { merge: true }
        );
      }

      if (dateKey && pubOccRef) {
        const existingSlots: PublicSlotSummary[] = pubOccSnap && pubOccSnap.exists()
          ? ((pubOccSnap.data()?.slots as PublicSlotSummary[]) || [])
          : [];
        const updatedSlot = toPublicSlotSummary(mergedApt as Appointment, businessId);
        const occMap = new Map<string, PublicSlotSummary>();
        for (const s of existingSlots) {
          if (s?.id) occMap.set(s.id, s);
        }
        occMap.set(updatedSlot.id, updatedSlot);
        const mergedOccSlots = Array.from(occMap.values());
        const activeOccCount = mergedOccSlots.filter((s) => isAppointmentConsumingQuota(s)).length;
        tx.set(
          pubOccRef,
          cleanFirestoreData({
            dateKey,
            count: activeOccCount,
            slots: mergedOccSlots,
            updatedAt: now
          }),
          { merge: true }
        );
      }

      tx.set(aptRef, cleanFirestoreData(fullPatch), { merge: true });

      if (bizSnap.exists()) {
        const existingApts: Appointment[] = bizSnap.data()?.appointments || [];
        const found = existingApts.some((a) => a.id === appointmentId);
        const updatedApts = found
          ? existingApts.map((a) => (a.id === appointmentId ? { ...a, ...fullPatch } : a))
          : [{ ...fullPatch } as Appointment, ...existingApts];
        tx.set(bizRef, cleanFirestoreData({ appointments: updatedApts, updatedAt: now }), { merge: true });
      }
    });
    return true;
  } catch (err: any) {
    if (err?.code === 'resource-exhausted' || err?.message?.includes('resource-exhausted')) {
      markQuotaExhausted();
    } else {
      console.warn('[FIRESTORE APPOINTMENT UPDATE ERROR]', err);
    }
    return false;
  }
}

export interface FirestoreReviewSaveResult {
  success: boolean;
  errorCode?: string;
  errorMessage?: string;
}

/**
 * Persists a new client review atomically in Firestore under
 * businesses/{targetDocId}/reviews/{reviewId}.
 * Does NOT perform extra server reads or rewrite the entire parent business config blob,
 * preventing legacy missing-businessId permission errors, 1MB doc bloat, and read-quota failures.
 */
export async function addReviewToFirestore(
  businessId: string,
  review: ClientReview,
  firestoreDocId?: string,
  language?: AppLanguage
): Promise<FirestoreReviewSaveResult> {
  const cleanBizId = String(businessId || '').trim();
  const targetDocId = String(firestoreDocId || cleanBizId).trim();
  const tReview = getTranslations(resolveAppLanguage(language)).publicReview;

  if (!cleanBizId || !targetDocId || !review) {
    return {
      success: false,
      errorCode: 'invalid-argument',
      errorMessage: tReview.errSaveFailed
    };
  }

  if (isQuotaExhausted()) {
    return {
      success: false,
      errorCode: 'resource-exhausted',
      errorMessage: tReview.errSaveFailed
    };
  }

  const parsedStars = Number(review.stars);
  const trimmedName = String(review.clientName || '').trim().slice(0, 120);
  if (!trimmedName || !Number.isFinite(parsedStars) || parsedStars < 1 || parsedStars > 5) {
    return {
      success: false,
      errorCode: 'invalid-argument',
      errorMessage: tReview.errMissingStars
    };
  }

  const now = new Date().toISOString();
  const rawReviewId = String(
    review.id || `rev_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`
  )
    .trim()
    .replace(/[^a-zA-Z0-9_#.\-]/g, '_')
    .slice(0, 128);

  const cleanReview: Record<string, any> = {
    id: rawReviewId,
    businessId: cleanBizId,
    clientName: trimmedName,
    stars: Math.round(parsedStars * 10) / 10,
    comment: review.comment ? String(review.comment).trim().slice(0, 2000) : '',
    date: review.date ? String(review.date).slice(0, 80) : now.split('T')[0],
    createdAt: review.createdAt ? String(review.createdAt).slice(0, 64) : now,
    verified: review.verified !== false
  };

  if (review.petName) cleanReview.petName = String(review.petName).trim().slice(0, 120);
  if (review.serviceName) cleanReview.serviceName = String(review.serviceName).trim().slice(0, 160);
  if (review.tutorPhone) cleanReview.tutorPhone = String(review.tutorPhone).trim().slice(0, 40);

  const reviewPath = `businesses/${targetDocId}/reviews/${rawReviewId}`;
  const revRef = doc(db, 'businesses', targetDocId, 'reviews', rawReviewId);

  try {
    const writePromise = setDoc(revRef, cleanFirestoreData(cleanReview), { merge: true }).then(() => ({
      success: true as const
    }));

    const timeoutPromise = new Promise<FirestoreReviewSaveResult>((resolve) => {
      setTimeout(() => {
        resolve({
          success: false,
          errorCode: 'timeout',
          errorMessage: tReview.errConnectionFailed
        });
      }, 6500);
    });

    const outcome = await Promise.race([writePromise, timeoutPromise]);
    if (outcome.success) {
      console.log(
        `[FIRESTORE REVIEW SUCCESS] Review "${rawReviewId}" saved at ${reviewPath} for business ${cleanBizId}`
      );
    }
    return outcome;
  } catch (err: any) {
    const info = logFirestoreError(err, OperationType.WRITE, reviewPath);
    const quotaKind = classifyQuotaError(err);
    if (quotaKind === 'write' || quotaKind === 'unknown') {
      markQuotaExhausted();
      return {
        success: false,
        errorCode: 'resource-exhausted',
        errorMessage: tReview.errSaveFailed
      };
    }
    return {
      success: false,
      errorCode: info.code || err?.code || 'unknown',
      errorMessage: tReview.errSaveFailed
    };
  }
}

/**
 * Subscribes to reviews in real-time from Firestore.
 */
export function subscribeToBusinessReviews(
  businessId: string,
  onUpdate: (reviews: ClientReview[]) => void
): () => void {
  if (!businessId) return () => {};

  const path = `businesses/${businessId}/reviews`;
  try {
    const q = collection(db, 'businesses', businessId, 'reviews');
    return onSnapshot(
      q,
      (snapshot) => {
        const rawList: ClientReview[] = [];
        snapshot.forEach((d) => {
          const data = d.data() as ClientReview;
          rawList.push({ ...data, id: data?.id || d.id, businessId });
        });
        onUpdate(normalizeAndMergeReviews(businessId, rawList));
      },
      (err) => {
        const quotaKind = classifyQuotaError(err);
        if (quotaKind === 'read' || quotaKind === 'unknown') {
          markReadQuotaExhausted();
        }
        logFirestoreError(err, OperationType.LIST, path);
      }
    );
  } catch (err) {
    console.warn('[FIRESTORE SUBSCRIBE REVIEWS ERROR]', err);
    return () => {};
  }
}

/**
 * Updates a review request state (e.g. 'pendiente', 'iniciada', 'calificado')
 */
export async function updateReviewRequestStateInFirestore(
  businessId: string,
  requestId: string,
  state: ReviewRequestState
): Promise<boolean> {
  if (!businessId || !requestId) return false;
  if (isQuotaExhausted()) return false;
  try {
    const bizRef = doc(db, 'businesses', businessId);
    const bizSnap = await getDoc(bizRef);
    if (bizSnap.exists()) {
      const bizData = bizSnap.data();
      const currentConfig = bizData?.config || {};
      const requests = currentConfig.reviewRequests || {};
      requests[requestId] = {
        state,
        requestedAt: new Date().toISOString()
      };
      await setDoc(
        bizRef,
        cleanFirestoreData({
          config: {
            ...currentConfig,
            reviewRequests: requests
          }
        }),
        { merge: true }
      );
    }
    return true;
  } catch (err: any) {
    if (err?.code === 'resource-exhausted' || err?.message?.includes('resource-exhausted')) {
      markQuotaExhausted();
    } else {
      console.warn('[FIRESTORE REVIEW REQUEST STATE ERROR]', err);
    }
    return false;
  }
}

/**
 * Persists a Sale record in Firestore under businesses/{businessId}/sales/{saleId}
 * and atomically adds it to the parent business document sales array.
 */
export async function recordSaleInFirestore(
  businessId: string,
  sale: SaleRecord
): Promise<boolean> {
  if (!businessId || !sale || !sale.id) return false;
  if (isQuotaExhausted()) return false;
  try {
    const saleRef = doc(db, 'businesses', businessId, 'sales', sale.id);
    await setDoc(saleRef, cleanFirestoreData(sale), { merge: true });

    // Also update parent business doc
    const bizRef = doc(db, 'businesses', businessId);
    const bizSnap = await getDoc(bizRef);
    if (bizSnap.exists()) {
      const existingSales: SaleRecord[] = bizSnap.data()?.sales || [];
      const updated = existingSales.filter((s) => s.id !== sale.id);
      updated.unshift(sale);
      await setDoc(bizRef, cleanFirestoreData({ sales: updated }), { merge: true });
    }
    return true;
  } catch (err: any) {
    if (err?.code === 'resource-exhausted' || err?.message?.includes('resource-exhausted')) {
      markQuotaExhausted();
    } else {
      console.warn('[FIRESTORE RECORD SALE ERROR]', err);
    }
    return false;
  }
}

/**
 * Subscribes to real-time sales collection for a business.
 */
export function subscribeToBusinessSales(
  businessId: string,
  onUpdate: (sales: SaleRecord[]) => void
): () => void {
  if (!businessId) return () => {};
  try {
    const salesCol = collection(db, 'businesses', businessId, 'sales');
    return onSnapshot(
      salesCol,
      (snapshot) => {
        const list: SaleRecord[] = [];
        snapshot.forEach((d) => {
          list.push({ ...(d.data() as SaleRecord), id: d.id });
        });
        list.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
        onUpdate(list);
      },
      (err) => {
        console.warn('[FIRESTORE SALES LISTENER ERROR]', err);
      }
    );
  } catch (err) {
    console.warn('[FIRESTORE SUBSCRIBE SALES ERROR]', err);
    return () => {};
  }
}

/**
 * Fetches all sales from Firestore for a business.
 */
export async function fetchSalesFromFirestore(businessId: string): Promise<SaleRecord[]> {
  if (!businessId) return [];
  try {
    const salesCol = collection(db, 'businesses', businessId, 'sales');
    const snapshot = await getDocs(salesCol);
    const list: SaleRecord[] = [];
    snapshot.forEach((d) => {
      list.push({ ...(d.data() as SaleRecord), id: d.id });
    });
    list.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
    return list;
  } catch (err) {
    console.warn('[FIRESTORE FETCH SALES ERROR]', err);
    return [];
  }
}


