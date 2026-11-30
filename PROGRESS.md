# PROGRESS

One line per finished step, newest at the bottom.
Format: `YYYY-MM-DD | STEP x.y | what was done`
Step list and prompts: PROMPTS.md and the PHASE*_PROMPTS.md files.

2026-11-23 | STEP 0.0 | Project created: repository hotel-management on GitHub (branch main), README.md only
2026-11-25 | STEP 0.1 | Workspace skeleton created with root config files and empty apps, services, packages, infra, and scripts folders
2026-11-25 | STEP 0.2 | Root shared tooling configured with TypeScript, ESLint, Prettier, tsx, concurrently, and cross-env
2026-11-25 | STEP 0.3 | Created @hotel/shared package with contract enums, Zod schemas, inferred types, money helpers, and Vitest tests
2026-11-25 | STEP 0.4 | Added minimal GitHub Actions CI workflow running frozen-lockfile install, lint, typecheck, test, and build on main
2026-11-25 | STEP 1.1 | Created Next.js app in apps/web with @hotel/shared workspace link, env files, and all 13 route group placeholders
2026-11-25 | STEP 1.2 | Installed Tailwind CSS v3 with design tokens, Inter and Fraunces fonts, globals.css, and temporary /design-check verification page
2026-11-25 | STEP 1.3 | Installed Ant Design v5 with React 19 patch, AntdProvider theme aligned to DESIGN.md, and Ant Design /design-check showcase
2026-11-25 | STEP 1.4 | Created shared UI primitives, image URL and en-GB format helpers, /design-check showcase, and Vitest unit tests
2026-11-25 | STEP 1.5 | Configured Redux Toolkit store and 5 slices with narrow selectors, TanStack Query AppProviders, and Vitest RTL jsdom tests
2026-11-25 | STEP 1.6 | Built typed Axios API client with refresh queue, ApiClientError normalizer, REST endpoints, queryKeys, and mocked adapter tests
2026-11-25 | STEP 1.7 | Built dynamic axios-mock-adapter infrastructure, seeded in-memory DB, auth mock handlers with mock_role cookie, startup auth bootstrap, and tests
2026-11-25 | STEP 1.8 | Seeded 12 mock rooms with image URLs and built Zod-validated room list, detail, availability, admin CRUD, and image mock handlers with tests
2026-11-25 | STEP 1.9 | Seeded 14 relative-date bookings and built booking, 2.5 s payment webhook, expiry-on-read, status transition, and report mock handlers with tests
2026-11-25 | STEP 1.10 | Created PublicHeader, DashboardShell, single-source navigation config, client RoleGuard, proxy route protection, error/loading boundaries, placeholder PageHeaders, and tests
2026-11-25 | STEP 1.11 | Built /login and /register split layouts with React Hook Form Zod validation, role-aware next redirects, header logout cache clear, and mock auth tests
2026-11-25 | STEP 1.12 | Reviewed Phase 1 against DESIGN.md, DECISIONS.md, and PERFORMANCE.md, fixed mobile 44px touch targets, overflow-x clip, Suspense Skeletons, ErrorState reuse, and a11y gaps, and verified all lint, typecheck, test, and build checks
2026-11-26 | STEP 2.1 | Built RoomCard, RoomCardSkeleton, responsive RoomGrid, and useRoomsQuery hook with temporary home page loading, empty, and error states plus unit tests
2026-11-26 | STEP 2.2 | Built HomeHero and overlapping HeroSearchCard with DatePicker.generatePicker RangePicker, 1-6 guests stepper, room type Select, URL query sync, and unit tests
2026-11-26 | STEP 2.3 | Connected room type and price chips, sort Select, and centered Pagination to URL params and useRoomsQuery with empty clear-filters and error retry states plus tests
2026-11-26 | STEP 2.4 | Built room detail left column on /rooms/[id] with useRoomQuery, 16:10 gallery and dynamic lightbox Modal, facility icon tags, 6-line Read more toggle, 404/error states, and tests
2026-11-26 | STEP 2.5 | Built sticky BookingCard on /rooms/[id] with 300 ms debounced useRoomAvailabilityQuery, role-aware Book now actions, mobile 72px bottom bar and Drawer, and tests
2026-11-26 | STEP 2.6 | Built /book/[roomId] Steps 1-2 with fresh availability re-check, Change links, React Hook Form + @hotel/shared guestDetailsSchema validation, sticky 4/12 summary card, sessionStorage bookingDraft persistence, and tests
2026-11-26 | STEP 2.7 | Built /book/[roomId] Step 3 Payment with idempotent POST /bookings + /pay, 2 s status polling and 60 s waiting Alert, NEXT_PUBLIC_SHOW_DEV_PAYMENT simulate buttons, BK-<id> Result with draft reset, 409/422/toast handling, and tests
2026-11-26 | STEP 2.8 | Built /my-bookings with status Tabs in URL, sortable 10-per-page Table and <768px BookingRow cards, 420px detail Drawer, Popconfirm cancel with setQueryData, shared Pay now confirmation hook, and tests
2026-11-26 | STEP 2.9 | Reviewed Phase 2 pages against DESIGN.md, PERFORMANCE.md, and DECISIONS.md, fixed 768px 44px touch targets, centralized mask/focus-ring/pagination tokens, switched booking confirmation to setQueryData, and verified lint, typecheck, tests, and build
2026-11-26 | STEP 3.1 | Built admin /dashboard overview with 4 responsive stat cards, dynamic Recharts sales bar chart, 5-row compact recent bookings table, isolated loading/error states, and unit tests
2026-11-26 | STEP 3.2 | Built /dashboard/bookings for staff and admin with URL-synced status Chips, RangePicker, 300 ms debounced search, 10/20/50 paginated Table and memoized BookingRow mobile cards, 420 px detail Drawer, status actions with Popconfirm, setQueryData cache updates, 409 handling, and tests
2026-11-26 | STEP 3.3 | Built admin /dashboard/rooms table with URL-synced number search, Type and Status filters (with shared schema and mock q/isActive support), 56x40 thumbnails, placeholder Add/Edit modal, Delete Popconfirm with setQueryData cache update, skeleton/empty/error states, and tests
2026-11-26 | STEP 3.4 | Built dynamic 520px RoomFormModal with React Hook Form and createRoomSchema/updateRoomSchema validation, PKR 1,000/1-8 capacity bounds, tags facilities, edit detail pre-fill and Active switch, unsaved Discard Popconfirm, 409 duplicate number error mapping, setQueryData cache upsert, and tests
2026-11-26 | STEP 3.5 | Built ImageUploader in RoomFormModal with 120px dashed dropzone, JPEG/PNG/WebP 5 MB validation, upload-url -> PUT (onUploadProgress 4px green bar) -> save flow (skipping PUT with blob preview in mock mode), 80x60 thumbnails with Cover Tag, PATCH Set as cover, Popconfirm Delete, per-file Retry, and tests
2026-11-27 | STEP 3.6 | Built admin /dashboard/staff table and <768px StaffRow cards with URL-synced 10/20/50 pagination, optional createdAt on User schema/mocks, dynamic StaffFormModal with password rule helper and 409 EMAIL_TAKEN field error, Popconfirm delete, setQueryData cache updates, tests, and webpack build / Vitest config fixes
2026-11-27 | STEP 3.7 | Built admin /dashboard/reports with URL-synced RangePicker presets defaulting to last 30 days, isolated Sales and Occupancy KPI Statistics, dynamic single-color Recharts bar/line charts, 10-row paginated daily tables, per-block skeleton/empty/error states, and tests
2026-11-27 | STEP 3.8 | Created SocketClient abstraction with RealSocket (socket.io-client) and MockSocket (1.5 s staff auto-reply, typing, 2 s call answer), mock REST chat handlers with 3 conversations and 150 cursor-paginated messages, auth-gated SocketProvider wiring events to chatSlice and setQueryData caches, and unit tests
2026-11-27 | STEP 3.9 | Built /chat and /dashboard/chat with guest single-thread create/reuse, staff 320px list and <768px separate screens, TanStack Virtual variable-height thread with 2-minute grouping/date pills/'New messages' pill/cursor history, React.memo ChatMessage, 4-line input bar with Enter/Shift+Enter/debounced typing/optimistic Retry, conversation:read, and tests
2026-11-27 | STEP 3.10 | Built dynamic accessible CallPopup (idle/ringing/connected/ended, 320px bottom-right and mobile sheet, mm:ss timer, Accept/Decline/Mute/End, Escape guard), CallEngine/MockCallEngine interface, callSlice/chatSlice and SocketProvider call signaling wiring, ChatThread Call button and Call ended system pill, and state transition tests
2026-11-27 | STEP 3.11 | Built Redux notifications slice (max 10 newest first, mark all read), accessible header NotificationBell in DashboardShell and PublicHeader with 'No notifications' empty state, SocketProvider top-right chat toast and booking query cache observer, Ant Design notification surface styling fix, and tests
2026-11-27 | STEP 3.12 | Reviewed Phase 3 dashboard pages, call popup, and notification bell against DESIGN.md, DECISIONS.md, and PERFORMANCE.md, fixed differences and feature barrel imports, measured pre-rendered route bundles, and verified lint, typecheck, and 190 Vitest tests
2026-11-28 | STEP 3.13 | manual check passed: guest, staff, and admin pages, chat, call, notifications
2026-11-28 | STEP 4.1 | Added Postgres 16 and Redis 7 Docker Compose setup, .env.example/.env, root DB scripts, and scripts/check-env.ts verification
2026-11-29 | STEP 4.2 | Created @hotel/dev-gateway API and WebSocket proxy with /internal blocking, x-request-id and Pino logging, aggregated /health check, root dev scripts, and Vitest tests
2026-11-29 | STEP 4.3 | Created @hotel/service-kit with Express 5 request augmentation, Pino logger, AppError hierarchy, error/validate/auth/security middlewares, Postgres/Redis/env/health/shutdown helpers, tsup dual build, and 16 Jest tests
2026-11-29 | STEP 4.4 | Created empty @hotel/auth-service Express 5 scaffold on port 3001 with security middleware, graceful shutdown, root dev:services entry, and 4 Supertest tests
2026-11-29 | STEP 4.5 | Configured node-pg-migrate with schema auth migration 001 (users and refresh_tokens), parameterized userModel/refreshTokenModel, argon2 seed-auth script, and 7 transactional DB tests
2026-11-29 | STEP 4.6 | Implemented POST /api/v1/auth/register with registerSchema validation, email lowercasing, argon2 hashing, 409 EMAIL_TAKEN duplicate/race handling, and 6 Supertest/service tests
2026-11-29 | STEP 4.7 | Implemented tokenService (15m JWT, 48-byte sha256 refresh tokens, cookie options) and POST /api/v1/auth/login with equal-timing argon2 verification and 7 Jest/Supertest tests
2026-11-29 | STEP 4.8 | Implemented GET /auth/me, transactional POST /auth/refresh rotation with reuse detection, POST /auth/logout cookie clearing, and 4 Supertest tests
2026-11-29 | STEP 4.9 | Implemented admin-only GET/POST/DELETE /auth/staff endpoints with pagination meta, non-staff 403 guard, token revocation on delete, and 6 Supertest tests
2026-11-29 | STEP 4.10 | Added Redis-backed limiter to @hotel/service-kit and applied TRUST_PROXY and auth rate limits (login, register, refresh, general) with Jest/Supertest tests
2026-11-29 | STEP 4.11 | Served OpenAPI 3.0 Swagger UI docs at /docs from @hotel/shared Zod schemas with ENABLE_DOCS prod guard, cookieAuth scheme, and 3 Supertest tests
2026-11-29 | STEP 4.12 | Reviewed auth-service, service-kit, and dev-gateway against the contract, security, and performance rules, enforced auth and token ownership on POST /auth/logout, verified EXPLAIN index usage and up/down/seed migrations, and passed lint, typecheck, builds, and coverage tests
2026-11-29 | STEP 4.13 | manual check passed: gateway health, register, login, me, refresh, staff, logout
2026-11-29 | STEP 5.1 | Created @hotel/room-service Express 5 scaffold on port 3002 with schema rooms migration 001 (rooms and room_images), parameterized roomModel/imageModel, seed-rooms script, and 13 Jest/Supertest/DB tests
2026-11-29 | STEP 5.2 | Implemented GET /api/v1/rooms and GET /api/v1/rooms/:id with filters, sorting, pagination, admin-only includeInactive, optional JWT auth, EXPLAIN index verification, and 6 Supertest route tests
2026-11-29 | STEP 5.3 | Added fail-open ioredis read caching (60 s list / 120 s detail) for public room queries with sorted/sanitized keys, SCAN-based invalidateRooms(), non-prod x-cache HIT/MISS headers, and 7 cache/fail-open tests
2026-11-29 | STEP 5.4 | Implemented admin POST/PATCH/DELETE /api/v1/rooms endpoints with 409 ROOM_NUMBER_TAKEN handling and invalidateRooms(), internalOnly GET /internal/rooms/:id and /count routes, and 4 Supertest integration tests
2026-11-30 | STEP 5.5 | manual check passed: gateway health, list rooms, get room, create, update, delete
2026-11-30 | STEP 5.6 | Created @hotel/booking-service Express 5 scaffold on port 3003 with schema bookings migration 001 (btree_gist overlap exclusion constraint, bookings, payments), parameterized models, seed-bookings script, and 13 Jest/DB tests
2026-11-30 | STEP 5.7 | Implemented guest-only POST /api/v1/bookings with Idempotency-Key (200 replay and race handling), 2 s/1-retry internal room lookup, transactional insert with 409 ROOM_NOT_AVAILABLE mapping, and 5 Supertest concurrency/validation tests
2026-11-30 | STEP 5.8 | Implemented GET /bookings/my, GET /bookings/:id, GET /bookings (status, dates, BK-<id>/guest ILIKE search), and transactional FOR UPDATE PATCH cancel/status endpoints with joined payment summary and 5 Supertest tests
2026-11-30 | STEP 5.9 | Implemented POST /bookings/:id/pay, raw-body HMAC-SHA256 webhook with transactional confirmation/late-refund/replay handling, non-prod simulate route, lifecycle hook stubs, scripts/fake-payment.ts, and Supertest integration tests
2026-11-30 | STEP 5.10 | Connected room availability across services: booking-service POST /internal/availability, room-service fail-open date filtering with 15 s TTL, GET /rooms/:id/availability pricing endpoint, and stub-based tests for both directions
2026-11-30 | STEP 5.11 | Implemented admin-only GET /bookings/reports/sales and /bookings/reports/occupancy with generate_series zero-day rows, 92-day max range validation, internal active-room count lookup, and 13 Supertest integration tests
2026-11-30 | STEP 5.12 | Reviewed room-service, booking-service, and service-kit against API_CONTRACT, security, and PERFORMANCE.md, added authorize("guest") on POST /bookings/:id/pay and --runInBand for DB test isolation, verified EXPLAIN plans and up/down/seed migrations, and passed lint, typecheck, builds, and coverage tests
2026-11-30 | STEP 5.13 | manual check passed: rooms, bookings, payment webhook, reports, and negative tests
2026-11-30 | STEP 6.1 | Connected frontend auth to real auth-service via Next.js rewrites to dev-gateway, updated env mock modules, added root dev:all script, and verified register, login, route protection, 30s token refresh, and logout
2026-11-30 | STEP 6.2 | Switched rooms module to real room-service API by removing rooms from NEXT_PUBLIC_MOCK_MODULES, verified list, filters, sorting, pagination, detail, availability, and admin CRUD against shared Zod schemas, and passed lint, typecheck, tests, and web build
