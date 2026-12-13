import { createHmac } from "node:crypto";
import { prisma } from "@/lib/db";
import { env, isProduction } from "@/lib/env";
import { AuthService } from "@/modules/auth/service";
import { OTP_TTL_MS } from "@/modules/auth/otp";
import { HostService } from "@/modules/hosts/service";
import { UserProfileService } from "@/modules/user-profile/service";
import { ExperienceService } from "@/modules/experiences/service";
import { AvailabilityService } from "@/modules/availability/service";
import { OperationsService } from "@/modules/operations/service";
import { DiscoveryService } from "@/modules/discovery/service";
import { CopilotService } from "@/modules/copilot/service";
import { VivenIQService } from "@/modules/viveniq/service";
import { CompanionService } from "@/modules/companion/service";
import { CheckoutService, resolveCheckoutMode } from "@/modules/booking/checkout";
import { JourneyPassService } from "@/modules/booking/journey-pass";
import type { BookingConfirmation, CheckoutMode } from "@/modules/booking/contract";
import type { JourneyPass } from "@/modules/booking/journey-pass-contract";
import { sendJourneyPassConfirmation } from "@/modules/booking/journey-pass-email";
import { sendBookingConfirmation } from "@/modules/booking/booking-confirmation-email";
import { TasteGenomeService } from "@/modules/taste-genome/service";
import { findJourney, listCuratedJourneys, type Journey } from "@/modules/journeys/data";
import { sendCuratedItinerary } from "@/modules/journeys/curated-itinerary-email";
import { getLogger } from "@/lib/logger";
import { AnthropicLlmAdapter } from "@/adapters/llm/anthropic";
import { GeminiLlmAdapter, resolveGeminiApiKey } from "@/adapters/llm/gemini";
import { createEmbeddingsAdapter } from "@/adapters/embeddings";
import {
  createAiRepository,
  type AiRepository,
} from "@/adapters/persistence/prisma/ai-repositories";
import { InMemorySemanticIndex } from "@/modules/ai-engine/semantic-index";
import { RazorpayAdapter } from "@/adapters/payments/razorpay";
import type { EmailPort, SendEmailResult } from "@/ports/email";
import type { StoragePort } from "@/ports/storage";
import type { MapsPort } from "@/ports/maps";
import { createEmailAdapter } from "@/adapters/email";
import { createStorageAdapter } from "@/adapters/storage";
import { createMapsAdapter } from "@/adapters/maps";
import {
  createAuditRepository,
  createOtpRepository,
  createRateLimiter,
  createSessionRepository,
  createUserRepository,
} from "@/adapters/persistence/prisma/auth-repositories";
import { createHostRepository } from "@/adapters/persistence/prisma/host-repositories";
import {
  createAccountSessionRepository,
  createUserProfileRepository,
} from "@/adapters/persistence/prisma/user-profile-repositories";
import {
  createCategoryRepository,
  createExperienceRepository,
} from "@/adapters/persistence/prisma/experience-repositories";
import { PrismaSlotRepository } from "@/adapters/persistence/prisma/availability-repositories";
import { createOperationsRepository } from "@/adapters/persistence/prisma/operations-repositories";
import { createDiscoveryRepository } from "@/adapters/persistence/prisma/discovery-repositories";
import { createTasteGenomeAccountRepository } from "@/adapters/persistence/prisma/taste-genome-repositories";
import { createNotificationRepository } from "@/adapters/persistence/prisma/notification-repositories";
import { NotificationService } from "@/modules/notifications/service";
import { createPlanRepository } from "@/adapters/persistence/prisma/plan-repositories";
import { PlanService } from "@/modules/plans/service";
import { createConciergeRequestRepository } from "@/adapters/persistence/prisma/concierge-request-repositories";
import { ConciergeRequestService } from "@/modules/concierge-requests/service";

/**
 * Composition root.
 *
 * The one place allowed to know both the domain and its concrete adapters.
 * Everything else depends on interfaces, which is what keeps `src/modules`
 * free of driver imports (ADR-0002).
 */

let emailPort: EmailPort | undefined;

