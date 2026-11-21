# DECISIONS

Catatan keputusan desain: **apa** yang dipilih, **kenapa**, dan **apa harganya** (trade-off).
Bagian 3–6 adalah inti: bagaimana kuota, batas 4 tiket, kedaluwarsa, dan pembayaran tetap
benar ketika banyak request datang bersamaan.

1. [Stack](#1-stack)
2. [Model data](#2-model-data)
3. [Menjaga kuota tetap benar](#3-menjaga-kuota-tetap-benar)
4. [Batas 4 tiket per pembeli per event](#4-batas-4-tiket-per-pembeli-per-event)
5. [Kedaluwarsa 15 menit](#5-kedaluwarsa-15-menit)
6. [Pembayaran, webhook, dan idempotensi](#6-pembayaran-webhook-dan-idempotensi)
7. [Keputusan lain](#7-keputusan-lain)
8. [Gateway nginx & 3 replika API](#8-gateway-nginx--3-replika-api)
9. [Cara membuktikan semuanya benar](#9-cara-membuktikan-semuanya-benar)
10. [Keamanan: tinjauan OWASP Top 10](#10-keamanan-tinjauan-owasp-top-10)
11. [Batasan yang disadari & langkah berikutnya](#11-batasan-yang-disadari--langkah-berikutnya)

---

## 1. Stack

| Pilihan | Alasan | Trade-off |
|---|---|---|
| **PostgreSQL 18** | Semua jaminan kebenaran di proyek ini (row lock, `CHECK`, unique index parsial, advisory lock, `SKIP LOCKED`, transaksi) adalah fitur bawaan Postgres. Kebenaran ditegakkan di database, bukan di memori aplikasi, jadi tetap benar walau API dijalankan lebih dari satu instance. PG 18 juga punya `uuidv7()` bawaan. | Logika penting terikat ke fitur khusus Postgres (bukan SQL portabel). Untuk kasus ini itu disengaja. |
| **Bun + Hono + TypeScript** | Satu runtime untuk server, test runner (`bun test`), hashing password (`Bun.password`, argon2id), dan menjalankan TS tanpa build step. Hono ringan dan punya `app.request()` sehingga test memanggil seluruh stack HTTP tanpa membuka port. | Ekosistem Bun lebih muda dari Node. Versi dikunci (`1.3.14`) di Dockerfile, CI, dan `packageManager`. |
| **Drizzle ORM + postgres.js** | Query builder yang tipis dan bertipe: dekat dengan SQL, jadi UPDATE bersyarat, `FOR UPDATE SKIP LOCKED`, dan `ON CONFLICT` bisa ditulis eksplisit. Migrasi dihasilkan `drizzle-kit` dan di-commit sebagai SQL yang bisa dibaca. | postgres.js dikunci ke v3 karena v4 (baru) mengubah cara tipe parameter ditentukan dan belum teruji bersama Drizzle 0.45. |
| **zod** | Validasi input dan env di satu tempat, dengan tipe TS yang diturunkan otomatis. | — |
| **Test ke Postgres sungguhan** | Bug konkurensi hanya muncul di database sungguhan. Mock tidak bisa membuktikan bahwa 200 request bersamaan tidak oversell. | Test butuh Postgres yang hidup (di CI: service container). |

---

## 2. Model data

```
users ─< events ─< ticket_types (kind, price, quota, available)
  │                     │
  └──< orders ─< order_items >─┘
         │
         ├──< payments (idempotency_key UNIQUE, outcome)
         └──< tickets  (code UNIQUE, (order_id, seq) UNIQUE)
```

- **`ticket_types.available` adalah counter yang didenormalisasi.** Alternatifnya menghitung
  `quota − SUM(kursi pesanan aktif)` setiap kali memesan. Counter dipilih karena memberi
  **satu baris yang bisa dikunci** per tipe tiket, sehingga satu `UPDATE` bersyarat cukup untuk
  memesan secara atomik, dan membaca sisa kuota menjadi O(1).
  *Harganya:* counter harus selalu sinkron dengan pesanan. Ini dijaga dengan aturan bahwa
  setiap perubahan status pesanan dan perubahan counter terjadi dalam **transaksi yang sama**,
  dan dibuktikan oleh pengecekan invarian setelah setiap test (bagian 9).
- **Constraint sebagai lapisan terakhir:**
  - `CHECK (available >= 0 AND available <= quota)`: database menolak oversell walau kode aplikasi salah.
  - `CHECK (ticket_count BETWEEN 1 AND 4)` pada `orders`.
  - `UNIQUE (event_id, kind)` pada `ticket_types`.
- **Harga disalin** ke `order_items.unit_price` dan total ke `orders.total_amount` saat memesan,
  supaya riwayat pesanan tidak berubah kalau harga event berubah, dan webhook bisa
  mencocokkan nominal dengan total yang disepakati.
- **Uang dalam integer rupiah**, bukan float.
- **Status pesanan** adalah enum `PENDING | PAID | CANCELLED | EXPIRED`, plus timestamp
  `paid_at` / `cancelled_at` / `expired_at` untuk jejak audit.

---

## 3. Menjaga kuota tetap benar

### Masalahnya

Pola naif "baca lalu tulis" (lost update):

```
A: SELECT available → 1          B: SELECT available → 1
A: 1 >= 1, boleh                 B: 1 >= 1, boleh
A: UPDATE available = 0          B: UPDATE available = 0     ← dua tiket terjual, kursi cuma satu
```

Di bawah isolasi default Postgres (READ COMMITTED), dua transaksi bisa sama-sama membaca
nilai lama. Bungkus transaksi saja **tidak** cukup.

### Solusinya: satu UPDATE atomik bersyarat

```sql
UPDATE ticket_types
SET    available = available - $q
WHERE  id = $id AND available >= $q
RETURNING price;
```

- `UPDATE` mengambil **row lock**. Transaksi lain yang mengubah baris yang sama **antre**.
- Setelah giliran berikutnya mendapat lock, Postgres **mengevaluasi ulang** `available >= $q`
  terhadap versi baris terbaru (yang sudah dikurangi transaksi sebelumnya).
- Kalau hasilnya 0 baris, kuota tidak cukup: kami melempar `SOLD_OUT` dan transaksi di-rollback.
- Cek dan tulis terjadi di satu pernyataan, jadi tidak ada celah di antaranya.

Kode: [`src/modules/orders/service.ts`](src/modules/orders/service.ts) (fungsi `placeOrder`, langkah 3).

### Detail yang membuatnya tetap benar

| Hal | Keputusan |
|---|---|
| Pesanan berisi REGULAR + VIP | Kedua UPDATE ada di **satu transaksi**. Kalau VIP habis setelah REGULAR berhasil dikurangi, error membuat seluruh transaksi rollback dan REGULAR kembali. All-or-nothing. |
| Deadlock | Pesanan yang menyentuh dua tipe tiket mengunci baris `ticket_types` **berurutan berdasarkan id**. Jalur pengembalian kuota (`releaseQuota`, dipakai batal & kedaluwarsa) juga mengunci dengan urutan yang sama. Dua transaksi tidak pernah saling menunggu dalam lingkaran. |
| Jaring pengaman | `CHECK (available >= 0)`: kalau suatu hari ada bug, database menolak, bukan menjual kursi yang tidak ada. Ada test yang membuktikan constraint ini aktif. |
| Jam | Semua keputusan waktu memakai `now()` dari **database**, bukan jam aplikasi: `expires_at` diisi `now() + 15 menit`, dan semua pengecekan memakai `now()`. Tidak ada selisih jam antar proses. |
| Kuota kembali (batal/kedaluwarsa) | Perubahan status pesanan dan `available = available + q` ada di transaksi yang sama. Tidak ada keadaan "pesanan sudah EXPIRED tapi kuota belum kembali" yang terlihat oleh transaksi lain. |

### Alternatif yang dipertimbangkan

| Alternatif | Kenapa tidak |
|---|---|
| `SELECT … FOR UPDATE`, cek di aplikasi, lalu `UPDATE` | Benar, tapi dua round-trip dengan lock tertahan lebih lama. UPDATE bersyarat memberi jaminan yang sama dalam satu pernyataan. |
| Isolasi `SERIALIZABLE` | Benar, tapi di bawah beban tinggi banyak transaksi gagal dengan *serialization failure* dan harus di-retry. Untuk "200 orang berebut 100 kursi" itu berarti banyak retry. Kontensinya ada di satu baris yang jelas, jadi lock baris lebih tepat sasaran. |
| Optimistic locking (kolom `version`) | Sama: konflik → retry di aplikasi. Untuk hot row, pessimistic lock lebih efisien. |
| Counter di Redis / lock terdistribusi | Menambah infrastruktur dan sumber kebenaran kedua yang harus sinkron dengan Postgres. Postgres sudah cukup untuk skala event kecil. |
| Satu baris per kursi (`seats`) + `SKIP LOCKED` | Cocok untuk kursi bernomor. Di kasus ini kursi tidak bernomor, jadi counter lebih sederhana. |

**Harga dari solusi yang dipilih:** semua pembeli satu tipe tiket antre di **satu baris**
(hot row). Lock hanya ditahan sepanjang transaksi pendek (beberapa ms), jadi untuk event kecil
ini tidak masalah: 200 request selesai sekitar 1 detik di laptop. Untuk skala besar (puluhan
ribu request per detik), counter bisa dipecah per *bucket* atau antrean dipindah ke depan
database.

---

## 4. Batas 4 tiket per pembeli per event

### Masalahnya

Aturannya adalah **SUM** tiket dari pesanan PAID dan PENDING yang masih aktif. Tidak ada satu
baris pun yang bisa dikunci untuk "jumlah tiket Budi di event X", dan unique constraint tidak
bisa mengekspresikan SUM. Tanpa perlindungan, dua request bersamaan dari pembeli yang sama
(misalnya double-click atau dua tab) sama-sama membaca "sudah punya 0", sama-sama memesan 3,
dan total menjadi 6 (*write skew*).

### Solusinya: advisory lock per (pembeli, event)

```sql
SELECT pg_advisory_xact_lock(hashtextextended(user_id || ':' || event_id, 0));
-- lalu, masih di transaksi yang sama:
SELECT coalesce(sum(ticket_count), 0) FROM orders
WHERE user_id = $1 AND event_id = $2
  AND (status = 'PAID' OR (status = 'PENDING' AND expires_at > now()));
```

- Lock ini hanya menyerialkan request dari **pembeli yang sama untuk event yang sama**.
  Pembeli berbeda tidak pernah saling menunggu di sini, jadi throughput untuk 200 pembeli
  berbeda tidak terganggu.
- Karena isolasi READ COMMITTED mengambil snapshot baru di setiap pernyataan, SUM yang dibaca
  **setelah** lock didapat sudah melihat pesanan yang baru di-commit oleh request sebelumnya.
- Lock dilepas otomatis saat commit/rollback (`xact`), jadi tidak ada risiko lupa melepas.
- Pesanan PENDING yang `expires_at`-nya sudah lewat **tidak dihitung**, walaupun sweeper belum
  mengubah statusnya. Aturan bisnis tidak bergantung pada ketepatan waktu sweeper.

Dibuktikan oleh test: 2 request bersamaan masing-masing 3 tiket → tepat satu berhasil; 20
request bersamaan masing-masing 1 tiket → tepat 4 berhasil.

| Alternatif | Kenapa tidak |
|---|---|
| `SERIALIZABLE` | Mendeteksi write skew, tapi lewat error yang harus di-retry, dan efeknya ke seluruh transaksi (termasuk update kuota). |
| Tabel `buyer_event_usage(user_id, event_id, count)` + row lock | Benar juga, tapi menambah counter kedua yang harus dijaga sinkron. Advisory lock mendapat efek yang sama tanpa tabel tambahan. |
| Mengunci baris `users` (`FOR UPDATE`) | Terlalu kasar: memblokir pembeli itu di semua event, dan mencampur lock bisnis dengan data profil. |

*Harganya:* hash 64-bit secara teori bisa bertabrakan (dua pasangan pembeli–event berbagi lock).
Akibatnya hanya dua request yang tidak berhubungan sesekali antre sebentar, bukan data yang
salah.

---

## 5. Kedaluwarsa 15 menit

### Desain: tiga lapis

1. **Kebenaran tidak bergantung pada sweeper.** Bayar dan batal hanya berhasil jika
   `status = 'PENDING' AND expires_at > now()`. Batas 4 tiket juga mengabaikan PENDING yang
   lewat waktu. Begitu detik ke-900 lewat, pesanan itu **sudah tidak bisa dibayar**, walau
   statusnya belum diubah.
2. **Sweeper tiap 1 detik** ([`src/jobs/sweeper.ts`](src/jobs/sweeper.ts) →
   [`expiry.ts`](src/modules/orders/expiry.ts)) mengubah status menjadi EXPIRED dan
   mengembalikan kuota dalam satu transaksi:
   ```sql
   UPDATE orders SET status = 'EXPIRED', expired_at = now()
   WHERE id IN (SELECT id FROM orders
                WHERE status = 'PENDING' AND expires_at <= now()
                ORDER BY expires_at LIMIT 500
                FOR UPDATE SKIP LOCKED)
     AND status = 'PENDING'
   RETURNING id;
   -- lalu releaseQuota(id-id tersebut) di transaksi yang sama
   ```
3. **Pengambilan ulang saat ada yang memesan.** Kalau pemesanan gagal `SOLD_OUT`, kami menjalankan
   expire **khusus event itu** lalu mencoba sekali lagi. Pembeli tidak pernah ditolak hanya
   karena sweeper belum sempat jalan.

### Kenapa `FOR UPDATE SKIP LOCKED`

- Pesanan yang **sedang dibayar atau dibatalkan** sedang dikunci oleh transaksi itu. Sweeper
  melewatinya, tidak menunggu, dan transaksi bayar/batal yang memutuskan nasibnya.
- Sebaliknya, kalau sweeper sudah mengunci pesanan, transaksi bayar menunggu. Setelah sweeper
  commit, `UPDATE … WHERE status = 'PENDING'` milik bayar menemukan 0 baris → `REFUND_LATE`.
  Tepat satu pihak yang menang, tidak pernah dua-duanya.
- Beberapa sweeper (misalnya API dijalankan 3 instance, atau sweeper + pengambilan ulang saat
  memesan) bisa jalan bersamaan tanpa memproses pesanan yang sama dua kali.
- Predikat bayar/batal (`expires_at > now()`) dan predikat sweeper (`expires_at <= now()`)
  saling melengkapi persis: pada satu titik waktu, sebuah pesanan hanya bisa memenuhi salah satunya.

### Alternatif yang dipertimbangkan

| Alternatif | Kenapa tidak (untuk kasus ini) |
|---|---|
| Job queue (BullMQ + Redis) dengan delayed job per pesanan | Presisi per pesanan, tapi menambah Redis + worker. Job yang hilang atau dobel tetap perlu ditangani, dan kebenarannya tetap harus dicek di database. Untuk skala event kecil, overhead-nya tidak sebanding. |
| `pg_cron` | Tidak tersedia di image `postgres:18-alpine` standar, dan resolusinya per menit (terlalu kasar untuk 15 menit). |
| Hanya lazy expiry (cek saat dibaca) | Kuota "nyangkut" di pesanan basi sampai ada yang memesan atau membaca. Tampilan sisa kuota akan salah lama. Kami memakai lazy expiry sebagai **pelengkap** (lapis 3), bukan satu-satunya mekanisme. |
| Menghitung sisa kuota dari pesanan secara live (tanpa counter) | Selalu akurat tanpa sweeper, tapi kehilangan baris yang bisa dikunci untuk memesan secara atomik (lihat bagian 2). |

*Harganya:* sisa kuota yang **ditampilkan** bisa tertinggal maksimal sekitar 1 detik setelah
pesanan kedaluwarsa. Ini tidak memengaruhi kebenaran, karena lapis 1 dan 3 menutup celahnya.
Sweeper berjalan di dalam proses API: kalau API mati, sweeper ikut mati, tapi lapis 1 tetap
menjaga aturan, dan sweeper melanjutkan dari database saat API hidup lagi (tidak ada state di
memori).

---

## 6. Pembayaran, webhook, dan idempotensi

### Satu jalur untuk semua

`POST /orders/:id/pay`, `POST /webhooks/payment`, dan `scripts/pay.ts` semuanya memanggil
`applyPayment` ([`src/modules/payments/service.ts`](src/modules/payments/service.ts)).
Tidak ada jalan pintas yang bisa melewati aturan.

### Empat lapis "tiket tidak terbit dua kali"

| # | Lapis | Menangkap |
|---|---|---|
| 1 | `payments.idempotency_key UNIQUE` + `INSERT … ON CONFLICT DO NOTHING` | Notifikasi yang **sama** dikirim ulang (oleh penyedia, atau dobel bersamaan). Kiriman kedua tidak memproses ulang; ia mengembalikan `outcome` yang tersimpan dengan `duplicate: true`. Jika dua kiriman tiba bersamaan, yang kedua menunggu di unique index sampai yang pertama commit. |
| 2 | Transisi `PENDING → PAID` lewat `UPDATE … WHERE status = 'PENDING' AND expires_at > now()` | Dua pembayaran **berbeda** untuk pesanan yang sama (misalnya bayar manual dan webhook). Hanya satu yang menemukan baris PENDING. |
| 3 | Unique index parsial `payments(order_id) WHERE outcome = 'APPLIED'` | Seandainya kode lapis 2 suatu hari salah, database tetap menolak dua pembayaran APPLIED untuk satu pesanan. |
| 4 | `tickets UNIQUE (order_id, seq)` | Penerbitan tiket ganda untuk pesanan yang sama ditolak database. |

Penerbitan tiket ada **di dalam transaksi yang sama** dengan transisi ke PAID: tidak ada
keadaan "PAID tapi tiket belum terbit" dan tidak ada "tiket terbit tapi pembayaran rollback".

### Hasil (`outcome`) yang selalu tercatat

`APPLIED`, `FAILED`, `AMOUNT_MISMATCH`, `REFUND_LATE`, `REFUND_DUPLICATE`. Setiap notifikasi yang
masuk dicatat beserta payload mentahnya, termasuk yang ditolak secara bisnis. Ini jejak audit:
"uang ini masuk kapan, untuk pesanan apa, dan diapakan."

### Uang yang datang terlambat: refund, bukan diterima

Situasi: pesanan kedaluwarsa pukul 10:15:00, kuotanya kembali dan mungkin **sudah dibeli
orang lain**, lalu uang pembeli pertama tiba pukul 10:15:05.

| Opsi | Akibat |
|---|---|
| **Terima** pembayaran telat (hidupkan lagi pesanannya) | Bisa **oversell**: kursinya sudah milik orang lain. Untuk menghindarinya harus mencoba mengambil kuota lagi, dan kalau gagal tetap harus refund. Lebih rumit, dan hasilnya tetap tidak bisa dijanjikan. |
| **Refund** (dipilih) | Aturan sederhana dan selalu benar: lewat batas = tidak sah. Pesanan tidak berubah, tidak ada tiket, pembayaran dicatat `REFUND_LATE` untuk diproses tim keuangan. |

Kebenaran kuota diprioritaskan di atas satu penjualan yang mungkin hilang. *Harganya:*
pengalaman buruk untuk pembeli yang membayar di detik terakhir. Mitigasi di dunia nyata:
penyedia pembayaran diberi batas waktu yang sedikit lebih pendek dari hold 15 menit.

`REFUND_DUPLICATE` (pembayaran kedua untuk pesanan yang sudah PAID) diperlakukan sama: dicatat,
tidak menerbitkan tiket.

### Keamanan webhook

- **HMAC-SHA256** atas `"<timestamp>.<raw body>"` dengan secret bersama. Diverifikasi terhadap
  **byte mentah** yang diterima (JSON yang di-serialize ulang bisa berbeda urutan/spasi).
- **Timestamp ikut ditandatangani** dan ditolak jika selisihnya lebih dari 5 menit: request
  bertanda tangan sah yang direkam tidak bisa diputar ulang (*replay*) di kemudian hari.
- Perbandingan **constant-time** (`timingSafeEqual`).
- Semua notifikasi sah dijawab **200**, termasuk duplikat, telat, dan gagal. Status non-2xx
  hanya membuat penyedia retry terus-menerus, padahal jawabannya tidak akan berubah. Hasilnya
  ada di field `outcome`.

### Bayar manual juga idempotent

`POST /orders/:id/pay` memakai idempotency key deterministik `manual:<orderId>`. Klik dua kali
atau 10 request bersamaan menghasilkan satu pembayaran dan satu set tiket, dan semuanya dijawab
200 dengan tiket yang sama.

---

## 7. Keputusan lain

**ORM untuk CRUD, SQL eksplisit untuk kebenaran.** CRUD biasa (register, buat event, daftar
pesanan) memakai query builder Drizzle. Semua jalur yang menyangkut kuota, batas tiket,
kedaluwarsa, dan pembayaran ditulis sebagai **satu pernyataan bersyarat** (`UPDATE … WHERE …
RETURNING`, `ON CONFLICT`, `FOR UPDATE SKIP LOCKED`, advisory lock). Pola ORM "load entity →
ubah di memori → save" sengaja **tidak** dipakai di jalur tersebut, karena itulah pola
lost update di bagian 3.

**UUIDv7 untuk primary key** (`DEFAULT uuidv7()`, bawaan Postgres 18):
- UUIDv7 berurutan waktu, jadi insert masuk ke ujung B-tree (seperti auto-increment):
  page split lebih sedikit dan cache lebih efisien, dibanding UUIDv4 yang acak.
- Tetap tidak bisa ditebak secara praktis dan aman diekspos di URL.
- Dibuat oleh database, sehingga insert lewat SQL mentah pun dapat id yang sama formatnya.
- *Harganya:* id membocorkan waktu pembuatan. Itu tidak masalah di sini, karena `created_at`
  memang ditampilkan, dan keamanan tidak bergantung pada id yang rahasia (lihat 404 di bawah).

**Kode tiket terpisah dari id**: `TKT-` + 10 karakter Crockford base32 acak (50 bit, tanpa
huruf I/L/O/U yang mudah tertukar), dibuat dengan `crypto.getRandomValues`. Kode ditunjukkan di
pintu masuk, jadi tidak boleh membocorkan id pesanan, urutan, atau waktu. Keunikan dijamin
`UNIQUE` di database. Peluang tabrakan sangat kecil (sekitar 4×10⁻⁸ untuk 10.000 tiket); jika terjadi,
transaksi bayar gagal dan bisa diulang dengan aman karena idempotent.

**Auth:**
- **JWT stateless (HS256, 24 jam)**: tidak perlu tabel sesi atau lookup per request.
  *Harganya:* tidak ada logout atau pencabutan token sebelum kedaluwarsa. Mitigasinya umur
  token pendek; versi produksi akan memakai refresh token atau daftar `jti` yang dicabut.
- **Password di-hash argon2id** (`Bun.password`). Login untuk email yang tidak terdaftar tetap
  menjalankan verifikasi hash palsu, supaya waktu respons tidak membocorkan email mana yang
  terdaftar.
- **Registrasi publik selalu BUYER.** Akun ORGANIZER hanya dari seed (env), jadi tidak ada jalan
  untuk menaikkan peran lewat API.
- **Pesanan orang lain → 404, bukan 403**, supaya id pesanan tidak bisa diselidiki keberadaannya.
- Email dinormalisasi (trim + lowercase); keunikan dijaga oleh `UNIQUE` + `ON CONFLICT`, bukan
  "cek dulu lalu insert".

**Satu format error** `{ error: { code, message, details? } }` dengan kode yang stabil
(`SOLD_OUT`, `TICKET_LIMIT_EXCEEDED`, …), supaya klien bisa bercabang berdasarkan `code`, bukan
teks pesan.

**Penjualan ditutup saat event dimulai** (`409 SALES_CLOSED`), aturan kecil tambahan yang wajar.

**Docker:** image dua tahap (dependensi produksi saja), user non-root, `HEALTHCHECK`. Bun adalah
PID 1 sehingga menerima SIGTERM dan berhenti dengan rapi (sweeper dihentikan, koneksi DB
ditutup). Migrasi + seed dijalankan **sekali** oleh service `migrate` (lihat bagian 8), bukan
oleh setiap replika.

**CI/CD:** image hanya di-build setelah lint, typecheck, dan test lulus. Tag memakai SHA commit
(penuh dan pendek), sehingga setiap image bisa ditelusuri ke kode persisnya; `latest` hanya di
branch default.

---

## 8. Gateway nginx & 3 replika API

```
client ──► nginx :8080 ──► api × 3 ──► PostgreSQL
             /api/*        (internal)    (127.0.0.1 saja)
```

**Kenapa ada gateway.** Satu pintu masuk untuk: load balancing ke beberapa replika, rate limit
per IP, header keamanan, dan format error yang seragam. Replika API dan database **tidak
punya port publik**: API hanya bisa dicapai lewat nginx di jaringan internal compose, dan
Postgres hanya di-bind ke `127.0.0.1` (untuk `bun test` di mesin sendiri).

**Kenapa 3 replika, dan kenapa itu aman.** Ini bukti terkuat bahwa desain di bagian 3–6 benar:
**tidak ada state kebenaran di memori proses**. Kuota, batas 4 tiket, idempotensi, dan
kedaluwarsa semuanya dijaga Postgres (row lock, advisory lock, unique index, `SKIP LOCKED`).
Load test lewat nginx menyebar 200 pesanan ke 3 proses berbeda (67/66/67), dan hasilnya tetap
tepat 100 terjual.

| Hal | Bagaimana tetap benar dengan banyak replika |
|---|---|
| Kuota | UPDATE bersyarat di database: replika mana pun yang memproses, baris yang dikunci sama. |
| Batas 4 tiket | Advisory lock milik Postgres, berlaku lintas koneksi dan lintas proses. Lock di memori aplikasi (mutex) **tidak** akan bekerja di sini. |
| Sweeper | Setiap replika menjalankan sweeper-nya sendiri. `FOR UPDATE SKIP LOCKED` membuat mereka membagi pekerjaan tanpa memproses pesanan yang sama dua kali; terverifikasi: dari 3 sweeper, tepat satu yang meng-expire pesanan yang dimundurkan. |
| Webhook | Idempotency key unik di database: notifikasi dobel yang jatuh ke dua replika berbeda tetap diproses sekali. |
| Migrasi | **Tidak** dijalankan oleh replika. Tiga proses yang menjalankan migrasi bersamaan akan saling bentrok (misalnya dua-duanya `CREATE TYPE`). Karena itu ada service `migrate` sekali jalan; replika API baru start setelah ia selesai (`service_completed_successfully`). |
| JWT | Stateless: token dari replika A diterima replika B tanpa sesi bersama. |

**Rate limit: tiga zona, dan kenapa angkanya begitu.**

| Zona | Limit per IP | Alasan |
|---|---|---|
| `/api/auth/login` | 10 req/menit, burst 5 | Tebakan password dibatasi ±10 per menit per IP (dibanding 10/detik sebelumnya), tanpa mengganggu login normal. |
| `/api/auth/*` lainnya | 10 req/s, burst 20 | Registrasi menjalankan argon2 (sengaja mahal). Membatasi ini melindungi akun sekaligus CPU. |
| `/api/*` lainnya | 50 req/s, burst 300 | Penahan banjir kasar. Aturan bisnis yang sesungguhnya (kuota, 4 tiket per pembeli) ada di aplikasi/DB, bukan di nginx. |

Respons kena limit adalah **429** (bukan default nginx 503, yang berarti "server rusak") dengan
body JSON berformat sama seperti error API dan `Retry-After: 1`, supaya klien dan monitoring
bisa membedakan "terlalu cepat" dari "server rusak".

*Trade-off yang disadari:* rate limit per IP menganggap satu IP = satu klien. Pengguna di balik
NAT yang sama (kantor, kampus) berbagi kuota, dan penyerang dengan banyak IP tidak tertahan.
Burst 300 juga sengaja cukup besar supaya demo 200 pesanan dari **satu** mesin bisa lewat
serentak. Di produksi, limit pemesanan lebih tepat dikunci per **pengguna** (token) di aplikasi
atau di gateway yang bisa membaca JWT. Skrip load test memperlakukan 429 seperti klien yang baik:
menunggu sesuai `Retry-After` lalu mengulang. Itu aman karena request yang kena 429 tidak pernah
sampai ke aplikasi.

**Detail lain:**
- `server api:3000 resolve` + `resolver 127.0.0.11 valid=10s`: nginx me-resolve ulang nama
  service lewat DNS Docker, jadi menambah replika (`API_REPLICAS=5`) langsung masuk rotasi tanpa
  restart nginx.
- `keepalive 32` ke upstream: koneksi ke replika dipakai ulang, tidak membuka TCP baru per request.
- nginx meneruskan body apa adanya, jadi tanda tangan HMAC webhook (dihitung atas raw body) tetap
  valid lewat gateway. `scripts/pay.ts` di dalam container sengaja mengirim lewat `http://nginx/api`.
- Header `X-Upstream` menunjukkan replika mana yang menjawab (untuk demo/debug). Di produksi,
  header ini sebaiknya dihapus karena membocorkan topologi internal.
- `absolute_redirect off` supaya redirect (`/api` → `/api/`) tidak kehilangan port host `:8080`.

---

## 9. Cara membuktikan semuanya benar

- **Test ke Postgres sungguhan** (65 test). Skenario konkurensi dijalankan sungguh-sungguh
  bersamaan lewat `Promise.all`, bukan disimulasikan:
  - 200 pesanan bersamaan untuk 100 kursi → tepat 100 dibuat, 100 `SOLD_OUT`, lalu 100 bayar
    bersamaan → tepat 100 tiket unik.
  - 200 pesanan bersamaan dengan jumlah 1–4 di dua tipe → tidak pernah oversell, dan tidak ada
    kursi yang ditolak padahal masih cukup.
  - Pembeli yang sama: 2 dan 20 request bersamaan → batas 4 tetap tepat.
  - 10 batal bersamaan; batal vs bayar; bayar manual vs webhook; 10 webhook identik bersamaan.
- **Invarian global** dicek setelah setiap test yang mengubah pesanan:
  `available = quota − kursi(PENDING + PAID)` untuk setiap tipe tiket; setiap pesanan PAID punya
  tepat `ticket_count` tiket; pesanan selain PAID tidak punya tiket; setiap pembayaran punya
  `outcome`. Ini menangkap bug kelas "counter tidak sinkron" di skenario mana pun, bukan hanya
  yang sengaja diuji.
- **Kedaluwarsa diuji dua cara:** memundurkan `expires_at` lalu memanggil fungsi expire
  (deterministik), **dan** menyalakan sweeper asli lalu menunggu ia bekerja sendiri.
- **Demo HTTP** `scripts/loadtest.ts` terhadap sistem yang berjalan, **lewat nginx ke 3 replika**
  (hasilnya ada di README).

---

## 10. Keamanan: tinjauan OWASP Top 10

Proyek ini ditinjau terhadap **OWASP Top 10:2025**. Kolom "Status" jujur: ✅ ditangani,
⚠️ risiko yang disadari dan diterima (lihat bagian 11).

| # | Kategori | Yang dilakukan di proyek ini | Status |
|---|---|---|---|
| A01 | Broken Access Control | Setiap query pesanan/tiket difilter `user_id` dari JWT, bukan dari input; pesanan orang lain → 404. Peran dicek per route (`requireRole`); registrasi publik selalu BUYER, ORGANIZER hanya dari seed. Webhook diautentikasi HMAC, bukan JWT. Port API & DB tidak terbuka ke jaringan. | ✅ |
| A02 | Security Misconfiguration | Compose & kode **tanpa kredensial hardcoded**: semuanya dari `.env` (git-ignored); variabel wajib kosong → compose/aplikasi berhenti dengan pesan jelas. Placeholder `change-me` di production → peringatan saat start. Container non-root, `server_tokens off`, header `nosniff`/`DENY`/`no-referrer`/`Cache-Control: no-store`. Error 500 tidak membocorkan stack trace. | ✅ |
| A03 | Software Supply Chain Failures | `bun install --frozen-lockfile` (lockfile di-commit), versi Bun/nginx/Postgres di-pin, image produksi hanya berisi dependensi produksi. | ⚠️ action GitHub di-pin ke tag, bukan SHA; belum ada Dependabot |
| A04 | Cryptographic Failures | Password argon2id. JWT HS256 dengan algoritma dikunci saat verifikasi (tidak bisa `alg: none`), secret wajib ≥ 32 karakter. Webhook HMAC-SHA256 dibandingkan `timingSafeEqual`. Kode tiket dari CSPRNG. | ⚠️ tanpa TLS (lokal saja) |
| A05 | Injection | Semua query lewat Drizzle / tagged template `sql` Drizzle yang terparameterisasi; tidak ada string SQL yang disusun dari input. Semua body & param divalidasi zod; id non-UUID ditolak sebelum menyentuh DB. | ✅ |
| A06 | Insecure Design | Aturan bisnis dijaga di database (CHECK, UNIQUE, UPDATE bersyarat, advisory lock) sehingga tidak bisa dilewati lewat race condition; dibuktikan test 200 request bersamaan. Batas 4 tiket per pembeli. | ⚠️ satu orang dengan banyak akun bisa menahan banyak kuota 15 menit (lihat bawah) |
| A07 | Authentication Failures | Rate limit login 10/menit per IP (burst 5) di nginx; waktu respons login disamakan (hash palsu) agar email tidak bisa ditebak lewat timing; password 8–128 karakter (batas atas mencegah DoS argon2); token kedaluwarsa 24 jam. | ⚠️ tanpa logout/pencabutan token; register mengungkap email terdaftar (`EMAIL_TAKEN`) |
| A08 | Software or Data Integrity Failures | Webhook: HMAC atas `timestamp.rawBody` + jendela anti-replay 5 menit + idempotency key UNIQUE. Image hanya di-push setelah test lulus, ditandai SHA commit, dan tidak di-push dari pull request. | ✅ |
| A09 | Security Logging & Alerting Failures | Setiap request tercatat (method, path, status, durasi) termasuk 401/403/429; signature webhook yang ditolak dicatat dengan IP; log tidak memuat token atau password. | ⚠️ tanpa alerting/agregasi log |
| A10 | Mishandling of Exceptional Conditions | Error handler terpusat; transaksi gagal → rollback penuh (pesanan campuran all-or-nothing); sweeper menangkap error per putaran; aplikasi **fail-closed** jika konfigurasi tidak valid; body > 64 KB → 413 baik di nginx maupun di aplikasi. | ✅ |

**Perubahan yang dibuat dari tinjauan ini:**
- Default secret (`JWT_SECRET`, `WEBHOOK_SECRET`, password organizer, `DATABASE_URL`) dihapus
  dari kode dan compose. Sebelumnya, deploy yang lupa mengisi env akan berjalan dengan kunci
  JWT yang tertulis di repo publik, sehingga siapa pun bisa memalsukan token ORGANIZER.
- Panjang minimum secret dinaikkan ke 32 karakter (256 bit untuk HS256).
- Rate limit khusus `/auth/login` (10/menit per IP), terpisah dari register.
- `bodyLimit` 64 KB di aplikasi (defense in depth jika API dijangkau tanpa nginx).
- `Cache-Control: no-store` untuk respons yang berisi token dan kode tiket.
- Log peringatan saat signature webhook ditolak.

**Risiko yang diterima, dan alasannya:**
- *Penimbunan kuota dengan banyak akun* (A06): registrasi terbuka, jadi orang bisa membuat
  banyak akun dan menahan kuota masing-masing 4 tiket selama 15 menit. Mitigasi saat ini: rate
  limit register per IP dan kuota yang kembali otomatis. Langkah produksi: verifikasi email/nomor
  HP, CAPTCHA, atau limit per perangkat.
- *Enumerasi email lewat register* (A07): `409 EMAIL_TAKEN` memberi tahu email sudah terdaftar.
  Dipilih demi UX yang jelas; di produksi diganti alur verifikasi email.
- *Header `X-Upstream`* memperlihatkan IP internal replika. Sengaja, untuk demo load balancing;
  dihapus untuk deployment sungguhan.

---

## 11. Batasan yang disadari & langkah berikutnya

| Batasan | Langkah berikutnya |
|---|---|
| `REFUND_*` hanya dicatat, tidak ada eksekusi refund sungguhan | Integrasi API refund penyedia + job yang memproses pembayaran berstatus refund |
| Tidak ada logout / pencabutan JWT | Refresh token + daftar token yang dicabut |
| Rate limit hanya per IP (di nginx) | Limit per pengguna (berdasarkan token) untuk endpoint pesan |
| Sisa kuota yang ditampilkan bisa tertinggal ≤1 detik | Cukup untuk kasus ini; bisa dipercepat dengan interval lebih kecil |
| Hot row per tipe tiket | Cukup untuk event kecil; untuk skala besar: pecah counter per bucket atau antrean di depan DB |
| Daftar event/pesanan tanpa paginasi | Paginasi berbasis cursor (UUIDv7 sudah berurutan waktu, cocok sebagai cursor) |
| Event tidak bisa diedit atau dihapus | Endpoint edit dengan aturan: kuota tidak boleh diturunkan di bawah yang sudah terjual |
| Sweeper jalan di setiap replika API (3 sweeper bekerja bersamaan) | Sudah aman berkat `SKIP LOCKED`; bisa dipisah jadi satu worker sendiri tanpa ubah logika |
| Gateway tanpa TLS | Terminasi HTTPS di nginx (sertifikat) saat di-deploy ke luar lokal |
| Action GitHub di-pin ke tag, belum ada Dependabot | Pin ke commit SHA + Dependabot untuk npm, Docker, dan Actions |
