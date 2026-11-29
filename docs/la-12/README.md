# LA-12 — Intermediate Host SaaS: Engineering & Audit Roadmap
## Documentation Index & Phase-Wise Audit Trail

This directory houses the formal, evidence-backed architecture audits, technical discovery reports, and specification documents for **Linear Issue LA-12** (*Intermediate Host SaaS: Build Partner Portal & Connect Main SaaS to CRM*).

---

## 1. Directory Structure

```text
docs/la-12/
├── README.md                                          # Master index, roadmap & phase status
├── La Vivenzia — Pune Pilot SaaS Requirements & Technical Specification.pdf     # Doc 1 (LV-PRD-2026-PUNE-01)
├── La Vivenzia — Intermediate SaaS Requirements Specification (Pune Pilot MVP).pdf # Doc 2 (LV-INTERMEDIATE-SAAS-2026-01)
├── La Vivenzia — Intermediate Host SaaS Requirements Specification.pdf          # Doc 3 (LV-HOST-SAAS-SPEC-2026-01)
├── phase-0a/
│   └── LA-12-Phase-0A-Main-SaaS-Discovery.md          # Phase 0A: Main SaaS Discovery (50 KB)
├── phase-0.1/
│   └── LA-12-Phase-0.1-Main-SaaS-Repository-Discovery.md # Phase 0.1: Calibrated Repository Identity (47 KB)
└── (Master Deliverables Archive: D:\Desktop\LA-12-Audit-Reports\)
    ├── LA-12-Phase-0.1-Main-SaaS-Repository-Discovery.md
    ├── LA-12-Phase-0.2-CRM-Repository-Discovery.md
    ├── LA-12-Phase-0.3-Host-Requirements-Reconciliation.md
    ├── LA-12-Phase-0.3-Completion-Report.md
    ├── LA-12-Discovery-Backlog.md
    ├── LA-12-Phase-1.0-Requirements-Source-Inventory.md
    ├── LA-12-Phase-1.1-Three-Document-Reconciliation.md
    ├── LA-12-Phase-1.2-Ten-Module-Scope-Definition.md
    ├── LA-12-Phase-1.3-Decision-Register.md
    ├── LA-12-Phase-1.3-Karan-Decision-Request.md
    ├── LA-12-Phase-1.4-NFR-Security-Integration-Requirements.md
    ├── LA-12-Phase-1.5-Acceptance-Criteria-and-Test-Plan.md
    ├── LA-12-Phase-1-Requirements-Traceability-Matrix.md
    ├── LA-12-Phase-1-Requirements-Baseline.md
    └── LA-12-Phase-1-Risk-Register.md
```

---

## 2. Phase-Wise Deliverables

### Phase 0A: Main SaaS Repository Deep Discovery & Architecture Audit
- **Path:** [`phase-0a/LA-12-Phase-0A-Main-SaaS-Discovery.md`](./phase-0a/LA-12-Phase-0A-Main-SaaS-Discovery.md)
- **Scope:** Complete 28-section technical discovery audit of `lavivenzia-platform`.
- **Key Deliverables:**
  - Application architecture mapping with Mermaid component diagrams.
  - Entity-Relationship analysis comparing current Prisma models with required target models.
  - End-to-end trace of ephemeral booking and checkout flow (HMAC-SHA256 signed intent tokens).
  - Identification of critical P0 blockers (zero booking persistence, empty slot seeding, missing Razorpay webhook route).
  - Decoupling strategy for commercial policies (A-003, A-004, A-005) vs base booking persistence.

### Phase 0.1: Main SaaS Repository Identity & Architecture Discovery (Calibrated)
- **Path:** [`phase-0.1/LA-12-Phase-0.1-Main-SaaS-Repository-Discovery.md`](./phase-0.1/LA-12-Phase-0.1-Main-SaaS-Repository-Discovery.md)
- **Scope:** Evidence-calibrated discovery establishing the verified baseline of `lavivenzia-platform`.
- **Key Deliverables:**
  - Git baseline and repository identity verification (`main`, commit `c498896`).
  - Runtime and technology stack inventory (Next.js 16.3.1, React 19.2.8, Prisma 7.9.1, PostgreSQL 16 + PostGIS + pgvector).
  - Hexagonal architecture boundary analysis (`domainBoundary` lint enforcement).
  - Static test inventory: 993 declared test cases (800 unit, 193 integration) with explicit runtime unverified status.
  - Verification of package scripts: `verify` (static/mocked) vs `verify:full` (requires active PostgreSQL container).
  - Comprehensive Discovery Backlog tracking items **`DISC-001` through `DISC-014`**.

---

## 3. Active Discovery Backlog (Summary)

| Item ID | Category | Topic | Status |
| :--- | :--- | :--- | :---: |
| **DISC-001** | Database | Runtime verification of slot records in live PostgreSQL | `UNVERIFIED` |
| **DISC-002** | Testing | Runtime test suite execution and pass/fail baseline | `UNVERIFIED` |
| **DISC-003** | Architecture | Host SaaS deployment boundary (Monorepo vs Standalone) | `PENDING DECISION` |
| **DISC-004** | Persistence | Candidate schema models for `Booking`, `Payment`, `Voucher` | `PROPOSAL` |
| **DISC-005** | Payments | Proposed `/api/v1/webhooks/razorpay` route & idempotency | `PROPOSAL` |
| **DISC-006** | Infrastructure | Production AWS RDS, Cloudflare R2, and Secrets Manager | `UNVERIFIED` |
| **DISC-007** | Host Portal | Physical/mobile QR scanning workflow for venue door staff | `REQUIRES DISCOVERY` |
| **DISC-008** | Security | Dedicated PCI DSS SAQ-A eligibility & payment page assessment | `EXPLORATORY ITEM` |
| **DISC-009** | Commercial | Decoupling base booking persistence from pending policies | `PENDING DECISION` |
| **DISC-010** | Tooling | GitHub Actions historical CI run pass rate on `main` | `UNVERIFIED` |
| **DISC-011** | Tooling | Script verification: `verify` vs `verify:full` prerequisites | `VERIFIED` |
| **DISC-012** | Payments | Razorpay webhook test status calibrated to source presence | `CALIBRATED` |
| **DISC-013** | Security | PCI / SAQ-A evidence calibrated from confirmed failure to exploratory | `CALIBRATED` |
| **DISC-014** | Architecture | Host portal, tenant isolation, and address privacy qualified | `CALIBRATED` |

---
*Maintained by Shlok Thorat (Lead Fullstack SaaS Engineer) & Antigravity Engineering Agent.*