/**
 * The transactional email transport.
 *
 * Built once, on first use. `createEmailAdapter` refuses an impossible
 * configuration — the console transport in production, or SES with no verified
 * sender — so the first send fails at wiring with a clear message rather than
 * on a real traveller's login attempt.
 */
function getEmailPort(): EmailPort {
  emailPort ??= createEmailAdapter();
  return emailPort;
}

/** Derived from the code's own lifetime, so the email can never contradict it. */
const OTP_TTL_MINUTES = Math.round(OTP_TTL_MS / 60_000);

/**
 * Deliver a login code.
 *
 * Sent inline rather than queued (ADR-0011): the traveller is waiting on this
 * exact message, and routing it through the worker would make login depend on a
 * second process being healthy.
 *
 * A provider failure propagates. The endpoint returns an error and the
 * traveller can retry, which is the honest outcome — swallowing it would return
 * 202 to someone who will never receive a code.
 */
async function deliverOtp(email: string, code: string): Promise<void> {
  await getEmailPort().send({
    to: email,
    template: "auth.login-code",
    variables: { code, expiresInMinutes: OTP_TTL_MINUTES },
  });
}

let authService: AuthService | undefined;

export function getAuthService(): AuthService {
  authService ??= new AuthService({
    users: createUserRepository(prisma),
    sessions: createSessionRepository(prisma),
    otps: createOtpRepository(prisma),
    rateLimiter: createRateLimiter(prisma),
    audit: createAuditRepository(prisma),
    now: () => new Date(),
    deliverOtp,
  });

  return authService;
}

let userProfileService: UserProfileService | undefined;

/** Account settings: profile, password and sessions. */
export function getUserProfileService(): UserProfileService {
  userProfileService ??= new UserProfileService({
    profiles: createUserProfileRepository(prisma),
    sessions: createAccountSessionRepository(prisma),
    audit: createAuditRepository(prisma),
    rateLimiter: createRateLimiter(prisma),
    now: () => new Date(),
  });

  return userProfileService;
}

let tasteGenomeService: TasteGenomeService | undefined;

/**
 * Taste Genome: guests in memory, signed-in patrons in
 * `users.preferences.tasteGenome`. A failed account read or telemetry write
 * degrades with a warning — personalisation is never a dependency.
 */
export function getTasteGenomeService(): TasteGenomeService {
  tasteGenomeService ??= new TasteGenomeService({
    accounts: createTasteGenomeAccountRepository(prisma),
    now: () => new Date(),
    warn: (message, reason) => getLogger().warn({ reason }, message),
  });

  return tasteGenomeService;
}

// ── Hosts and inventory ────────────────────────────────────────────────────

let storage: StoragePort | undefined;

/**
 * Object storage for experience media.
 *
 * Built once. `createStorageAdapter` refuses local storage in production, where
 * an ephemeral container filesystem would lose every upload on the next deploy.
 */
function getStorage(): StoragePort {
  storage ??= createStorageAdapter();
  return storage;
}

let hostService: HostService | undefined;

export function getHostService(): HostService {
  hostService ??= new HostService({
    hosts: createHostRepository(prisma),
    audit: createAuditRepository(prisma),
    now: () => new Date(),
  });

  return hostService;
}

let availabilityService: AvailabilityService | undefined;

/**
 * Availability (FR-08).
 *
 * Shares the experience repository so ownership is resolved exactly once, by
 * the same query the rest of the host surface uses. A second notion of "does
 * this host own this experience" is how the two drift apart.
 */
export function getAvailabilityService(): AvailabilityService {
  availabilityService ??= new AvailabilityService({
    slots: new PrismaSlotRepository(prisma),
    experiences: createExperienceRepository(prisma, (key) => getStorage().publicUrl(key)),
    now: () => new Date(),
  });

  return availabilityService;
}

let experienceService: ExperienceService | undefined;

export function getExperienceService(): ExperienceService {
  experienceService ??= new ExperienceService({
    // The URL for a stored object is derived by the storage adapter rather than
    // persisted, so moving bucket or CDN is a configuration change instead of a
    // data migration.
    experiences: createExperienceRepository(prisma, (key) => getStorage().publicUrl(key)),
    categories: createCategoryRepository(prisma),
    storage: getStorage(),
    audit: createAuditRepository(prisma),
    rateLimiter: createRateLimiter(prisma),
    now: () => new Date(),
  });

  return experienceService;
}

