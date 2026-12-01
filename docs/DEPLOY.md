# Production Deployment Guide (AWS EC2, RDS, Redis, S3, Nginx, PM2)

This guide walks step-by-step through deploying the **Hotel Booking Platform** on AWS.

> [!NOTE]
> Steps marked **[AWS Console — Manual]** must be performed by you in the AWS Management Console (or DNS provider dashboard). All shell steps include the exact commands and what output you should see.

---

## 1. Architecture & Instance Sizing (Demo vs Production)

- **Compute (EC2):** Ubuntu Server 24.04 LTS (`x86_64`).
  - **Recommended demo size:** `t3.small` (2 vCPU, 2 GB RAM) with a 2 GB swap file, or `t3.medium` (2 vCPU, 4 GB RAM). Next.js production builds (`next build --webpack`) plus 9 PM2 Node processes (`auth-service` x2, `room-service` x2, `booking-service` x2, `chat-service`, `notification-service`, 3 workers, and `web`) exceed 1 GB RAM; **`t2.micro` / `t3.micro` (1 GB RAM) will run out of memory during `pnpm build` unless swap is configured.**
- **Database (RDS):** PostgreSQL 16 (`db.t4g.micro` or `db.t3.micro` for a demo), **private** (no public IP).
- **Cache / Queues (Redis 7):** Either local Redis bound to `127.0.0.1` on the EC2 host (simplest and free for a demo) or Amazon ElastiCache Redis (`cache.t4g.micro`, private).
- **Object Storage (S3):** Private/CORS-enabled S3 bucket for room images (and optional S3 bucket for encrypted/compressed DB backups), accessed by a least-privilege IAM user.

---

## 2. Create the EC2 Security Group & Instance

1. **[AWS Console — Manual]** Open **EC2 -> Security Groups -> Create security group** (name: `hotel-ec2-sg`) in your target VPC and add these **Inbound rules**:
   - **SSH:** Type `SSH`, Port `22`, Source `My IP` (never `0.0.0.0/0`).
   - **HTTP:** Type `HTTP`, Port `80`, Source `0.0.0.0/0` (needed for Certbot HTTP-01 challenges and HTTP->HTTPS redirect).
   - **HTTPS:** Type `HTTPS`, Port `443`, Source `0.0.0.0/0`.
   - *(Optional, only if hosting coturn on this EC2 instance)* Custom UDP/TCP Port `3478` (`0.0.0.0/0`).
   - **What you should see:** The security group summary lists 3 inbound rules (`22` restricted to your `/32` IP, `80`, `443`) and outbound `All traffic`.
2. **[AWS Console — Manual]** Open **EC2 -> Instances -> Launch instance**:
   - **Name:** `hotel-prod-app`
   - **AMI:** `Ubuntu Server 24.04 LTS (HVM), SSD Volume Type`
   - **Instance type:** `t3.small` (or `t3.medium`)
   - **Key pair:** Create or choose an `.pem` key pair (used for `ssh` and GitHub secret `EC2_SSH_KEY`).
   - **Network settings:** Auto-assign public IP `Enable`, attach `hotel-ec2-sg`.
   - **Storage:** `20 GiB gp3` root volume.
   - **What you should see:** Instance state transitions to `Running` with a Public IPv4 address (consider attaching an **EC2 Elastic IP** so the IP never changes on stop/start).
3. Connect from your local machine to confirm SSH works:
   ```bash
   ssh -i /path/to/your-key.pem ubuntu@<EC2_PUBLIC_IP>
   ```
   - **What you should see:** An Ubuntu shell prompt `ubuntu@ip-...:~$`.

---

## 3. Install System Packages on EC2 (Node 22, pnpm, Nginx, PM2, Certbot, pg_dump)

Run all commands in this section over SSH on the EC2 instance.

1. Update OS packages and install build tools, Nginx, Certbot, Redis (if hosting Redis on EC2), and PostgreSQL client tools (`pg_dump` / `pg_restore` required by `scripts/backup-db.ts` and `scripts/restore-db.ts`):
   ```bash
   sudo apt-get update && sudo apt-get upgrade -y
   sudo apt-get install -y curl git unzip build-essential nginx certbot python3-certbot-nginx postgresql-client
   ```
   - **What you should see:** Packages install cleanly without dpkg errors; `pg_dump --version` prints `pg_dump (PostgreSQL) 16...` (or newer).
