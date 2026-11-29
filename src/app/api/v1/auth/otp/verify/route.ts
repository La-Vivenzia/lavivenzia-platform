import { env } from "@/lib/env";
import { jsonResponse, parseJsonBody, withRoute } from "@/lib/http";
import {
  assertSameOrigin,
  buildSessionCookie,
  getRequestContext,
  withCookie,
} from "@/lib/auth-context";
import { getAuthService, getNotificationService } from "@/lib/container";
import { getLogger } from "@/lib/logger";
import { otpVerifySchema } from "../../_schemas";

/** POST /api/v1/auth/otp/verify — exchange a valid code for a session. */
export const POST = withRoute(async (request) => {
  await assertSameOrigin(env.APP_URL);

  const body = await parseJsonBody(request, otpVerifySchema);
  const context = await getRequestContext();

  const session = await getAuthService().verifyLoginOtp({
    email: body.email,
    code: body.code,
    context,
  });

  // Automatically ensure welcome notification and onboarding/Journey Pass experience (LA-22)
  try {
    await getNotificationService().ensureOnboardingNotifications(session.userId);
  } catch (error: unknown) {
    getLogger().warn(
      {
        userId: session.userId,
        reason: error instanceof Error ? error.message : "unknown error",
      },
      "onboarding notifications were not seeded on otp verify",
    );
  }

  const response = jsonResponse({
    userId: session.userId,
    mfaRequired: session.mfaRequired,
    expiresAt: session.expiresAt.toISOString(),
  });

  return withCookie(response, buildSessionCookie(session.token, session.lifetime));
});