let operationsService: OperationsService | undefined;

export function getOperationsService(): OperationsService {
  operationsService ??= new OperationsService({
    operations: createOperationsRepository(prisma, (key) => getStorage().publicUrl(key)),
    audit: createAuditRepository(prisma),
    now: () => new Date(),
  });

  return operationsService;
}

let discoveryService: DiscoveryService | undefined;

/**
 * Traveller discovery.
 *
 * Takes no principal: everything it can reach is already published. The
 * repository hard-codes the status filter, so there is no configuration here
 * that could widen what the public site can see.
 */
export function getDiscoveryService(): DiscoveryService {
  // Offline fallback: see DISCOVERY_OFFLINE_FALLBACK in env.ts. On by default
  // in every environment so a saturated connection pool degrades discovery to
  // the in-memory catalogue instead of a 500; set the flag to `false` to make
  // an outage surface as one.
  const offlineFallback = env.DISCOVERY_OFFLINE_FALLBACK ?? true;

  discoveryService ??= new DiscoveryService({
    discovery: createDiscoveryRepository(prisma, (key) => getStorage().publicUrl(key), {
      offlineFallback: offlineFallback
        ? {
            onFallback: (error) =>
              getLogger().warn(
                { reason: error instanceof Error ? error.message : String(error) },
                "database unreachable; discovery is serving the in-memory Pune pilot catalogue",
              ),
          }
        : undefined,
    }),
  });

  return discoveryService;
}

let copilotService: CopilotService | undefined;

/**
 * AI travel copilot.
 *
 * The model is wired only when a key is configured. Without one — or when the
 * call fails, times out or returns something unacceptable — every rationale is
 * written deterministically, and the facts are identical either way (ADR-0007).
 */
export function getCopilotService(): CopilotService {
  copilotService ??= new CopilotService({
    discovery: getDiscoveryService(),
    llm: env.ANTHROPIC_API_KEY ? new AnthropicLlmAdapter() : undefined,
    onEnrichmentFailure: (reason) =>
      getLogger().warn({ reason }, "copilot enrichment failed; using deterministic rationale"),
  });

  return copilotService;
}

let aiRepository: AiRepository | undefined;
let semanticIndex: InMemorySemanticIndex | undefined;

/** Repository backing pgvector embeddings, outcome telemetry, and calibrated weights. */
export function getAiRepository(): AiRepository {
  aiRepository ??= createAiRepository(prisma);
  return aiRepository;
}

/** Shared in-memory/pgvector semantic experience store backed by Gemini embeddings. */
export function getSemanticIndex(): InMemorySemanticIndex {
  semanticIndex ??= new InMemorySemanticIndex(createEmbeddingsAdapter(env));
  return semanticIndex;
}

let vivenIQService: VivenIQService | undefined;

/**
 * VivenIQ conversational search with hybrid pgvector retrieval, structured
 * intent parsing, living Taste Genome personalisation, and outcome logging.
 */
export function getVivenIQService(): VivenIQService {
  if (!vivenIQService) {
    const geminiKey = resolveGeminiApiKey(env);
    const gemini = geminiKey ? new GeminiLlmAdapter({ apiKey: geminiKey }) : undefined;
    const intentLlm = env.ANTHROPIC_API_KEY ? new AnthropicLlmAdapter() : gemini;

    vivenIQService = new VivenIQService({
      discovery: getDiscoveryService(),
      journeys: listCuratedJourneys,
      llm: gemini,
      intentLlm,
      semantic: getSemanticIndex(),
      precomputedVectors: () => getAiRepository().loadPrecomputedEmbeddings(),
      rankingWeights: () => getAiRepository().loadActiveRankingWeights(),
      onLlmFailure: (reason) =>
        getLogger().warn({ reason }, "viveniq model reply failed; using deterministic reply"),
      onServed: (event) =>
        getAiRepository().logRecommendationEvent({
          surface: "viveniq",
          patronId: event.patronId,
          queryText: event.queryText,
          intentJson: {
            mood: event.intent.mood,
            partySize: event.intent.partySize,
            maxPriceMinor: event.intent.maxPriceMinor,
            avoidConcepts: event.intent.avoidConcepts,
          },
          candidateSlugs: event.candidateSlugs,
          chosenSlugs: event.chosenSlugs,
          outcome: "shown",
        }),
    });
  }

  return vivenIQService;
}