2. Add a 2 GB swap file if running on a 2 GB RAM (`t3.small`) instance so `pnpm build` never OOMs:
   ```bash
   sudo fallocate -l 2G /swapfile
   sudo chmod 600 /swapfile
   sudo mkswap /swapfile
   sudo swapon /swapfile
   echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
   free -h
   ```
   - **What you should see:** `Swap: 2.0Gi` shown in `free -h`.
3. Install **Node.js 22 LTS** via NodeSource, **pnpm 12**, and **PM2**:
   ```bash
   curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
   sudo apt-get install -y nodejs
   sudo npm install -g pnpm@12 pm2
   node -v && pnpm -v && pm2 -v
   ```
   - **What you should see:** `v22.x.x`, `12.x.x`, and the PM2 version number (e.g. `5.x` or `6.x`).
4. *(If using local Redis on EC2 instead of ElastiCache)* Install and verify Redis 7 bound to `127.0.0.1`:
   ```bash
   sudo apt-get install -y redis-server
   sudo systemctl enable --now redis-server
   redis-cli ping
   ```
   - **What you should see:** `PONG`.

---

## 4. Create RDS PostgreSQL (Private)

1. **[AWS Console — Manual]** Open **EC2 -> Security Groups -> Create security group** (name: `hotel-rds-sg`) in the **same VPC** as your EC2 instance:
   - Add **1 Inbound rule**: Type `PostgreSQL`, Port `5432`, Source `hotel-ec2-sg` (select the EC2 security group ID, **never** `0.0.0.0/0`).
   - **What you should see:** Inbound rule `TCP 5432 <- sg-... (hotel-ec2-sg)`.
2. **[AWS Console — Manual]** Open **RDS -> Databases -> Create database**:
   - **Creation method:** Standard create -> **PostgreSQL** (`PostgreSQL 16.x`)
   - **Templates:** Free tier (or Dev/Test) -> instance class `db.t4g.micro`
   - **DB instance identifier:** `hotel-prod-db`
   - **Master username:** `hotel` (or `postgres`, matching your `DATABASE_URL`)
   - **Master password:** Generate a strong password and store it safely
   - **Initial database name** (under *Additional configuration*): `hotel`
   - **Connectivity -> Public access:** **`No`** (private)
   - **VPC security group:** Choose existing -> `hotel-rds-sg` (remove `default`)
   - **What you should see:** Status changes from `Creating` to `Available`. Copy the **Endpoint** (e.g. `hotel-prod-db.xxxx.us-east-1.rds.amazonaws.com`).
3. Verify connectivity from the EC2 shell:
   ```bash
   psql "postgresql://hotel:<DB_PASSWORD>@<RDS_ENDPOINT>:5432/hotel?sslmode=require" -c "SELECT version();"
   ```
   - **What you should see:** `PostgreSQL 16...` row returned.

---

## 5. Redis Option B: Amazon ElastiCache (Skip if Using Local EC2 Redis)

If you installed Redis on EC2 in Section 3 step 4, skip this section (`REDIS_URL=redis://127.0.0.1:6379`).

1. **[AWS Console — Manual]** Create security group `hotel-redis-sg` allowing TCP `6379` **only** from `hotel-ec2-sg`.
2. **[AWS Console — Manual]** Open **ElastiCache -> Redis OSS caches -> Create cache**:
   - **Deployment option:** Design your own cache -> Cluster mode disabled
   - **Node type:** `cache.t4g.micro`, **Number of replicas:** `0` (demo)
   - **Security group:** `hotel-redis-sg`
   - **What you should see:** Cache status becomes `Available` with a Primary Endpoint (`<host>:6379`).
3. Verify from EC2 (`sudo apt-get install -y redis-tools`):
   ```bash
   redis-cli -h <ELASTICACHE_ENDPOINT> -p 6379 ping
   ```
   - **What you should see:** `PONG`.

---

## 6. Create S3 Bucket & Least-Privilege IAM User

