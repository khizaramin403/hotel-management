# System Architecture

The **Hotel Booking Platform** is structured as a modular monorepo with a Next.js frontend and five domain-isolated backend services sharing Zod contracts (`@hotel/shared`) and common infrastructure middleware (`@hotel/service-kit`).

---

## 1. Services & Data Ownership

Each backend service owns an isolated PostgreSQL schema inside the `hotel` database and communicates across service boundaries only through authenticated `/internal/*` HTTP calls (`x-internal-key`, 2 s timeout, 1 retry) or Redis-backed BullMQ queues — never via cross-schema SQL queries.

| Service | Port | Schema & Tables | Key Responsibilities & Storage Details |
| :--- | :---: | :--- | :--- |
| **auth-service** | `3001` | `auth.users`, `auth.refresh_tokens` | Registration, Argon2id password hashing, 15m JWT access cookies, 7d SHA-256 hashed refresh rotation with reuse detection, admin staff management. |
| **room-service** | `3002` | `rooms.rooms`, `rooms.room_images` | Public room catalog, Redis read-through cache (`60 s` list, `120 s` detail, `15 s` availability), admin room CRUD, S3/MinIO presigned `PUT` URLs (`max 5 MB`, `max 10` images/room), internal room metadata/count APIs, `image.resize` producer. |
| **booking-service** | `3003` | `bookings.bookings`, `bookings.payments` | Guest bookings with `Idempotency-Key` `(user_id, idempotency_key)` uniqueness, PostgreSQL `btree_gist` exclusion constraint (`EXCLUDE USING gist`) preventing overlapping active bookings, payments, HMAC-SHA256 webhooks, staff status transitions, sales/occupancy reports, internal availability lookup, `booking.expire` & notification producers. |
| **chat-service** | `3004` | `chat.conversations`, `chat.messages`, `chat.conversation_reads` | REST conversation & cursor history (`?cursor=&limit=30`), Socket.IO real-time messaging (`@socket.io/redis-adapter`), typing/read state, WebRTC call signaling (`call:offer`/`answer`/`ice`/`reject`/`end`) with busy guard, ephemeral HMAC TURN credentials (`GET /chat/ice-servers`), `chat.message` push producer. |
| **notification-service** | `3005` | `notifications.push_subscriptions` | VAPID public key + user-scoped push subscription REST endpoints; worker processes email (`nodemailer`) and Web Push (`web-push`) jobs with `404`/`410` stale subscription cleanup. |
| **web** (`apps/web`) | `3000` | Client Redux + TanStack Query | Next.js 16 App Router UI; proxies `/api/v1/*` to gateway in dev, serves behind Nginx in production. |

---

## 2. Core Request Flows

### 2.1 Authentication & Token Rotation

```mermaid
sequenceDiagram
  participant U as "Browser"
  participant G as "Gateway / Nginx"
  participant A as "auth-service"
  participant DB as "Postgres (auth schema)"

  U->>G: "POST /api/v1/auth/login"
  G->>A: "Forward with X-Request-Id"
  A->>DB: "SELECT user by lower(email)"
  A->>A: "Argon2 verify (or DUMMY_PASSWORD_HASH)"
  A->>DB: "INSERT sha256(refreshToken) into auth.refresh_tokens"
  A-->>U: "200 { user } + Set-Cookie access_token (Path=/) & refresh_token (Path=/api/v1/auth)"
  Note over U,A: "On 401 TOKEN_EXPIRED, Axios interceptor queues concurrent calls and calls POST /auth/refresh once, rotating refresh_token and revoking reused tokens"
```

### 2.2 Booking Creation & Expiry Hold