let companionService: CompanionService | undefined;

/**
 * The in-journey live butler. Reads the published catalogue through discovery
 * and delivers through the configured transactional email transport — Resend
 * when `EMAIL_TRANSPORT=resend` and `RESEND_API_KEY` are set.
 */
export function getCompanionService(): CompanionService {
  companionService ??= new CompanionService({
    catalogue: getDiscoveryService(),
    email: getEmailPort(),
    appUrl: env.APP_URL,
    emitNotification: (params) => getNotificationService().emitNotification(params),
  });

  return companionService;
}

let checkoutService: CheckoutService | undefined;
let paymentGateway: RazorpayAdapter | null | undefined;

/**
 * The checkout mode and, in `razorpay_test`, the one gateway both checkouts
 * share (ADR-0016, amended Phase 4).
 *
 * No keys means the zero-key demo simulation; an `rzp_test_` pair means hosted
 * Razorpay test checkout. `resolveCheckoutMode` refuses live keys, so that
 * misconfiguration fails here with a message naming the variable — never by
 * charging someone — and the pages degrade it to a closed reserve button.
 */
function checkoutPayments(): { mode: CheckoutMode; gateway: RazorpayAdapter | null } {
  const mode = resolveCheckoutMode(
    {
      configured: env.BOOKING_CHECKOUT,
      isProduction,
      razorpayKeyId: env.RAZORPAY_KEY_ID,
      razorpayKeySecret: env.RAZORPAY_KEY_SECRET,
    },
    (message) => getLogger().warn({ component: "checkout" }, message),
  );

  paymentGateway ??=
    mode === "razorpay_test"
      ? new RazorpayAdapter({
          keyId: env.RAZORPAY_KEY_ID,
          keySecret: env.RAZORPAY_KEY_SECRET,
          webhookSecret: env.RAZORPAY_WEBHOOK_SECRET,
        })
      : null;

  return { mode, gateway: paymentGateway };
}

/**
 * Booking checkout (FR-09, ADR-0016).
 *
 * The intent signing key is derived from SESSION_SECRET with a purpose label,
 * so a value signed for checkout can never be replayed as a session and the
 * deployment needs no new secret.
 */
export function getCheckoutService(): CheckoutService {
  if (checkoutService) return checkoutService;

  const { mode, gateway } = checkoutPayments();

  checkoutService = new CheckoutService({
    mode,
    findExperience: async (slug) => {
      const experience = await getDiscoveryService().getExperience(slug);
      return {
        id: experience.id,
        slug: experience.slug,
        title: experience.title,
        hostName: experience.host.displayName,
        basePriceMinor: experience.basePriceMinor,
        currency: experience.currency,
        pricingUnit: experience.pricingUnit,
        minGuests: experience.minGuests,
        maxGuests: experience.maxGuests,
        addressLine: experience.addressLine,
        city: experience.city,
        region: experience.region,
        postalCode: experience.postalCode,
        country: experience.country,
        latitude: experience.latitude,
        longitude: experience.longitude,
      };
    },
    listBookableSlots: (experienceId) => getAvailabilityService().listBookable(experienceId),
    gateway,
    razorpayKeyId: gateway ? (env.RAZORPAY_KEY_ID ?? null) : null,
    signingKey: createHmac("sha256", env.SESSION_SECRET)
      .update("lv.booking-intent.v1")
      .digest("hex"),
  });

  return checkoutService;
}

let journeyPassService: JourneyPassService | undefined;

