process.env.SESSION_SECRET =
  process.env.SESSION_SECRET ?? "0123456789012345678901234567890123456789012345678901234567890123";
process.env.DATABASE_URL =
  process.env.DATABASE_URL ??
  "postgresql://lavivenzia:lavivenzia_local_dev@localhost:5432/lavivenzia";
process.env.APP_URL = process.env.APP_URL ?? "http://localhost:3000";

import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "@/lib/env";

function makeValidProdEnv(overrides: Partial<Env> = {}): Env {
  return {
    NODE_ENV: "production",
    DATABASE_URL: "postgresql://user:pass@prod-db:5432/lavivenzia",
    DIRECT_DATABASE_URL: "postgresql://user:pass@prod-db:5432/lavivenzia",
    APP_URL: "https://www.lavivenzia.com",
    LOG_LEVEL: "info",
    SESSION_SECRET: "0123456789012345678901234567890123456789012345678901234567890123",
    WORKER_CONCURRENCY: 5,
    WORKER_ENABLED: false,
    VRL_WORKER_ENABLED: false,
    VRL_WORKER_CONCURRENCY: 2,
    VRL_SWEEP_CRON: "*/1 * * * *",
    DISCOVERY_OFFLINE_FALLBACK: undefined,
    EMAIL_TRANSPORT: "resend",
    RESEND_API_KEY: "re_test_key",
    EMAIL_FROM: "concierge@lavivenzia.com",
    MEDIA_STORAGE: "s3",
    S3_MEDIA_BUCKET: "lv-media",
    AWS_REGION: "ap-south-1",
    VOUCHER_KMS_PROVIDER: "aws",
    AWS_KMS_KEY_ARN: "arn:aws:kms:ap-south-1:123456789012:key/test-key-id",
    RAZORPAY_KEY_ID: "rzp_live_12345",
    RAZORPAY_KEY_SECRET: "secret_12345",
    RAZORPAY_WEBHOOK_SECRET: "whsec_12345",
    ...overrides,
  };
}

describe("Production Fail-Closed Safeguards (F-02)", () => {
  afterEach(() => {
    vi.resetModules();
    vi.doUnmock("@/lib/env");
  });

  it("accepts a complete, hardened production configuration", async () => {
    const { assertDeploymentInvariants } = await import("@/lib/env");
    expect(() => assertDeploymentInvariants(makeValidProdEnv())).not.toThrow();
  });

  it("rejects missing Razorpay credentials in production", async () => {
    const { assertDeploymentInvariants } = await import("@/lib/env");
    expect(() =>
      assertDeploymentInvariants(
        makeValidProdEnv({ RAZORPAY_KEY_ID: undefined, RAZORPAY_KEY_SECRET: undefined }),
      ),
    ).toThrow(/RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET are required in production/);
  });

  it("rejects BOOKING_CHECKOUT=demo in production", async () => {
    const { assertDeploymentInvariants } = await import("@/lib/env");
    expect(() =>
      assertDeploymentInvariants(makeValidProdEnv({ BOOKING_CHECKOUT: "demo" })),
    ).toThrow(/BOOKING_CHECKOUT=demo is prohibited in production/);
  });

  it("rejects Local KMS provider in production", async () => {
    const { assertDeploymentInvariants } = await import("@/lib/env");
    expect(() =>
      assertDeploymentInvariants(makeValidProdEnv({ VOUCHER_KMS_PROVIDER: "local" })),
    ).toThrow(/VOUCHER_KMS_PROVIDER must be 'aws' in production/);
  });

  it("rejects missing AWS KMS key ARN in production", async () => {
    const { assertDeploymentInvariants } = await import("@/lib/env");
    expect(() =>
      assertDeploymentInvariants(
        makeValidProdEnv({ AWS_KMS_KEY_ARN: undefined, VRL_KMS_KEY_ARN: undefined }),
      ),
    ).toThrow(/AWS_KMS_KEY_ARN/);
  });

  it("getEffectivePaymentGateway fails closed in production when Razorpay keys are missing", async () => {
    vi.resetModules();
    vi.doMock("@/lib/env", () => ({
      env: makeValidProdEnv({ RAZORPAY_KEY_ID: undefined, RAZORPAY_KEY_SECRET: undefined }),
      isProduction: true,
      isTest: false,
    }));

    const { getEffectivePaymentGateway } = await import("@/lib/container");
    expect(() => getEffectivePaymentGateway()).toThrow(
      /Razorpay credentials .* are required in production/,
    );
  });

  it("getKmsPort fails closed in production when VOUCHER_KMS_PROVIDER is local", async () => {
    vi.resetModules();
    vi.doMock("@/lib/env", () => ({
      env: makeValidProdEnv({ VOUCHER_KMS_PROVIDER: "local" }),
      isProduction: true,
      isTest: false,
    }));

    const { getKmsPort } = await import("@/lib/container");
    expect(() => getKmsPort()).toThrow(
      /LocalEd25519KmsAdapter is strictly prohibited in production/,
    );
  });
});