```mermaid
sequenceDiagram
  participant U as "Guest Browser"
  participant B as "booking-service"
  participant R as "room-service (/internal)"
  participant DB as "Postgres (bookings schema)"
  participant Q as "BullMQ (maintenance)"

  U->>B: "POST /api/v1/bookings + Idempotency-Key"
  B->>DB: "Check existing (user_id, idempotency_key)"
  B->>R: "GET /internal/rooms/:id (2s timeout, 1 retry, x-internal-key)"
  R-->>B: "Room pricePerNight, capacity, isActive"
  B->>DB: "BEGIN -> INSERT pending booking (expires_at = now + 15m)"
  Note over DB: "btree_gist EXCLUDE constraint rejects overlapping active dates -> 409 ROOM_NOT_AVAILABLE"
  B->>Q: "Enqueue booking.expire (jobId=expire:<id>, delay=15m)"
  B-->>U: "201 Booking (status: pending)"
```

### 2.3 Payment & Signed Webhook Confirmation

1. Guest initiates checkout via `POST /api/v1/bookings/:id/pay` (ownership enforced), creating a `pending` row in `bookings.payments`.
2. Payment provider calls `POST /api/v1/bookings/webhooks/payment` with raw JSON body and `x-signature` HMAC-SHA256 digest.
3. `booking-service` uses `express.raw` to preserve exact bytes, validates `x-signature` using `crypto.timingSafeEqual`, and verifies the payload with `paymentWebhookSchema`.
4. Inside a database transaction (`FOR UPDATE`), `booking-service` updates payment status:
   - Duplicate/already-processed events return `200 { received: true }` as an idempotent no-op.
   - `paid` on a `pending` booking marks the booking `confirmed`, clears `expires_at`, removes the delayed `expire:<bookingId>` BullMQ job, and enqueues `booking.confirmed` to the `notifications` queue.
   - `paid` arriving after a booking already expired/cancelled marks the payment `refunded` to prevent late double-confirmation.

---

## 3. Realtime Chat & WebRTC Audio Flow

- **Socket.IO Transport:** Clients connect to `/socket.io` on the gateway origin with `withCredentials: true`. `chat-service` verifies the `access_token` cookie during the handshake, joins `user:<id>`, conversation rooms, and `staff` rooms, and broadcasts via `@socket.io/redis-adapter` so events sync across multiple Node processes.
- **Messaging & Offline Push:** `message:send` is rate-limited (`30` messages/min per user), persists to `chat.messages`, emits `message:new` + `conversation:updated`, and enqueues `chat.message` to BullMQ when recipients have no active sockets in the target room.
- **WebRTC Calling:** Clients fetch ephemeral HMAC-SHA1 TURN credentials from `GET /api/v1/chat/ice-servers` and exchange SDP/ICE messages over Socket.IO (`call:offer`, `call:answer`, `call:ice`, `call:reject`, `call:end`) while `coturn` (`:3478` UDP/TCP) relays audio when NAT/firewalls block direct peer-to-peer paths. On call completion, `chat-service` persists a `Call ended mm:ss` system message.

---

## 4. Background Queues & Workers

| Queue | Job Name | Producer | Worker App | Purpose & Reliability |
| :--- | :--- | :--- | :--- | :--- |
| `notifications` | `booking.confirmed` | `booking-service` | `notification-worker` | Sends confirmation email + Web Push notifications (3 attempts, exponential backoff). |
| `notifications` | `booking.cancelled` | `booking-service` | `notification-worker` | Sends booking cancellation email (`booking-worker` also triggers on expiry). |
| `notifications` | `chat.message` | `chat-service` | `notification-worker` | Sends Web Push for offline chat recipients; deletes invalid subscriptions on `404`/`410`. |
| `maintenance` | `booking.expire` | `booking-service` | `booking-worker` | Cancels unpaid `pending` bookings after 15 minutes (`FOR UPDATE`) plus a 5-minute safety sweep. |
| `maintenance` | `image.resize` | `room-service` | `room-worker` | Downloads original S3 object, generates 400 / 800 / 1600 px WebP variants with `immutable` cache headers, updates `processed = true`. |

