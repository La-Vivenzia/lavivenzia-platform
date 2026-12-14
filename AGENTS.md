# La Vivenzia — Universal Engineering Standards & Design Patterns

These standards apply to **every engineer and every tool** (any AI coding assistant, IDE plugin, or manual editor) across all `La-Vivenzia` repositories.

Repository-specific rules in `CLAUDE.md`, `SYSTEM_DESIGN.md`, `DESIGN.md`, and `CONTRIBUTING.md` remain binding alongside this file.

---

## 1. Universal Coding Standards (TypeScript & React / Next.js)

- **Strict TypeScript:** Never use `any`, `@ts-ignore`, `@ts-expect-error`, or `eslint-disable` comments to silence compiler/lint failures. Use `import type` for type-only imports.
- **Safety & Clarity:** Always use strict equality (`===` / `!==`), `const` by default, small single-purpose functions with shallow nesting and early returns, and explicit null/empty/error handling at every boundary.
- **No Stray Debug Code:** Use the repository's structured logger in runtime/server paths (`console.log` is disallowed outside CLI scripts and tests).
- **Inspect Before Editing:** Search existing modules, schemas, services, and components first. Extend existing helpers rather than duplicating logic.
- **Design Tokens Compliance:** Every consumer & ops UI component MUST strictly follow [design-tokens.json](./design-tokens.json), `src/app/globals.css`, and `DESIGN.md` — never hardcode raw hex/rgb colors, ad-hoc button radii (always `rounded-pill`), or non-brand fonts.

---

## 2. Architecture & Design Patterns

Apply practical TypeScript design patterns without OOP over-engineering:

- **Ports & Adapters (`src/modules/*` ← `src/adapters/*`):** Keep domain modules framework-agnostic (no `next`, `react`, `adapters`, or `@/app` imports inside `src/modules/` or `src/ports/`). Isolate Prisma, HTTP, email, and third-party SDKs in adapters.
- **Validate Once at Boundaries:** Parse every HTTP request, query string, webhook payload, and environment variable with strict `zod` schemas at the entry boundary.
- **Strategy / Table-Driven Variants:** Handle category/status/tier variants through typed lookup maps or shared helpers rather than sprawling `if/else` chains or duplicated switch blocks.
- **Dependency Injection:** Pass repositories, clocks, and clients cleanly into service constructors (`src/lib/container.ts`) so business logic is deterministically testable.
- **Atomic & Idempotent Mutations:** Wrap multi-step state transitions + `AuditLog` writes inside database transactions (`prisma.$transaction`); keep workers and webhooks idempotent.

---

## 3. Security, Data & Anti-Cheat Rules

- **Zero Secrets:** Never commit `.env*` files, API keys, personal phone numbers, database credentials, or certificates. Configure secrets via environment variables and document empty placeholders in `.env.example`.
- **Supply-Chain Integrity:** Build/tooling configs (`postcss.config.*`, `next.config.*`, `eslint.config.*`) must stay minimal and declarative—never inject `createRequire`, dynamic `eval`, or obfuscated scripts.
- **No Test Cheating:** Never force tests green by weakening production schemas, returning `null` for required fields, injecting fixture overrides that bypass real catalogue/DB bugs, or leaving `.only` in tests.

---

## 4. Developer KPIs & PR Acceptance Rules

All PRs are evaluated on working output rather than commit count:

1. **First-Pass Cleanliness:** `npm run verify` (`format:check`, `lint`, `typecheck`, `test`, `build`) — plus `npm run verify:full` for DB/migration changes — passes cleanly without shortcuts.
2. **Strict Scope:** Changes remain strictly inside the assigned task files (`git diff --name-only` contains zero unrequested edits).
3. **Working End-to-End Proof:** Every feature/fix PR attaches passing check output **and** a brief screen recording, screenshot, or real DB/API curl trace proving the live flow runs end-to-end.