1. **[AWS Console — Manual]** Open **S3 -> Create bucket**:
   - **Bucket name:** Globally unique name, e.g. `hotel-prod-images-<account-id>`
   - **AWS Region:** Same region as EC2 (e.g. `us-east-1`)
   - **Block Public Access:** Keep **Block all public access** enabled if serving through signed/CloudFront URLs, OR if serving `IMAGE_BASE_URL=https://<bucket>.s3.<region>.amazonaws.com` directly for `room_images`, uncheck only *Block public access granted through new public bucket policies* and attach a read-only `s3:GetObject` policy on `arn:aws:s3:::<bucket>/rooms/*`.
   - *(Optional for off-server DB backups)* Create a second **fully private** bucket `hotel-prod-backups-<account-id>` with **Block all public access** ON and `BACKUP_S3_BUCKET` pointing to it.
2. **[AWS Console — Manual]** Under your image bucket -> **Permissions -> Cross-origin resource sharing (CORS)**, paste (replacing `https://hotel.example.com` with your real `APP_URL`):
   ```json
   [
     {
       "AllowedHeaders": ["*"],
       "AllowedMethods": ["GET", "HEAD", "PUT"],
       "AllowedOrigins": ["https://hotel.example.com"],
       "ExposeHeaders": ["ETag"],
       "MaxAgeSeconds": 3000
     }
   ]
   ```
   - **What you should see:** CORS configuration saved cleanly (required so admin browser presigned `PUT` uploads succeed).
3. **[AWS Console — Manual]** Open **IAM -> Policies -> Create policy -> JSON** (replace `<IMAGE_BUCKET>` and optional `<BACKUP_BUCKET>`):
   ```json
   {
     "Version": "2012-10-17",
     "Statement": [
       {
         "Sid": "RoomImagesBucket",
         "Effect": "Allow",
         "Action": ["s3:ListBucket", "s3:GetBucketLocation"],
         "Resource": "arn:aws:s3:::<IMAGE_BUCKET>"
       },
       {
         "Sid": "RoomImagesObjects",
         "Effect": "Allow",
         "Action": ["s3:PutObject", "s3:GetObject", "s3:DeleteObject", "s3:HeadObject"],
         "Resource": "arn:aws:s3:::<IMAGE_BUCKET>/*"
       },
       {
         "Sid": "DbBackupsBucket",
         "Effect": "Allow",
         "Action": ["s3:HeadBucket", "s3:ListBucket", "s3:PutObject"],
         "Resource": [
           "arn:aws:s3:::<BACKUP_BUCKET>",
           "arn:aws:s3:::<BACKUP_BUCKET>/*"
         ]
       }
     ]
   }
   ```
4. **[AWS Console — Manual]** Open **IAM -> Users -> Create user** (name: `hotel-app-s3`, no console access):
   - Attach the custom policy created above directly.
   - Open the user -> **Security credentials -> Create access key** (`Application running outside AWS`).
   - Save the **Access key ID** (`S3_ACCESS_KEY`) and **Secret access key** (`S3_SECRET_KEY`).
   - **What you should see:** IAM user created with only the single scoped S3 policy attached.

---

## 7. Domain & HTTPS (Nginx + Certbot)

1. **[DNS Provider / Route 53 — Manual]** Create an `A` record for your domain (e.g. `hotel.example.com`) pointing to your EC2 Public / Elastic IP.
   - Wait for propagation and verify on EC2:
     ```bash
     dig +short hotel.example.com
     ```
   - **What you should see:** Your EC2 public IPv4 address.