All HTTP services and workers implement ordered `SIGTERM`/`SIGINT` graceful shutdown via `@hotel/service-kit` (`registerShutdown`), closing HTTP/Socket servers, BullMQ workers/queues, Redis clients, and PostgreSQL pools cleanly, and expose dependency health on `GET /health`.

---

## 5. Security Model

- **Edge & Browser Protections:** Nginx terminates public traffic (`client_max_body_size 2m`, `20 r/s` API `limit_req` with `burst 40`, security headers, gzip, `/internal` blocked with `404`). Next.js enforces a strict `Content-Security-Policy` (`object-src 'none'`, `frame-ancestors 'self'`, `'unsafe-eval'` stripped in production).
- **Transport, Cookies & CSRF Defense:** `httpOnly`, `SameSite=Lax`, `Secure` (production) cookies; strict `ALLOWED_ORIGINS` CORS; and `originCheck` middleware rejecting cross-origin `POST`/`PUT`/`PATCH`/`DELETE` requests with `403 FORBIDDEN`.
- **Service Auth, Authorization & Ownership:** Stateless JWT middleware (`authenticate`), role enforcement (`authorize`), explicit user ownership checks on every guest route (`GET/PATCH /bookings/:id`, `POST /bookings/:id/pay`, `/chat/conversations/:id/*`, `DELETE /notifications/push/subscribe`, user-scoped `Idempotency-Key`), and timing-safe HMAC/internal-key checks (`crypto.timingSafeEqual`).
- **Input, SQL & Upload Safety:** Every endpoint validates params/query/body against `@hotel/shared` Zod schemas; all SQL uses parameterized queries (`$1`, `$2`); S3 uploads enforce 5 MB max size, max 10 images/room, and JPEG/PNG/WebP allowlists.
- **Abuse & Observability:** Redis-backed rate limiters on auth endpoints (`login` IP+email, `register`, `refresh`), webhook/simulate routes, and Socket.IO messages. Pino logs carry `x-request-id` and redact `authorization`, `cookie`, and password fields; Sentry captures errors with secret/PII scrubbing when DSN is configured.

---

## 6. Scalability Notes

### Implemented in Code Today
- **Stateless API horizontal scaling:** No in-memory session state (`JWT` cookies + Redis rate-limit store + Redis room cache); [`infra/pm2/ecosystem.config.js`](../infra/pm2/ecosystem.config.js) configures cluster mode (`instances: 2`) for `auth-service`, `room-service`, and `booking-service`.
- **Socket.IO multi-instance pub/sub:** `@socket.io/redis-adapter` synchronizes room broadcasts and presence checks across multiple `chat-service` workers/nodes.
- **Asynchronous offload:** Image resizing (`sharp`), email delivery, Web Push, and booking expiry run out-of-band in BullMQ worker processes (`room-worker`, `booking-worker`, `notification-worker`).
- **Database & Cache efficiency:** Single shared `pg.Pool` (`max: 10`) per service, indexed list/lookup queries (`EXPLAIN`-verified), and fail-open Redis caching (`GET /rooms` cached measured p95: `7.87 ms`, `POST /bookings` measured p95: `43.08 ms`).
- **Asset & bundle optimization:** Pre-generated `400`/`800`/`1600 px` WebP variants cached `immutable`, Next.js `/_next/static/` 1-year caching, dynamic imports for heavy client modules (`Recharts`, `CallPopup`, modals).

### Design-Only (Not Provisioned in This Repository)
- **PostgreSQL Read Replicas:** Separating read-only catalog (`GET /rooms`) and reporting (`GET /bookings/reports/*`) pools onto RDS read replicas when write concurrency increases.
- **CDN Edge Caching:** Placing CloudFront (or Cloudflare CDN) in front of S3 room images and static Next.js assets for global low-latency delivery.
- **Multi-Node Auto Scaling & ALB:** Running multiple EC2/ECS targets behind an AWS Application Load Balancer with sticky sessions enabled for `/socket.io` handshakes and managed ElastiCache Redis Multi-AZ failover.
