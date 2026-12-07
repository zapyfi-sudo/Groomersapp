import React, { useState, useEffect, useRef } from 'react';
import { SalonConfig, ClientReview } from '../types';
import {
  fetchBusinessProfileWithStatus,
  submitPublicReview,
  ReviewBusinessSummary,
  PublicLookupFailureReason
} from '../utils/api';
import { getSyncActiveData } from '../utils/saasDb';
import { extractSlugOnly, slugify } from '../utils/slugUtils';
import { HOTLINK_IMAGES } from '../mockData';
import { useTranslation } from '../utils/i18n/I18nContext';
import {
  resolveAppLanguage,
  getTranslations,
  getLocaleForLanguage,
  formatTemplate
} from '../utils/i18n/helpers';

interface PublicReviewPageProps {
  businessIdOrSlug: string;
  onReviewSubmitted?: (review: ClientReview) => void;
}

export const PublicReviewPage: React.FC<PublicReviewPageProps> = ({
  businessIdOrSlug,
  onReviewSubmitted
}) => {
  const { lang } = useTranslation();

  const [config, setConfig] = useState<SalonConfig | null>(null);
  const [businessId, setBusinessId] = useState<string>(businessIdOrSlug);
  const [firestoreDocId, setFirestoreDocId] = useState<string | undefined>(undefined);
  const [businessSummary, setBusinessSummary] = useState<ReviewBusinessSummary | undefined>(undefined);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadErrorKind, setLoadErrorKind] = useState<PublicLookupFailureReason | null>(null);
  const [reloadNonce, setReloadNonce] = useState<number>(0);

  // Form states
  const [clientName, setClientName] = useState<string>('');
  const [stars, setStars] = useState<number>(5);
  const [hoveredStar, setHoveredStar] = useState<number | null>(null);
  const [comment, setComment] = useState<string>('');
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submittedSuccessfully, setSubmittedSuccessfully] = useState<boolean>(false);

  // Synchronous submit guard & idempotent review ID across retries of identical content
  const submittingRef = useRef<boolean>(false);
  const draftReviewIdRef = useRef<{ signature: string; id: string; createdAt: string } | null>(null);

  const pageLang = resolveAppLanguage(config?.language, lang);
  const rt = getTranslations(pageLang).publicReview;
  const ct = getTranslations(pageLang).common;

  useEffect(() => {
    if (config?.name) {
      document.title = `${config.name} | ${rt.heroTitle}`;
    }
  }, [config?.name, rt.heroTitle]);

  useEffect(() => {
    let isMounted = true;
    setIsLoading(true);
    setLoadError(null);
    setLoadErrorKind(null);
    setFirestoreDocId(undefined);
    setBusinessSummary(undefined);

    let hasEagerMatch = false;
    if (typeof window !== 'undefined') {
      try {
        const raw = businessIdOrSlug.trim();
        const clean = extractSlugOnly(raw) || raw.toLowerCase();
        const syncData = getSyncActiveData();
        const activeSlug = syncData?.config?.bookingSlug ? extractSlugOnly(syncData.config.bookingSlug) : '';
        const activeReviewSlug = syncData?.config?.reviewSlug ? extractSlugOnly(syncData.config.reviewSlug) : '';
        const activeNameSlug = syncData?.config?.name ? slugify(syncData.config.name) : '';
        const syncBizId = (syncData?.businessId || syncData?.config?.id || '').trim();
        const isSessionMatch =
          Boolean(syncData?.config && syncBizId) &&
          (syncBizId === raw ||
            syncBizId.toLowerCase() === clean ||
            (Boolean(activeReviewSlug) && activeReviewSlug === clean) ||
            (Boolean(activeSlug) && activeSlug === clean) ||
            (Boolean(activeNameSlug) && activeNameSlug === clean));

        if (isSessionMatch && syncData?.config) {
          hasEagerMatch = true;
          setConfig(syncData.config);
          setBusinessId(syncBizId);
          setFirestoreDocId(syncBizId);
          setBusinessSummary({
            businessId: syncBizId,
            name: syncData.config.name,
            bookingSlug: syncData.config.bookingSlug,
            reviewSlug: syncData.config.reviewSlug,
            language: syncData.config.language,
            country: syncData.config.country,
            city: syncData.config.city,
            address: syncData.config.address,
            currency: syncData.config.currency,
            logoUrl: syncData.config.logoUrl
          });
          setIsLoading(false);
        }
      } catch {}
    }

    fetchBusinessProfileWithStatus(businessIdOrSlug, { summaryOnly: true })
      .then((outcome) => {
        if (!isMounted) return;
        const res = outcome.profile;
        if (res && res.config) {
          setConfig(res.config);
          setBusinessId(res.businessId);
          setFirestoreDocId(res.firestoreDocId || res.businessId);
          setBusinessSummary({
            businessId: res.businessId,
            name: res.config.name,
            bookingSlug: res.config.bookingSlug,
            reviewSlug: res.config.reviewSlug,
            language: res.config.language,
            country: res.config.country,
            city: res.config.city,
            address: res.config.address,
            currency: res.config.currency,
            logoUrl: res.config.logoUrl
          });
          setLoadError(null);
          setLoadErrorKind(null);
        } else if (!hasEagerMatch) {
          const reason: PublicLookupFailureReason = outcome.reason || 'not_found';
          setLoadErrorKind(reason);
          setLoadError(reason);
        }
      })
      .catch((err) => {
        if (!isMounted) return;
        console.error('Error loading business for rating:', err);
        if (!hasEagerMatch) {
          setLoadErrorKind('network_error');
          setLoadError('network_error');
        }
      })
      .finally(() => {
        if (isMounted) setIsLoading(false);
      });

    return () => {
      isMounted = false;
    };
  }, [businessIdOrSlug, lang, reloadNonce]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submittingRef.current || isSubmitting || submittedSuccessfully) {
      return;
    }

    setSubmitError(null);

    const trimmedName = clientName.trim();
    const trimmedComment = comment.trim();

    if (!trimmedName || trimmedName.length > 120) {
      setSubmitError(rt.errMissingName);
      return;
    }

    if (trimmedComment.length > 2000) {
      setSubmitError(rt.errSaveFailed);
      return;
    }

    if (!Number.isFinite(stars) || stars < 1 || stars > 5) {
      setSubmitError(rt.errMissingStars);
      return;
    }

    const targetBizId = businessId || businessIdOrSlug;
    const signature = `${targetBizId}|${trimmedName.toLowerCase()}|${stars}|${trimmedComment.toLowerCase()}`;
    if (!draftReviewIdRef.current || draftReviewIdRef.current.signature !== signature) {
      draftReviewIdRef.current = {
        signature,
        id: `rev_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
        createdAt: new Date().toISOString()
      };
    }

    submittingRef.current = true;
    setIsSubmitting(true);

    try {
      const reviewPayload: ClientReview = {
        id: draftReviewIdRef.current.id,
        businessId: targetBizId,
        clientName: trimmedName,
        stars,
        comment: trimmedComment,
        date: new Date().toLocaleDateString(getLocaleForLanguage(pageLang), {
          day: 'numeric',
          month: 'long',
          year: 'numeric'
        }),
        createdAt: draftReviewIdRef.current.createdAt,
        verified: true
      };

      const result = await submitPublicReview(targetBizId, reviewPayload, {
        firestoreDocId,
        businessSummary,
        language: pageLang
      });

      if (result.success && result.review) {
        setSubmittedSuccessfully(true);
        if (onReviewSubmitted) {
          onReviewSubmitted(result.review);
        }
      } else {
        setSubmitError(result.error || rt.errSaveFailed);
      }
    } catch (err) {
      console.error('Review submit error:', err);
      setSubmitError(rt.errConnectionFailed);
    } finally {
      submittingRef.current = false;
      setIsSubmitting(false);
    }
  };

  if (isLoading) {
    return (
      <div className="min-h-screen bg-[#fcf8ff] flex flex-col items-center justify-center p-4">
        <div className="w-12 h-12 border-4 border-[#2e004e] border-t-transparent rounded-full animate-spin mb-4" />
        <p className="text-sm font-bold text-[#2e004e]">{ct.loading}</p>
      </div>
    );
  }

  if (loadError || !config) {
    const errTitle =
      loadErrorKind === 'quota_exceeded'
        ? rt.quotaExceededTitle
        : loadErrorKind === 'network_error'
        ? rt.networkErrorTitle
        : loadErrorKind === 'permission_denied'
        ? rt.permissionErrorTitle
        : rt.businessNotFoundTitle;
    const errDesc =
      loadErrorKind === 'quota_exceeded'
        ? rt.quotaExceededDesc
        : loadErrorKind === 'network_error'
        ? rt.networkErrorDesc
        : loadErrorKind === 'permission_denied'
        ? rt.permissionErrorDesc
        : rt.businessNotFoundDesc;
    const errIcon =
      loadErrorKind === 'quota_exceeded'
        ? 'cloud_off'
        : loadErrorKind === 'network_error'
        ? 'wifi_off'
        : loadErrorKind === 'permission_denied'
        ? 'lock'
        : 'storefront';

    return (
      <div className="min-h-screen bg-[#fcf8ff] flex flex-col items-center justify-center p-4">
        <div className="bg-white rounded-3xl p-6 sm:p-8 max-w-md w-full text-center shadow-md border border-[#cfc2d2]/40 space-y-4">
          <div className="w-16 h-16 rounded-full bg-amber-100 text-amber-700 flex items-center justify-center mx-auto text-3xl">
            <span className="material-symbols-outlined text-3xl">
              {errIcon}
            </span>
          </div>
          <h1 className="text-xl font-black text-[#1a1a26]">{errTitle}</h1>
          <p className="text-xs text-[#7e7482]">{errDesc}</p>
          <button
            type="button"
            onClick={() => {
              setLoadError(null);
              setLoadErrorKind(null);
              setIsLoading(true);
              setReloadNonce((n) => n + 1);
            }}
            className="mx-auto px-5 py-2.5 rounded-xl bg-[#f9b900] text-[#261900] text-xs font-black hover:bg-[#ffdea1] transition-all cursor-pointer inline-flex items-center gap-1.5"
          >
            <span className="material-symbols-outlined text-sm">refresh</span>
            <span>{rt.retryLoadBtn}</span>
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[#fcf8ff] text-[#1a1a26] flex flex-col items-center justify-center p-4 sm:p-6 font-sans selection:bg-[#f9b900] selection:text-[#261900]">
      <div className="w-full max-w-lg bg-white rounded-3xl shadow-lg border border-[#cfc2d2]/40 overflow-hidden">
        {/* Header with Business identity */}
        <div className="bg-gradient-to-r from-[#2e004e] via-[#3b0361] to-[#4b0878] text-white p-6 sm:p-8 text-center relative">
          <div className="w-20 h-20 sm:w-24 sm:h-24 rounded-2xl p-1 bg-white shadow-xl mx-auto mb-3.5 flex items-center justify-center overflow-hidden border-2 border-[#f9b900]">
            <img
              src={config.logoUrl || HOTLINK_IMAGES.logo}
              alt={config.name}
              className="w-full h-full object-cover rounded-xl"
              onError={(e) => {
                e.currentTarget.src = HOTLINK_IMAGES.logo;
              }}
            />
          </div>

          <h1 className="text-xl sm:text-2xl font-black tracking-tight text-white mb-1">
            {config.name}
          </h1>

          {([config.city?.trim(), config.country?.trim()].filter(Boolean).length > 0 || config.address) && (
            <p className="text-xs text-[#e3e0f1] flex items-center justify-center gap-1">
              <span className="material-symbols-outlined text-xs text-[#f9b900]">location_on</span>
              <span>
                {[config.city?.trim(), config.country?.trim()].filter(Boolean).join(', ') || config.address}
              </span>
            </p>
          )}
        </div>

        {/* Content Body */}
        <div className="p-6 sm:p-8">
          {submittedSuccessfully ? (
            /* Confirmation Screen */
            <div className="text-center space-y-4 py-4 animate-in fade-in duration-300">
              <div className="w-20 h-20 rounded-full bg-emerald-100 text-emerald-700 flex items-center justify-center mx-auto text-4xl shadow-xs">
                <span className="material-symbols-outlined text-5xl">check_circle</span>
              </div>

              <div className="space-y-1">
                <h2 className="text-2xl font-black text-[#1a1a26]">{rt.successTitle}</h2>
                <p className="text-xs sm:text-sm text-[#4c4451] max-w-sm mx-auto leading-relaxed">
                  {rt.successSubtitle} {rt.successThanks}
                </p>
              </div>

              <div className="bg-[#f5f2ff] rounded-2xl p-4 border border-[#cfc2d2]/40 max-w-sm mx-auto text-left space-y-2 mt-4">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-[#1a1a26]">{clientName}</span>
                  <div className="text-[#f9b900] text-sm">
                    {Array.from({ length: stars }).map((_, i) => (
                      <span key={i}>★</span>
                    ))}
                  </div>
                </div>
                {comment.trim() && (
                  <p className="text-xs text-[#7e7482] italic">"{comment.trim()}"</p>
                )}
              </div>
            </div>
          ) : (
            /* Rating Form */
            <form onSubmit={handleSubmit} className="space-y-5">
              <div className="text-center space-y-1.5 pb-2">
                <h2 className="text-xl sm:text-2xl font-black text-[#2e004e] flex items-center justify-center gap-1.5">
                  <span>{rt.heroTitle}</span>
                </h2>
                <p className="text-xs sm:text-sm text-[#7e7482] leading-relaxed max-w-md mx-auto">
                  {rt.heroSubtitle}
                </p>
              </div>

              {submitError && (
                <div className="p-3 bg-red-50 border border-red-200 rounded-xl text-xs text-red-700 font-semibold flex items-center gap-2">
                  <span className="material-symbols-outlined text-sm">error</span>
                  <span>{submitError}</span>
                </div>
              )}

              {/* Nombre Field */}
              <div className="space-y-1.5">
                <label className="block text-xs font-bold text-[#1a1a26]">
                  {rt.clientNameLabel}
                </label>
                <input
                  type="text"
                  required
                  value={clientName}
                  onChange={(e) => setClientName(e.target.value)}
                  placeholder={rt.clientNamePlaceholder}
                  className="w-full bg-[#fcf8ff] border border-[#cfc2d2]/60 focus:border-[#4b0878] rounded-2xl px-4 py-3 text-xs sm:text-sm text-[#1a1a26] outline-none focus:ring-2 focus:ring-[#4b0878]/30 transition-all font-sans"
                />
              </div>

              {/* Star Rating Selector */}
              <div className="space-y-2 text-center bg-[#fcf8ff] rounded-2xl p-4 border border-[#cfc2d2]/40">
                <label className="block text-xs font-bold text-[#1a1a26]">
                  {rt.ratingPrompt}
                </label>

                <div className="flex items-center justify-center gap-2 sm:gap-3 py-1">
                  {[1, 2, 3, 4, 5].map((starVal) => {
                    const isFilled = hoveredStar !== null ? starVal <= hoveredStar : starVal <= stars;
                    return (
                      <button
                        key={starVal}
                        type="button"
                        onClick={() => setStars(starVal)}
                        onMouseEnter={() => setHoveredStar(starVal)}
                        onMouseLeave={() => setHoveredStar(null)}
                        className="text-3xl sm:text-4xl transition-transform active:scale-90 cursor-pointer focus:outline-none p-1"
                        title={formatTemplate(getTranslations(pageLang).publicBooking.ratingOf5, { avg: starVal })}
                      >
                        <span
                          className={`transition-colors ${
                            isFilled ? 'text-[#f9b900]' : 'text-gray-300'
                          }`}
                        >
                          ★
                        </span>
                      </button>
                    );
                  })}
                </div>

                <div className="text-xs font-bold text-[#2e004e]">
                  {stars === 5 && `★★★★★ ${rt.rating5}`}
                  {stars === 4 && `★★★★☆ ${rt.rating4}`}
                  {stars === 3 && `★★★☆☆ ${rt.rating3}`}
                  {stars === 2 && `★★☆☆☆ ${rt.rating2}`}
                  {stars === 1 && `★☆☆☆☆ ${rt.rating1}`}
                </div>
              </div>

              {/* Optional Comment Field */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <label className="block text-xs font-bold text-[#1a1a26]">
                    {rt.commentLabel}
                  </label>
                  <span className="text-[11px] text-[#7e7482]">{ct.optional}</span>
                </div>
                <textarea
                  rows={4}
                  value={comment}
                  onChange={(e) => setComment(e.target.value)}
                  placeholder={rt.commentPlaceholder}
                  className="w-full bg-[#fcf8ff] border border-[#cfc2d2]/60 focus:border-[#4b0878] rounded-2xl p-3.5 text-xs sm:text-sm text-[#1a1a26] outline-none focus:ring-2 focus:ring-[#4b0878]/30 transition-all font-sans resize-y"
                />
              </div>

              {/* Submit Button */}
              <button
                type="submit"
                disabled={isSubmitting}
                className="w-full py-4 px-6 rounded-2xl bg-[#f9b900] hover:bg-[#ffdea1] text-[#261900] font-black text-sm sm:text-base shadow-md flex items-center justify-center gap-2 active:scale-[0.99] transition-all cursor-pointer disabled:opacity-50"
              >
                <span className={`material-symbols-outlined font-black ${isSubmitting ? 'animate-spin' : ''}`}>
                  {isSubmitting ? 'progress_activity' : 'send'}
                </span>
                <span>{isSubmitting ? rt.submittingBtn : rt.submitBtn}</span>
              </button>
            </form>
          )}
        </div>
      </div>
    </div>
  );
};