/**
 * Unified journey checkout and VIP pass. Follows the booking checkout mode —
 * demo simulation with no keys, Razorpay test checkout with test keys, closed
 * where checkout is. Each act's listing is re-read through discovery
 * (PostgreSQL) at prepare and at issue, so the combined price is the live one.
 *
 * The QR and intent signing keys are derived from SESSION_SECRET with their own
 * purpose labels, so neither can be replayed as the other or as a checkout
 * intent.
 */
export function getJourneyPassService(): JourneyPassService {
  if (journeyPassService) return journeyPassService;

  const { mode, gateway } = checkoutPayments();

  journeyPassService = new JourneyPassService({
    mode,
    findJourney,
    findListing: async (slug) => {
      const experience = await getDiscoveryService().getExperience(slug);
      return {
        slug: experience.slug,
        title: experience.title,
        basePriceMinor: experience.basePriceMinor,
        currency: experience.currency,
        pricingUnit: experience.pricingUnit,
        minGuests: experience.minGuests,
        maxGuests: experience.maxGuests,
      };
    },
    gateway,
    razorpayKeyId: gateway ? (env.RAZORPAY_KEY_ID ?? null) : null,
    signingKey: createHmac("sha256", env.SESSION_SECRET).update("lv.journey-pass.v1").digest("hex"),
    intentSigningKey: createHmac("sha256", env.SESSION_SECRET)
      .update("lv.journey-pass-intent.v1")
      .digest("hex"),
  });

  return journeyPassService;
}

/**
 * The patron's experience booking confirmation email, sent through the configured
 * transactional transport (LA-22). Delivery failures are the caller's to log;
 * the reservation itself is already confirmed.
 */
export function sendBookingConfirmationEmail(
  to: string,
  confirmation: BookingConfirmation,
  patronName?: string,
): Promise<SendEmailResult> {
  return sendBookingConfirmation(getEmailPort(), {
    to,
    confirmation,
    appUrl: env.APP_URL,
    patronName,
  });
}

/**
 * The patron's journey pass confirmation email, sent through the configured
 * transactional transport. Delivery failures are the caller's to log; the pass
 * itself is already issued.
 */
export function sendJourneyPassEmail(to: string, pass: JourneyPass): Promise<SendEmailResult> {
  return sendJourneyPassConfirmation(getEmailPort(), { to, pass, appUrl: env.APP_URL });
}

/**
 * The itinerary email for a journey saved to My Curations. Delivery failures
 * are the caller's to log; the curation is already saved.
 */
export function sendCuratedItineraryEmail(
  to: string,
  journey: Journey,
  partySize: number | null,
): Promise<SendEmailResult> {
  return sendCuratedItinerary(getEmailPort(), { to, journey, partySize, appUrl: env.APP_URL });
}

let mapsPort: MapsPort | undefined;

/**
 * Location search and geocoding (FR-03).
 *
 * Built once. `createMapsAdapter` selects Google when a key is configured and
 * the catalogue provider otherwise, so an absent key degrades reach rather than
 * breaking the endpoint — unlike email, location search has a real fallback and
 * is not permitted to fail at wiring.
 */
export function getMapsPort(): MapsPort {
  mapsPort ??= createMapsAdapter();
  return mapsPort;
}

let notificationService: NotificationService | undefined;

/** In-app notification inbox backed by PostgreSQL via Prisma. */
export function getNotificationService(): NotificationService {
  notificationService ??= new NotificationService({
    repository: createNotificationRepository(prisma),
  });
  return notificationService;
}

let planService: PlanService | undefined;

/** Shareable evening plans persistence and co-planning service (LA-23). */
export function getPlanService(): PlanService {
  planService ??= new PlanService({
    repository: createPlanRepository(prisma),
  });
  return planService;
}

let conciergeRequestService: ConciergeRequestService | undefined;

/** Hostless Concierge Reservation Request Engine (LA-26 / LA-32). */
export function getConciergeRequestService(): ConciergeRequestService {
  const repository = createConciergeRequestRepository(prisma);
  conciergeRequestService ??= new ConciergeRequestService({
    repository,
    opsRepository: repository,
    discovery: createDiscoveryRepository(prisma, (key) => getStorage().publicUrl(key)),
    now: () => new Date(),
  });
  return conciergeRequestService;
}

export { env };
