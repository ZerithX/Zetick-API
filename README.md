# Ticket — backend tiket event dengan kuota terbatas

Backend penjualan tiket event kecil: kuota terbatas, banyak pembeli di menit yang sama,
pembayaran disimulasikan. Fokus utamanya **kebenaran di bawah konkurensi**: kuota tidak
pernah terjual lebih, pesanan kedaluwarsa 15 menit, maks 4 tiket per pembeli per event, dan
satu pesanan tidak pernah menerbitkan tiket dua kali.

**Stack:** Bun 1.3 · Hono · TypeScript · Drizzle ORM · PostgreSQL 18 · nginx (gateway, 3 replika
API) · zod · JWT · GitHub Actions → GHCR. Alasan setiap keputusan ada di [DECISIONS.md](DECISIONS.md).

- [Ticket — backend tiket event dengan kuota terbatas](#ticket--backend-tiket-event-dengan-kuota-terbatas)
  - [Menjalankan](#menjalankan)
  - [Gateway nginx](#gateway-nginx)
  - [Coba alurnya (curl)](#coba-alurnya-curl)
  - [Cara menandai pesanan lunas](#cara-menandai-pesanan-lunas)
    - [1. Endpoint (paling cepat untuk dicoba)](#1-endpoint-paling-cepat-untuk-dicoba)
    - [2. Skrip yang meniru penyedia pembayaran (webhook bertanda tangan)](#2-skrip-yang-meniru-penyedia-pembayaran-webhook-bertanda-tangan)
    - [3. Webhook langsung (seperti penyedia sungguhan)](#3-webhook-langsung-seperti-penyedia-sungguhan)
  - [Test](#test)
  - [Bukti: 200 pesanan bersamaan untuk 100 kursi](#bukti-200-pesanan-bersamaan-untuk-100-kursi)
  - [API](#api)
  - [CI/CD](#cicd)
  - [Konfigurasi](#konfigurasi)
  - [Struktur repo](#struktur-repo)

---

## Menjalankan

Prasyarat: **Docker** (dengan Docker Compose v2). Tidak perlu Bun atau Postgres di mesin.

```bash
cp .env.example .env        # sekali saja; ganti secret-nya untuk selain demo lokal
docker compose up --build
```

`docker-compose.yml` **tidak berisi kredensial atau setting yang di-hardcode**: semuanya
dibaca dari `.env` (yang di-ignore git). Kalau `.env` belum ada, compose langsung berhenti
dengan pesan seperti `required variable POSTGRES_USER is missing a value: set in .env`
alih-alih jalan dengan password kosong. Untuk secret sungguhan: `openssl rand -hex 32`.

`docker compose up --build` menjalankan:

```
client ──► nginx :8080 ──► api × 3 replika ──► db (PostgreSQL 18)
             /api/*         (tanpa port host)
```

| Service | Alamat | Isi |
|---|---|---|
| `nginx` | **http://localhost:8080/api/** | satu-satunya pintu masuk: load balancing, rate limit, header keamanan |
| `api` × 3 | internal saja (`api:3000`) | API; tidak bisa diakses langsung dari host |
| `migrate` | (sekali jalan, lalu exit 0) | **migrasi schema** + **seed akun organizer**, sebelum replika API start |
| `db` | `127.0.0.1:5433` | PostgreSQL 18 (user/password/db dari `.env`); hanya dari localhost, untuk `bun test` |

Cek: `curl http://localhost:8080/api/health` → `{"status":"ok"}`

**Akun bawaan**

| Peran | Cara dapat |
|---|---|
| ORGANIZER | `ORGANIZER_EMAIL` / `ORGANIZER_PASSWORD` di `.env` (dibuat oleh seed; contoh: `organizer@example.com` / `change-me-organizer-password`) |
| BUYER | daftar sendiri lewat `POST /auth/register` |

Berhenti: `docker compose down` (data tetap) · reset total: `docker compose down -v`.
Port bentrok atau ingin jumlah replika lain? Ubah `HTTP_PORT`, `DB_PORT`, `API_REPLICAS` di `.env`
(atau sekali jalan: `API_REPLICAS=5 docker compose up --build`).

> Mengganti `POSTGRES_PASSWORD` setelah volume database terbentuk tidak mengubah password
> database lama. Jalankan `docker compose down -v` dulu (menghapus data demo).

---

## Gateway nginx

Konfigurasi: [`nginx/nginx.conf`](nginx/nginx.conf).

| Fitur | Detail |
|---|---|
| Routing | `/api/*` → replika API (prefix `/api` dibuang: `/api/events` → `api:3000/events`). Path lain → 404 JSON. |
| Load balancing | round-robin ke semua replika `api`; nama service di-resolve ulang lewat DNS Docker tiap 10 detik (`server api:3000 resolve`), jadi replika baru langsung terpakai. Koneksi ke upstream di-*keepalive*. |
| Rate limit per IP | `/api/auth/login`: 10 req/menit, burst 5 (anti tebak password). `/api/auth/*` lainnya: 10 req/s, burst 20 (argon2 mahal). `/api/*` lainnya: 50 req/s, burst 300 (penahan banjir). Kena limit → **429** JSON + `Retry-After: 1`. |
| Error gateway | 429 `RATE_LIMITED`, 503 `UPSTREAM_UNAVAILABLE`, dengan format JSON yang sama seperti API. |
| Header | `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `X-Upstream` (replika mana yang menjawab), versi nginx disembunyikan. |
| Lain-lain | gzip untuk JSON, `client_max_body_size 64k`, health gateway sendiri di `/nginx-health`. |

Lihat load balancing bekerja:

```bash
for i in 1 2 3 4 5 6; do curl -s -D - -o /dev/null http://localhost:8080/api/events | grep -i x-upstream; done
# X-Upstream: 172.18.0.3:3000 → .4 → .5 → .3 → ...
```

Webhook pembayaran juga lewat gateway. nginx meneruskan body apa adanya, jadi tanda tangan
HMAC atas raw body tetap valid.

---

## Coba alurnya (curl)

Contoh di bawah memakai bash (Linux/macOS/Git Bash di Windows).

```bash
API=http://localhost:8080/api
JSON='Content-Type: application/json'

# 1. Login organizer, buat event (REGULAR 80 kursi, VIP 20 kursi)
ORG=$(curl -s -H "$JSON" -d '{"email":"organizer@example.com","password":"change-me-organizer-password"}' \
  $API/auth/login | sed 's/.*"token":"\([^"]*\)".*/\1/')

EVENT=$(curl -s -H "$JSON" -H "Authorization: Bearer $ORG" $API/events -d '{
  "name": "Jazz Night", "venue": "Taman Ismail Marzuki",
  "startsAt": "2027-12-20T19:00:00+07:00",
  "ticketTypes": [
    {"kind": "REGULAR", "price": 250000, "quota": 80},
    {"kind": "VIP",     "price": 750000, "quota": 20}
  ]}' | sed 's/.*"event":{"id":"\([^"]*\)".*/\1/')

# 2. Daftar sebagai pembeli
BUYER=$(curl -s -H "$JSON" -d '{"email":"budi@example.com","name":"Budi","password":"secret123"}' \
  $API/auth/register | sed 's/.*"token":"\([^"]*\)".*/\1/')

# 3. Lihat event + sisa kuota tiap tipe (tanpa login)
curl -s $API/events/$EVENT

# 4. Pesan 2 REGULAR + 1 VIP → status PENDING, kuota tertahan 15 menit
ORDER=$(curl -s -H "$JSON" -H "Authorization: Bearer $BUYER" $API/events/$EVENT/orders \
  -d '{"items":[{"kind":"REGULAR","quantity":2},{"kind":"VIP","quantity":1}]}' \
  | sed 's/.*"order":{"id":"\([^"]*\)".*/\1/')

# 5. Bayar (simulasi) → PAID + 3 tiket dengan kode unik
curl -s -X POST -H "Authorization: Bearer $BUYER" $API/orders/$ORDER/pay

# 6. Riwayat pesanan & tiket
curl -s -H "Authorization: Bearer $BUYER" $API/orders
curl -s -H "Authorization: Bearer $BUYER" $API/tickets
```

Membatalkan sebelum bayar: `curl -s -X POST -H "Authorization: Bearer $BUYER" $API/orders/$ORDER/cancel`

---

## Cara menandai pesanan lunas

Ada tiga cara, dan **ketiganya melewati fungsi yang sama** (`applyPayment` di
[`src/modules/payments/service.ts`](src/modules/payments/service.ts)), jadi aturan
"satu pesanan tidak menerbitkan tiket dua kali" berlaku sama.

### 1. Endpoint (paling cepat untuk dicoba)

```bash
curl -X POST -H "Authorization: Bearer <token pembeli>" http://localhost:8080/api/orders/<orderId>/pay
```

Idempotent: memanggil dua kali mengembalikan pesanan & tiket yang sama (HTTP 200).
Pesanan yang sudah kedaluwarsa → `409 ORDER_EXPIRED`; yang dibatalkan → `409 ORDER_NOT_PENDING`.

### 2. Skrip yang meniru penyedia pembayaran (webhook bertanda tangan)

```bash
docker compose exec api bun scripts/pay.ts <orderId>            # bayar
docker compose exec api bun scripts/pay.ts <orderId> --twice    # kirim notifikasi yang SAMA dua kali
docker compose exec api bun scripts/pay.ts <orderId> --fail     # pembayaran gagal
docker compose exec api bun scripts/pay.ts <orderId> --amount 1 # nominal salah
```

Contoh output `--twice` (kiriman kedua dikenali sebagai duplikat, tiket tetap 3):

```
delivery 1/2 -> HTTP 200 {"received":true,"paymentId":"01a1f94d-…","outcome":"APPLIED","duplicate":false}
delivery 2/2 -> HTTP 200 {"received":true,"paymentId":"01a1f94d-…","outcome":"APPLIED","duplicate":true}
```

Skrip mengirim webhook **lewat gateway nginx** (`http://nginx/api` dari dalam container), sama
seperti penyedia sungguhan. Dengan Bun terpasang di host, `bun scripts/pay.ts <orderId> --twice`
juga langsung jalan (default `http://localhost:8080/api`; secret & database default sama dengan compose).

### 3. Webhook langsung (seperti penyedia sungguhan)

```
POST http://localhost:8080/api/webhooks/payment
X-Webhook-Timestamp: <unix detik>
X-Webhook-Signature: hex( HMAC_SHA256(WEBHOOK_SECRET, "<timestamp>.<raw body>") )

{ "event_id": "evt_123", "order_id": "<uuid>", "amount": 1250000, "status": "SUCCESS", "provider_ref": "opsional" }
```

- `event_id` = idempotency key. Notifikasi yang sama dikirim ulang → tidak diproses dua kali.
- Tanda tangan salah, body diubah, atau timestamp lebih dari 5 menit → `401`.
- Semua notifikasi yang sah dijawab `200` dengan `outcome`, supaya penyedia berhenti retry:

| `outcome` | Kapan | Efek |
|---|---|---|
| `APPLIED` | sukses, pesanan masih PENDING dan belum lewat 15 menit | PENDING → PAID, tiket terbit |
| `FAILED` | penyedia melaporkan gagal | pesanan tetap PENDING, bisa dicoba lagi |
| `AMOUNT_MISMATCH` | nominal ≠ total pesanan | pesanan tidak berubah, uang ditandai untuk refund |
| `REFUND_LATE` | uang datang setelah kedaluwarsa / dibatalkan | tidak ada tiket, ditandai refund |
| `REFUND_DUPLICATE` | pembayaran kedua (berbeda) untuk pesanan yang sudah PAID | tidak ada tiket tambahan |

---

## Test

Test berjalan ke **PostgreSQL sungguhan** (bukan mock), di database terpisah `ticket_test`
yang dibuat & dimigrasi otomatis. Data dev tidak tersentuh.

**Dengan Bun di host:**

```bash
cp .env.example .env        # jika belum; Bun membaca DATABASE_URL dari sini
docker compose up -d db     # cukup database-nya
bun install --frozen-lockfile
bun test
```

**Tanpa Bun (semua di dalam container):**

```bash
docker compose up -d db
set -a; . ./.env; set +a     # ambil POSTGRES_* dari .env
docker run --rm --network ticket_default -v "$PWD":/app -v /app/node_modules -w /app \
  -e DATABASE_URL="postgres://$POSTGRES_USER:$POSTGRES_PASSWORD@db:5432/$POSTGRES_DB" \
  oven/bun:1.3.14 sh -c "bun install --frozen-lockfile && bun test"
```

> Git Bash di Windows: awali dengan `MSYS_NO_PATHCONV=1` dan ganti `"$PWD"` dengan `"$(pwd -W)"`.

Hasil: **65 test di 10 file, semua lulus (~8–13 detik).**

| File | Yang diuji |
|---|---|
| `order-flow` | pesan → bayar → tiket (kode unik) → riwayat; bayar 2× dan 10× bersamaan tetap satu set tiket; pembeli lain dapat 404 |
| `quota` | kuota habis → `409 SOLD_OUT`; pesanan REGULAR+VIP all-or-nothing; CHECK constraint menolak stok negatif |
| `expiry` | lewat 15 menit → EXPIRED + kuota kembali; **sweeper asli** mengambilnya sendiri; bayar/batal setelah kedaluwarsa ditolak; kursi tertahan pesanan basi direbut kembali saat ada yang memesan |
| `limit` | batas 4 tiket lintas pesanan & tipe; PAID dihitung, CANCELLED/EXPIRED tidak; **2 dan 20 request bersamaan** dari pembeli yang sama |
| `cancel` | kuota langsung kembali; 10 batal bersamaan → kuota kembali sekali; balapan batal vs bayar → tepat satu menang |
| `payment` | webhook dobel / 10× bersamaan / terlambat / setelah batal / gagal / nominal salah / tanda tangan salah, replay, body diubah |
| `concurrency` | **200 pesanan bersamaan untuk 100 kursi → tepat 100 terjual**, lalu 100 bayar bersamaan → tepat 100 tiket unik |
| `auth`, `events`, `lib` | registrasi/login, peran organizer, validasi event, format kode tiket, verifikasi HMAC |

Setiap test pesanan juga mengecek **invarian global** setelah selesai: untuk setiap tipe tiket
`available = quota − kursi milik pesanan PENDING/PAID`, setiap pesanan PAID punya tepat N tiket,
dan pesanan selain PAID tidak punya tiket.

Lint & typecheck: `bun run lint` · `bun run typecheck`

---

## Bukti: 200 pesanan bersamaan untuk 100 kursi

Selain test otomatis di atas, ada skrip demo yang memukul sistem yang sedang berjalan lewat
HTTP, **melalui nginx ke 3 replika API**: 200 pembeli berbeda, masing-masing memesan 1 tiket,
semua request dikirim serentak.

```bash
docker compose exec api bun scripts/loadtest.ts
# dari host (butuh Bun): bun scripts/loadtest.ts
# opsi: --buyers 500 --quota 100 --no-pay --url http://host:port/api
```

Hasil sebenarnya:

```
Load test against http://nginx/api: 200 buyers, 100 seats

registering 200 buyers (nginx limits /auth per IP, so this takes a moment)...
setup: event 01a1f965-742c-79e0-a812-0895863f22ac, 200 buyers registered

---------------------------------------
concurrent order requests         200
seats (quota)                     100
  -> 201 CREATED                  100
  -> 409 SOLD_OUT                 100
available after burst               0
tickets issued after paying       100
burst wall time                870 ms
429 retries during burst            0
order requests served by
  -> 172.18.0.3:3000               67
  -> 172.18.0.4:3000               66
  -> 172.18.0.5:3000               67
---------------------------------------
PASS: exactly 100 sold, 100 refused, never oversold
```

Pesanan tersebar ke **tiga proses API yang berbeda**, dan hasilnya tetap tepat 100, karena
kebenaran kuota dijaga oleh PostgreSQL, bukan oleh memori satu proses. Pendaftaran 200 pembeli
butuh ~20 detik karena nginx membatasi `/api/auth/*` per IP; skrip menghormati `429 Retry-After`
seperti klien yang baik. Pesanan sendiri tidak kena limit (burst 300).

Cek langsung di database:

```bash
docker compose exec db psql -U ticket -d ticket -c "
  SELECT e.name, t.quota, t.available,
         (SELECT count(*) FROM tickets k WHERE k.ticket_type_id = t.id) AS tickets
  FROM ticket_types t JOIN events e ON e.id = t.event_id
  WHERE e.name LIKE 'Load test%' ORDER BY e.created_at DESC LIMIT 1;"
```

Cara kerjanya (ringkas, detail di [DECISIONS.md](DECISIONS.md#3-menjaga-kuota-tetap-benar)):
pengurangan kuota adalah **satu UPDATE atomik bersyarat**
`UPDATE ticket_types SET available = available - q WHERE id = $1 AND available >= q`.
Postgres mengunci baris itu, request lain antre, dan kondisi `available >= q` dicek ulang
pada nilai terbaru. Tidak ada pola "baca dulu, lalu tulis" di jalur yang menyangkut kuota.

---

## API

Base URL: **`http://localhost:8080/api`** (lewat nginx). Semua body JSON.
Auth: `Authorization: Bearer <token>` dari register/login (berlaku 24 jam).

| Method & path | Akses | Keterangan |
|---|---|---|
| `GET /health` | publik | cek API + koneksi DB |
| `POST /auth/register` | publik | `{email, name, password}` → selalu BUYER |
| `POST /auth/login` | publik | `{email, password}` → `{user, token, expiresAt}` |
| `GET /auth/me` | login | profil sendiri |
| `POST /events` | ORGANIZER | `{name, description?, venue, startsAt, ticketTypes:[{kind, price, quota}]}` |
| `GET /events` | publik | daftar event + sisa kuota tiap tipe |
| `GET /events/:id` | publik | detail event + `quota`, `available`, `soldOut` per tipe |
| `POST /events/:id/orders` | BUYER | `{items:[{kind:"REGULAR"\|"VIP", quantity}]}`, total 1–4 tiket |
| `GET /orders` | BUYER | riwayat pesanan sendiri (+ item, + tiket bila PAID) |
| `GET /orders/:id` | BUYER | detail pesanan sendiri (pesanan orang lain → 404) |
| `POST /orders/:id/cancel` | BUYER | batalkan pesanan PENDING, kuota langsung kembali |
| `POST /orders/:id/pay` | BUYER | pembayaran simulasi (idempotent) |
| `GET /tickets` | BUYER | semua tiket milik sendiri + info event |
| `POST /webhooks/payment` | HMAC | notifikasi pembayaran dari penyedia (lihat di atas) |

**Format error** (selalu sama):

```json
{ "error": { "code": "SOLD_OUT", "message": "Not enough VIP tickets left", "details": { "kind": "VIP" } } }
```

| HTTP | `code` |
|---|---|
| 400 | `VALIDATION_ERROR` |
| 401 | `UNAUTHORIZED` |
| 403 | `FORBIDDEN` |
| 404 | `NOT_FOUND` |
| 409 | `SOLD_OUT`, `TICKET_LIMIT_EXCEEDED`, `ORDER_NOT_PENDING`, `ORDER_EXPIRED`, `SALES_CLOSED`, `EMAIL_TAKEN` |
| 429 | `RATE_LIMITED` (dari nginx) |
| 503 | `UPSTREAM_UNAVAILABLE` (dari nginx; semua replika sedang mati/restart) |

**Status pesanan:** `PENDING` → `PAID` (bayar) · `CANCELLED` (batal) · `EXPIRED` (lewat 15 menit).

---

## CI/CD

[`.github/workflows/ci.yml`](.github/workflows/ci.yml), jalan di **setiap push**:

1. **test** — `bun install --frozen-lockfile` → `biome ci` (lint + format) → `tsc --noEmit`
   → `bun test` ke service container **PostgreSQL 18**.
2. **image** (hanya jika test lulus) — build `Dockerfile`, push ke GitHub Container Registry
   dengan tag dari commit:
   - `ghcr.io/<owner>/<repo>:<full commit sha>`
   - `ghcr.io/<owner>/<repo>:sha-<short sha>`
   - `ghcr.io/<owner>/<repo>:latest` (hanya di branch default)

Pull request hanya menjalankan job test. Tidak perlu secret tambahan, karena login ke GHCR memakai
`GITHUB_TOKEN` bawaan (`permissions: packages: write`).

Menjalankan image dari registry: ganti `build: .` di compose dengan
`image: ghcr.io/<owner>/<repo>:<sha>`.

---

## Konfigurasi

Semua konfigurasi ada di `.env` (salin dari `.env.example`), dipakai bersama oleh compose dan oleh
Bun di host (Bun memuat `.env` otomatis). **Kredensial dan secret tidak punya default di kode**:
kalau kosong, aplikasi berhenti saat start dengan pesan yang jelas; kalau masih placeholder
`change-me` di mode production, aplikasi mencetak peringatan.

| Env | Wajib? | Keterangan |
|---|---|---|
| `POSTGRES_USER` / `POSTGRES_PASSWORD` / `POSTGRES_DB` | ya | kredensial database; compose menyusun `DATABASE_URL` ke host `db` dari sini |
| `DATABASE_URL` | ya (di host) | untuk `bun test` / dev di host; di `.env.example` disusun dari `POSTGRES_*` + `DB_PORT` |
| `JWT_SECRET` | ya, ≥ 32 karakter | kunci tanda tangan JWT (HS256) |
| `WEBHOOK_SECRET` | ya, ≥ 32 karakter | kunci HMAC webhook pembayaran |
| `ORGANIZER_EMAIL` / `ORGANIZER_PASSWORD` | ya (password ≥ 12) | akun organizer yang dibuat seed |
| `ORGANIZER_NAME` | tidak (`Event Organizer`) | nama organizer |
| `JWT_EXPIRES_IN_SECONDS` | tidak (`86400`) | umur token |
| `WEBHOOK_TOLERANCE_SECONDS` | tidak (`300`) | jendela anti-replay webhook |
| `ORDER_HOLD_MINUTES` | tidak (`15`) | lama kuota ditahan |
| `SWEEPER_INTERVAL_MS` | tidak (`1000`) | interval job kedaluwarsa |
| `DB_POOL_MAX` | tidak (`20`) | ukuran pool koneksi |
| `PORT` | tidak (`3000`) | port API |
| `HTTP_PORT` / `DB_PORT` / `API_REPLICAS` | ya (compose) | port nginx & Postgres di host, jumlah replika API |
| `API_URL` | tidak (`http://localhost:8080/api`) | base URL untuk `scripts/pay.ts` & `scripts/loadtest.ts` (di container: `http://nginx/api`) |

Nilai dalam kurung adalah default di kode aplikasi, hanya untuk setting yang tidak rahasia.
`docker-compose.yml` sendiri mengambil semua nilainya dari `.env` (`${VAR:?}`).

Untuk dev di host tanpa Docker untuk API: `cp .env.example .env`, `docker compose up -d db`,
`bun install`, `bun run db:migrate && bun run db:seed && bun run dev` (API langsung di
`http://localhost:3000`, tanpa prefix `/api`; untuk skrip tambahkan `--url http://localhost:3000`).

---

## Struktur repo

```
src/
  index.ts              server + sweeper + graceful shutdown
  app.ts                createApp(): routes & middleware (dipakai juga oleh test)
  config.ts             env divalidasi dengan zod
  db/                   client, schema (Drizzle), migrate, seed
  lib/                  errors, validasi, HMAC, kode tiket
  middleware/           requireAuth, requireRole, error handler
  modules/
    auth/               register, login, JWT
    events/             buat & lihat event
    orders/             pesan, batal, riwayat, quota.ts, expiry.ts  ← inti kebenaran kuota
    payments/           applyPayment, webhook, bayar simulasi       ← inti idempotensi
    tickets/            daftar tiket
  jobs/sweeper.ts       job kedaluwarsa tiap 1 detik
drizzle/                migrasi SQL (dihasilkan drizzle-kit, di-commit)
nginx/nginx.conf        gateway: routing /api, load balancing, rate limit, header
scripts/pay.ts          simulasi penyedia pembayaran (webhook bertanda tangan)
scripts/loadtest.ts     demo 200 pesanan bersamaan
tests/                  bun test ke Postgres sungguhan
Dockerfile · docker-compose.yml · .github/workflows/ci.yml
README.md · DECISIONS.md
```