2. Create the Nginx server config on EC2 (`/etc/nginx/sites-available/hotel.conf`) adapted from [`infra/nginx/nginx.conf`](file:///d:/hotel-management/infra/nginx/nginx.conf) for host PM2 upstreams (`127.0.0.1:3000..3005`):
   ```nginx
   limit_req_zone $binary_remote_addr zone=api_limit:10m rate=20r/s;

   map $http_x_request_id $resolved_request_id {
     default $http_x_request_id;
     ""      $request_id;
   }

   map $http_upgrade $connection_upgrade {
     default upgrade;
     ""      close;
   }

   server {
     listen 80;
     listen [::]:80;
     server_name hotel.example.com;

     client_max_body_size 2m;

     gzip on;
     gzip_comp_level 5;
     gzip_min_length 256;
     gzip_types application/json text/plain text/css application/javascript application/xml text/xml;

     add_header X-Frame-Options "SAMEORIGIN" always;
     add_header X-Content-Type-Options "nosniff" always;
     add_header Referrer-Policy "strict-origin-when-cross-origin" always;
     add_header Permissions-Policy "camera=(), microphone=(self), geolocation=()" always;
     add_header X-Request-Id $resolved_request_id always;

     proxy_http_version 1.1;
     proxy_connect_timeout 5s;
     proxy_send_timeout 30s;
     proxy_read_timeout 30s;
     proxy_set_header Host $http_host;
     proxy_set_header X-Real-IP $remote_addr;
     proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
     proxy_set_header X-Forwarded-Proto $scheme;
     proxy_set_header X-Request-Id $resolved_request_id;

     location = /health {
       access_log off;
       default_type application/json;
       return 200 '{"status":"ok","service":"nginx"}';
     }

     location ^~ /internal {
       default_type application/json;
       return 404 '{"success":false,"error":{"code":"NOT_FOUND","message":"Route not found"}}';
     }

     location ^~ /api/v1/auth {
       limit_req zone=api_limit burst=40 nodelay;
       proxy_pass http://127.0.0.1:3001;
     }
     location ^~ /api/v1/rooms {
       limit_req zone=api_limit burst=40 nodelay;
       proxy_pass http://127.0.0.1:3002;
     }
     location ^~ /api/v1/bookings {
       limit_req zone=api_limit burst=40 nodelay;
       proxy_pass http://127.0.0.1:3003;
     }
     location ^~ /api/v1/chat {
       limit_req zone=api_limit burst=40 nodelay;
       proxy_pass http://127.0.0.1:3004;
     }
     location ^~ /api/v1/notifications {
       limit_req zone=api_limit burst=40 nodelay;
       proxy_pass http://127.0.0.1:3005;
     }

     location ^~ /socket.io {
       proxy_set_header Upgrade $http_upgrade;
       proxy_set_header Connection $connection_upgrade;
       proxy_read_timeout 60s;
       proxy_pass http://127.0.0.1:3004;
     }

     location ^~ /_next/static/ {
       proxy_pass http://127.0.0.1:3000;
       add_header Cache-Control "public, max-age=31536000, immutable" always;
     }

     location / {
       proxy_pass http://127.0.0.1:3000;
     }
   }
   ```
3. Enable the site and test Nginx syntax:
   ```bash
   sudo ln -s /etc/nginx/sites-available/hotel.conf /etc/nginx/sites-enabled/hotel.conf
   sudo rm -f /etc/nginx/sites-enabled/default
   sudo nginx -t && sudo systemctl reload nginx
   ```
   - **What you should see:** `nginx: configuration file /etc/nginx/nginx.conf test is successful`.
4. Issue the TLS certificate with Certbot (this automatically enables HTTPS on `443` and redirects HTTP `80` to HTTPS):
   ```bash
   sudo certbot --nginx -d hotel.example.com --email admin@hotel.example.com --agree-tos --no-eff-email --redirect
   sudo certbot renew --dry-run
   ```
   - **What you should see:** `Successfully received certificate` and `Congratulations, all simulated renewals succeeded`.

---

## 8. Clone Repository & Create Server Environment Files

1. Clone the repository under `/var/www/hotel-management` owned by `ubuntu`:
   ```bash
   sudo mkdir -p /var/www/hotel-management
   sudo chown ubuntu:ubuntu /var/www/hotel-management
   git clone <YOUR_GITHUB_REPO_URL> /var/www/hotel-management
   cd /var/www/hotel-management
   ```
2. Generate strong secrets and VAPID keys:
   ```bash
   pnpm install --frozen-lockfile
   openssl rand -hex 32   # repeat 5 times for JWT_ACCESS_SECRET, JWT_REFRESH_SECRET, INTERNAL_KEY, PAYMENT_WEBHOOK_SECRET, TURN_SECRET
   pnpm vapid:generate
   ```
   - **What you should see:** 64-character hex secrets and a `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` pair.
3. Create `/var/www/hotel-management/.env` with `chmod 600` (see [`.env.prod.example`](file:///d:/hotel-management/.env.prod.example)):
   ```bash
   cat > /var/www/hotel-management/.env <<'EOF'
   NODE_ENV=production

   DATABASE_URL=postgresql://hotel:<DB_PASSWORD>@<RDS_ENDPOINT>:5432/hotel?sslmode=require
   REDIS_URL=redis://127.0.0.1:6379

   JWT_ACCESS_SECRET=<generated-64-hex>
   JWT_REFRESH_SECRET=<generated-64-hex>
   JWT_ACCESS_TTL=15m
   INTERNAL_KEY=<generated-64-hex>
   PAYMENT_WEBHOOK_SECRET=<generated-64-hex>

   TURN_SECRET=<generated-64-hex>
   STUN_URL=stun:hotel.example.com:3478
   TURN_URL=turn:hotel.example.com:3478
   TURN_TTL_SECONDS=3600

   SMTP_HOST=<your-smtp-host>
   SMTP_PORT=587
   SMTP_FROM=noreply@hotel.example.com

   VAPID_PUBLIC_KEY=<from-vapid-generate>
   VAPID_PRIVATE_KEY=<from-vapid-generate>
   VAPID_SUBJECT=mailto:admin@hotel.example.com

   S3_ENDPOINT=https://s3.us-east-1.amazonaws.com
   S3_BUCKET=<IMAGE_BUCKET>
   S3_REGION=us-east-1
   S3_ACCESS_KEY=<iam-access-key>
   S3_SECRET_KEY=<iam-secret-key>
   IMAGE_BASE_URL=https://<IMAGE_BUCKET>.s3.us-east-1.amazonaws.com

   BACKUP_S3_BUCKET=<BACKUP_BUCKET>
   BACKUP_S3_PREFIX=db-backups/

   ALLOWED_ORIGINS=https://hotel.example.com
   TRUST_PROXY=1
   ENABLE_DOCS=false
   LOG_LEVEL=info
   SENTRY_DSN=
   SENTRY_RELEASE=

   GATEWAY_PORT=8080
   AUTH_SERVICE_PORT=3001
   ROOM_SERVICE_PORT=3002
   BOOKING_SERVICE_PORT=3003
   CHAT_SERVICE_PORT=3004
   NOTIFICATION_SERVICE_PORT=3005

   NEXT_PUBLIC_USE_MOCKS=false
   NEXT_PUBLIC_MOCK_MODULES=
   NEXT_PUBLIC_API_URL=/api/v1
   NEXT_PUBLIC_SOCKET_URL=https://hotel.example.com
   NEXT_PUBLIC_IMAGE_BASE_URL=https://<IMAGE_BUCKET>.s3.us-east-1.amazonaws.com
   NEXT_PUBLIC_SHOW_DEV_PAYMENT=false
   NEXT_PUBLIC_SENTRY_DSN=
   GATEWAY_URL=http://127.0.0.1:8080
   EOF
   chmod 600 /var/www/hotel-management/.env
   ```
4. Symlink `/var/www/hotel-management/.env` to `apps/web/.env.production.local` so `next build` and `next start` always receive the `NEXT_PUBLIC_*` variables:
   ```bash
   ln -sf /var/www/hotel-management/.env /var/www/hotel-management/apps/web/.env.production.local
   ```
   - **What you should see:** `ls -l .env apps/web/.env.production.local` shows `.env` mode `-rw-------` and the symlink in `apps/web/`.

---

## 9. First Deploy, Migrations, Seed & PM2 Startup

1. Export `.env` into the shell, build all packages/services/web, and run migrations across all 5 service schemas:
   ```bash
   cd /var/www/hotel-management
   set -a && source .env && set +a
   pnpm build

   pnpm --filter @hotel/auth-service migrate:up
   pnpm --filter @hotel/room-service migrate:up
   pnpm --filter @hotel/booking-service migrate:up
   pnpm --filter @hotel/chat-service migrate:up
   pnpm --filter @hotel/notification-service migrate:up
   ```
   - **What you should see:** Each `tsup` build and `next build --webpack` succeeds, and each `migrate:up` prints applied migrations without errors.
2. Seed initial admin/staff/demo accounts and initial rooms (change demo passwords immediately after first login):
   ```bash
   pnpm seed:auth
   pnpm seed:rooms
   ```
3. Start all apps in [`infra/pm2/ecosystem.config.js`](file:///d:/hotel-management/infra/pm2/ecosystem.config.js) and configure boot persistence:
   ```bash
   mkdir -p /var/www/hotel-management/logs
   pm2 start infra/pm2/ecosystem.config.js --update-env
   pm2 save
   pm2 startup systemd -u ubuntu --hp /home/ubuntu
   # Run the exact `sudo env PATH=...` command printed by `pm2 startup` above
   pm2 status
   ```
   - **What you should see:** All 9 PM2 entries (`auth-service` x2, `room-service` x2, `room-worker`, `booking-service` x2, `booking-worker`, `chat-service`, `notification-service`, `notification-worker`, `web`) show status `online`.
4. Verify external HTTPS health and rooms API:
   ```bash
   curl -fsS https://hotel.example.com/health
   curl -fsS "https://hotel.example.com/api/v1/rooms?limit=2"
   ```
   - **What you should see:** `{"status":"ok","service":"nginx"}` and JSON `{"success":true,"data":[...]}`.
5. Configure GitHub Actions CD ([`.github/workflows/deploy.yml`](file:///d:/hotel-management/.github/workflows/deploy.yml)):
   - **[AWS / GitHub Console — Manual]** Add repository secrets `EC2_HOST`, `EC2_USER` (`ubuntu`), `EC2_SSH_KEY` (private `.pem`), and repository variables `APP_URL` (`https://hotel.example.com`), `APP_DIR` (`/var/www/hotel-management`).

---

## 10. Automated Database Backups (Cron)

1. Test a manual backup once (`BACKUP_S3_BUCKET` in `.env` enables off-server S3 upload in addition to local 14-day pruning in `./backups`):
   ```bash
   cd /var/www/hotel-management
   set -a && source .env && set +a
   pnpm backup:db
   ```
   - **What you should see:** `[backup:db] Completed: hotel-backup-...dump` and `[backup:db] Uploaded archive to s3://...`.
2. Add a daily `02:30 UTC` cron entry via `crontab -e`:
   ```cron
   30 2 * * * cd /var/www/hotel-management && /bin/bash -lc 'set -a && source .env && set +a && pnpm backup:db >> logs/backup-cron.log 2>&1'
   ```
   - **What you should see:** `crontab -l` lists the scheduled line; verify `logs/backup-cron.log` after the next run.

---

## 11. Cost Warning & Teardown Steps

> [!WARNING]
> **AWS Cost Warning:** Even small demo resources incur continuous hourly and per-GB charges once Free Tier hours expire (~USD \$20–\$55/month depending on region and instance size: `t3.small` EC2 ~\$15/mo, `db.t4g.micro` RDS ~\$12–15/mo, `cache.t4g.micro` ElastiCache ~\$12/mo if used, EBS storage, and unattached Elastic IPs). Create a billing alarm in **[AWS Console — Manual] AWS Billing -> Budgets -> Create budget** (monthly threshold e.g. `\$10`) before leaving this stack running.

To tear everything down and stop all AWS billing when finished testing:

1. Remove PM2 processes and backups/cron on EC2 (if preserving anything, copy `.dump` files locally first):
   ```bash
   pm2 delete all && pm2 save --force
   ```
2. **[AWS Console — Manual]** Delete the **ElastiCache cluster** (if created).
3. **[AWS Console — Manual]** Delete the **RDS instance** (`hotel-prod-db`): Actions -> Delete -> uncheck *Create final snapshot* (if disposable demo) -> confirm `delete me`.
4. **[AWS Console — Manual]** Empty and delete the **S3 buckets** (`hotel-prod-images-...` and `hotel-prod-backups-...`).
5. **[AWS Console — Manual]** Delete the **IAM user** (`hotel-app-s3`) and custom S3 IAM policy.
6. **[AWS Console — Manual]** Terminate the **EC2 instance** (`hotel-prod-app`) and **Release** any allocated **Elastic IP** (unattached Elastic IPs are billed hourly).
7. **[AWS Console — Manual]** Delete the custom Security Groups (`hotel-rds-sg`, `hotel-redis-sg`, `hotel-ec2-sg`) and remove the DNS `A` record.
   - **What you should see:** Zero running instances under EC2/RDS/ElastiCache, empty S3 bucket list, and zero unattached Elastic IPs under **EC2 -> Network & Security -> Elastic IPs**.
