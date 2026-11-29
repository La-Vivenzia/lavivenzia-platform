import { z } from "zod";
import { requirePrincipal } from "@/lib/auth-context";
import { getVoucherRetrievalService } from "@/lib/container";
import { ValidationError } from "@/lib/errors";
import { jsonResponse, withRoute } from "@/lib/http";

export const dynamic = "force-dynamic";

interface RouteContext {
  readonly params: Promise<{ readonly id: string }>;
}

const paramsSchema = z.object({
  id: z.string().uuid("Invalid booking ID format."),
});

/**
 * GET /api/v1/bookings/:id/voucher — Customer Voucher Retrieval Endpoint (LA-12 Phase 2 Sprint 4 Step 2).
 *
 * Implements:
 * 1. Authentication verification via `requirePrincipal()`. Customer ID derived strictly from session.
 * 2. Path parameter UUID validation via Zod (`paramsSchema`).
 * 3. Strict tenant isolation and customer ownership validation directly in database query.
 * 4. Safe read-only retrieval of existing active issued voucher without mutation or KMS signing.
 * 5. Replacement-chain resolution (returns active successor, never obsolete predecessor).
 * 6. Exclusion of private keys, KMS credentials, worker metadata, and unnecessary tenant data.
 */
export const GET = withRoute<RouteContext>(async (_request, { params }) => {
  const principal = await requirePrincipal();
  const rawParams = await params;
  const parseResult = paramsSchema.safeParse(rawParams);

  if (!parseResult.success) {
    throw new ValidationError("Invalid booking ID format.", {
      errors: parseResult.error.flatten().fieldErrors,
    });
  }

  const { id: bookingId } = parseResult.data;

  const voucher = await getVoucherRetrievalService().getCustomerVoucher({
    bookingId,
    userId: principal.userId,
  });

  return jsonResponse({ voucher });
});
