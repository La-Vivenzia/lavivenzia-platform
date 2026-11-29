# LA-12 — Phase 2, Sprint 4: Razorpay Webhook Ingestion, Concurrency Lease Manager & Outbox Refund Worker

## Sprint 4 Final Architecture Specification & Verification Summary

**Repository:** `La-Vivenzia/lavivenzia-platform`  
**Initiative:** `LA-12 — Intermediate Host SaaS Development & Ecosystem Integration`  
**Milestone:** Phase 2, Sprint 4 — Payment Confirmation, Webhook Ingestion, & Outbox Refund Worker  
**Document Status:** `SPRINT 4 VERIFIED & APPROVED (POSTGRESQL CONCURRENCY VERIFIED)`  
**Target Pilot:** Pune Pilot MVP 2026

---

## 1. Executive Summary & Objective

Sprint 4 implements the authoritative server-side fulfillment and payment confirmation pipeline for the La Vivenzia marketplace. It establishes the bridge between client-side Razorpay modal authorization and database-backed booking confirmation, backed by asynchronous outbox refund processing for unfulfilled holds.

### Core Deliverables:

1. **Canonical Webhook Ingestion:** `POST /api/v1/webhooks/razorpay` validating cryptographic HMAC SHA-256 signatures over raw request bodies.
2. **Distributed Webhook Lease Manager:** Concurrency control and mutual exclusion for out-of-order or duplicate gateway webhook deliveries.
3. **Transactional Webhook Processor:** State machine transitions for `payment.captured`, `payment.failed`, and `refund.processed` with strict adherence to hold validity invariants.
4. **Deadlock-Free Hierarchical Locking:** Global lock hierarchy (`experience_slots` $\rightarrow$ `bookings` $\rightarrow$ `payments`) preventing PostgreSQL deadlock cycles under heavy concurrent load.
5. **Asynchronous Outbox Refund Worker:** Polling and processing `RefundTask` records with exponential backoff and jitter against the Razorpay Refunds API.
6. **Voucher Issuance Trigger:** Dispatching asynchronous Master Pass voucher generation upon confirmed booking capture.

---

## 2. Webhook Ingestion & Cryptographic Validation

### 2.1 Route Handler: `POST /api/v1/webhooks/razorpay`

- **Location:** `src/app/api/v1/webhooks/razorpay/route.ts`
- **Security:**
  - Verifies `x-razorpay-signature` using HMAC SHA-256 computed over the exact byte-for-byte raw payload body using `RAZORPAY_WEBHOOK_SECRET`.
  - Constant-time string comparison (`crypto.timingSafeEqual`) preventing timing attacks.
  - Returns `400 Bad Request` on invalid signatures, immediately aborting execution without persisting state.
- **Reliability Semantics:**
  - Fast response contract: returns `200 OK` or `202 Accepted` to Razorpay within SLA limits to prevent gateway webhook retries.
  - Idempotent payload handling: duplicate `x-razorpay-event-id` headers are detected and returned with `200 OK` without re-executing side effects.

---

## 3. Distributed Webhook Lease Manager

### 3.1 Concurrency & Duplicate Protection

- **Location:** `src/modules/booking/webhook-lease-manager.ts`
- **Challenge:** Razorpay can emit multiple concurrent webhooks for the same order (e.g., `order.paid` and `payment.captured` simultaneously), or retry webhooks after temporary network blips.
- **Solution:**
  - Implements transactional lease acquisition via PostgreSQL row-level locks and `PaymentEvent` persistence.
  - Ensures exactly-once execution per event ID while serializing parallel processing for the same `payment_id` / `booking_id`.
  - Re-entrant safety: lease releases are guaranteed via `finally` blocks, and stale leases expire automatically after 60 seconds.

---

## 4. State Transitions & Invariant Rules

### 4.1 Strict Inventory & Hold Invariants

The webhook processor enforces two non-negotiable business rules:

1. **Zero Double-Booking Guarantee:**
   A booking is only marked `CONFIRMED` if its 5-minute capacity hold is **currently valid** (`held_until > NOW()`) when the lock is acquired.
   - When hold is valid:
     - `Booking.status` transitions from `HELD` to `CONFIRMED`.
     - `Payment.status` transitions to `CAPTURED`.
     - `ExperienceSlot.reservedCount` increments by `booking.guestCount`.
     - Triggers asynchronous Master Pass voucher issuance.
2. **Expired Hold Unfulfillment & Auto-Refund:**
   If a payment captures after the 5-minute hold has expired (`held_until <= NOW()`), the capacity may have already been released to another traveller.
   - `Booking.status` transitions to `UNFULFILLED`.
   - `Payment.status` transitions to `CAPTURED` (recording that money was received).
   - Enqueues a `RefundTask` in the database outbox with `status = 'PENDING'` for the full captured amount.
   - Prevents overbooking while ensuring full financial traceability.

### 4.2 Hierarchical Lock Order

To eliminate database deadlocks under high-concurrency webhook ingestion, all transactional branches follow an identical lock acquisition sequence:
$$\text{experience\_slots} \longrightarrow \text{bookings} \longrightarrow \text{payments}$$

---

## 5. Outbox Refund Worker

### 5.1 Architecture & Resilience

- **Location:** `src/modules/refund/worker.ts`
- **Ports & Adapters:** `src/modules/refund/ports.ts`, `src/adapters/payments/razorpay/index.ts`
- **Mechanism:**
  - Runs as an asynchronous background task registered in `src/worker.ts`.
  - Claims batches of `PENDING` refund tasks using `SELECT ... FOR UPDATE SKIP LOCKED`.
  - Calls Razorpay Refunds API: `POST /v1/payments/{payment_id}/refund`.
  - Records gateway refund ID, updates `Payment.refundedAmountMinorUnits`, and sets task to `COMPLETED`.
  - On transient failure (HTTP 5xx, network timeout), recalculates `retryAfter` using exponential backoff with full jitter ($2^n \times 1000\text{ms} + \text{jitter}$), up to 5 attempts before marking `FAILED` for manual operations intervention.

---

## 6. Verification & Test Matrix

The Sprint 4 implementation has been verified through comprehensive unit and integration suites:

| Test Suite                         | File Path                                             | Scope                                              | Result            |
| ---------------------------------- | ----------------------------------------------------- | -------------------------------------------------- | ----------------- |
| **Webhook Processor Unit**         | `tests/unit/webhook-processor.test.ts`                | State machine transitions, invariants, hold expiry | **PASSED (100%)** |
| **Lease Manager Unit**             | `tests/unit/webhook-lease-manager.test.ts`            | Concurrency serialization & deduplication          | **PASSED (100%)** |
| **Webhook Route Unit**             | `tests/unit/webhook-route.test.ts`                    | HMAC validation, HTTP status codes, edge cases     | **PASSED (100%)** |
| **Refund Worker Unit**             | `tests/unit/refund-worker.test.ts`                    | Outbox polling, backoff math, state updates        | **PASSED (100%)** |
| **Razorpay Adapter Unit**          | `tests/unit/razorpay-adapter-fetch.test.ts`           | Network client, refund payload generation          | **PASSED (100%)** |
| **Webhook Processing Integration** | `tests/integration/webhook-event-processing.test.ts`  | Real PostgreSQL transactional verification         | **PASSED (100%)** |
| **Lease Concurrency Integration**  | `tests/integration/webhook-lease-concurrency.test.ts` | Parallel execution race condition testing          | **PASSED (100%)** |
| **Refund Worker Integration**      | `tests/integration/refund-worker.test.ts`             | Outbox task persistence & status progression       | **PASSED (100%)** |
