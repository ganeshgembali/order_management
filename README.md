# TradeFlow AI

**TradeFlow AI — Wholesale Commerce & Operations Platform**

*Smarter Ordering. Intelligent Inventory. Better Business.*

TradeFlow AI lets wholesale customers order over WhatsApp by typing, sending a
photo of an order list, recording a voice note or sharing a PDF purchase order.
Every input is turned into text and goes through one order pipeline: AI
extraction, catalogue matching, price, stock and credit checks, customer
confirmation, then admin approval. The admin dashboard manages orders,
inventory, customers, credit, payments, reminders, invoices and reports.

(The GitHub repository keeps its original name, `order_management`.)

## Known limitations

- **Real-model checks:** the OCR, speech-to-text and vision model choices have
  not been checked against a live SIE account. Run
  `verify_sie_models.py --catalogue` before relying on them.
- **Staff accounts:** there is one admin token. Staff accounts and roles
  (owner, sales, accounts, inventory) are not implemented.
- **Stock reservation:** pending orders do not reserve stock. Stock is
  checked when an order is created and again, atomically, on approval.
- **Transactions:** balance and ledger updates use conditional single-document
  writes with compensation, not multi-document transactions.
- **Meta Cloud API:** media sent through the optional Meta webhook is not
  processed; the media pipeline is built for Twilio.

## How the applications fit together

| Component | Default address | Purpose |
| --- | --- | --- |
| React + Vite frontend | `http://localhost:5173` | Admin dashboard |
| Express backend | `http://localhost:5000` | Webhooks, MongoDB, order processing and admin API |
| FastAPI AI service | `http://127.0.0.1:8000` | SIE order extraction, embeddings, OCR, speech-to-text and PDF text |
| MongoDB | Your configured URI | Customers, conversations, messages, media jobs, products, orders and ledger |

## Multimodal ordering

```
Text   ─────────────────────────────┐
Photo  ─ OCR (vision fallback) ─────┤
Voice  ─ speech-to-text ────────────┼─> text ─> Qwen extraction ─> BGE-M3 / exact match
PDF    ─ PyMuPDF text + OCR pages ──┘          ─> Qwen rerank ─> MongoDB price, stock, credit
                                               ─> customer CONFIRM ─> pending order ─> admin approval
```

- **Webhook:** the Twilio webhook validates the signature, stores the message
  and, for media, creates a `media_jobs` record (one per MessageSid) and
  returns immediately.
- **Worker:** a worker inside the backend claims jobs from MongoDB, downloads
  the file with the existing Twilio downloader, checks the real file type
  from its bytes, stores it privately (`backend/storage/media`, hash-named)
  and asks the AI service for text. A file already read before (same SHA-256)
  reuses the stored result, so it is never paid for twice.
- **Retries:** transient failures retry with backoff up to
  `MEDIA_JOB_MAX_ATTEMPTS`. Jobs left `PROCESSING` after a restart are picked
  up again. If the order pipeline was already running, the job goes to
  `NEEDS_REVIEW` instead, so the customer never gets a second summary.
- **Confirmation:** orders from photos, voice notes and PDFs are shown back
  to the customer with catalogue names, prices, total and a credit note. The
  pending order is created only after the customer replies **CONFIRM**.
  Corrections such as "change rice to 25 bags", "replace basmati with sona
  masoori", "remove sunflower oil" or "add 10 bags of toor dal" update the
  draft and show the summary again. Status and credit questions are answered
  without losing the open confirmation. Typed orders keep their direct
  behaviour unless `REQUIRE_TEXT_ORDER_CONFIRMATION=1`.
- **Unreadable input:** blurry or empty photos, silence, unsupported audio,
  and encrypted, malformed or oversized PDFs get a clear WhatsApp reply. The
  job shows as `NEEDS_REVIEW` under Settings > Media processing queue and in
  the WhatsApp Inbox, where an admin can retry it.
- **Retention:** stored files are deleted after `MEDIA_RETENTION_DAYS`. The
  extracted text and job history are kept.

### SIE models

One SIE API key (`SIE_API_KEY`) is used for every model. Each task has its own
model setting in `ai-service/.env`.

| Task | Setting | Default | Why |
| --- | --- | --- | --- |
| Extraction, intents, reranking, replies, order edits | `SIE_LLM_MODEL` | your existing Qwen model | unchanged |
| Embeddings (1024-d) | `SIE_EMBEDDING_MODEL` | `BAAI/bge-m3` | unchanged; existing vectors stay valid |
| Photo and scanned-page OCR | `SIE_OCR_MODEL` | `zai-org/GLM-OCR` | built for receipts and handwriting from photos |
| Scanned PDF pages (optional) | `SIE_PDF_OCR_MODEL` | falls back to `SIE_OCR_MODEL` | set `lightonai/LightOnOCR-2-1B` to try its table layout |
| Voice notes | `SIE_STT_MODEL` | `openai/whisper-large-v3-turbo` | about 100 languages incl. Hindi and Telugu; accepts OGG |
| Package photos (optional) | `SIE_VISION_MODEL` | empty | only used if the catalogue lists `image` input, e.g. `Qwen/Qwen3-VL-8B-Instruct` |

NVIDIA Parakeet TDT 0.6B v3 is cheaper but supports about 25 languages,
mainly European, so it is not the default for Hindi and Telugu customers.

Check what your account can use before relying on it (no credits used):

```bat
cd ai-service
.venv\Scripts\python.exe verify_sie_models.py --catalogue
.venv\Scripts\python.exe verify_sie_models.py --estimate
```

To make one minimal real request to each of the four models (Qwen chat,
BGE-M3 embedding, GLM-OCR, Whisper). This uses a few credits:

```bat
.venv\Scripts\python.exe verify_sie_models.py --smoke-test
```

Optional flags: `--image my_photo.jpg` and `--audio my_voice.ogg` use your
own small samples (under 2 MB). `--only ocr,stt` tests a subset.
`--provision-timeout 300` sets how long to wait for cold starts.

Cost controls: size, page, OCR-page and voice-duration limits are enforced
before any model call (`MEDIA_*` settings in `ai-service/.env`). Text PDFs use
PyMuPDF and never call a model. Vision is called only when OCR finds almost no
text. Every SIE call logs its request id and credits as `sie_usage`; prompts,
files and keys are never logged.

### Optional: FFmpeg and local transcription on Windows

WhatsApp voice notes are OGG/Opus, which the STT model accepts directly, so
FFmpeg is **not required**. It is only used to convert rare AMR/AAC/3GP
files. To enable it:

```bat
winget install --id Gyan.FFmpeg -e
```

Open a new terminal and check `ffmpeg -version`. Alternatively, download a
release build from https://www.gyan.dev/ffmpeg/builds/, unzip it, and set
`FFMPEG_PATH=C:\ffmpeg\bin\ffmpeg.exe` in `ai-service/.env`.

Local Faster-Whisper is an optional fallback that is used only when SIE
speech-to-text fails:

```bat
cd ai-service
.venv\Scripts\python.exe -m pip install faster-whisper
```

Then set `LOCAL_STT_FALLBACK=faster-whisper` (and optionally
`LOCAL_STT_MODEL=small`) in `ai-service/.env`.

## Dashboard

The dashboard has eight pages:

- **Dashboard:** KPIs, 14-day sales chart, order-status chart, low stock and recent activity.
- **Orders:** search, filters, details, approve with payment mode, reject with reason, and invoice PDF.
- **Products & Inventory:** search, category and stock filters, pagination, add and edit forms.
- **Customers:** credit terms, due status, payments, order history, conversation and ledger.
- **Credit & Payments:** receivables, overdue accounts, recent payments and payment reminders.
- **WhatsApp Inbox:** per-customer threads with photo, audio and PDF previews, OCR text, transcripts, processing status, draft items and confirmation state.
- **Reports:** daily, weekly and monthly sales, product- and customer-wise sales, outstanding debt, collections and low stock, with CSV export that opens in Excel.
- **Settings:** business details for invoices, notification preferences, model and worker status (secrets are never shown), media processing queue, and audit history.

Admin actions are written to `audit_logs`. These include approvals and
rejections, payments, reversals, adjustments, credit-profile changes, price
and stock changes, settings changes, media retries and reminders.

Payment reminders are sent only when an admin clicks **Send reminder**.
Inside WhatsApp's 24-hour service window they go as a normal message.
Outside it they need an approved template (`TWILIO_REMINDER_CONTENT_SID`).
The same customer cannot be reminded twice within 20 hours.



The Twilio Sandbox webhook is the recommended local WhatsApp setup. The Meta
Cloud API webhook remains available as a separate, optional integration.

## Prerequisites

- Git
- Node.js **22.12 or newer** (the current Vite and Twilio dependencies require
  recent Node.js versions)
- Python **3.12 or newer**
- A MongoDB database that the backend can access
- SIE API credentials (one key) and model names for extraction, embeddings, OCR and speech-to-text
- A Twilio account with the WhatsApp Sandbox enabled to test inbound WhatsApp
  messages
- ngrok (or another HTTPS tunnel) when receiving provider webhooks locally

## Clone the repository

```powershell
git clone https://github.com/ganeshgembali/order_management.git
Set-Location .\order_management
```

## Configure environment files

Environment files contain private credentials. Copy the examples, fill in
your own values, and never commit the resulting `.env` files.

### Backend

```powershell
Copy-Item .\backend\.env.example .\backend\.env
```

Set these values in `backend/.env`:

| Variable | Required for | What to enter |
| --- | --- | --- |
| `MONGODB_URI` | Backend startup | MongoDB connection URI for the database to use |
| `ADMIN_API_TOKEN` | Admin dashboard and admin API | A long, random private token. The dashboard prompts for this token. |
| `AI_SERVICE_URL` | AI order processing | Usually `http://127.0.0.1:8000` for local development |
| `TWILIO_ACCOUNT_SID` | Twilio | Account SID for the Twilio account that owns the sender |
| `TWILIO_AUTH_TOKEN` | Twilio | Auth token for that same Twilio account |
| `TWILIO_WHATSAPP_FROM` | Twilio | Sandbox sender, usually `whatsapp:+14155238886` |
| `TWILIO_WEBHOOK_PUBLIC_URL` | Twilio inbound webhook | The exact public HTTPS callback URL, including `/webhooks/twilio/whatsapp` |

Generate a local admin token with:

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Copy the output into `ADMIN_API_TOKEN`; do not paste it into source files,
README content, screenshots, or chat messages.

`PORT`, `FRONTEND_ORIGIN`, `AI_SERVICE_TIMEOUT_MS`, `PRODUCT_MATCH_THRESHOLD`
and `PRODUCT_AMBIGUITY_GAP` have working defaults in the example file.

### Sample product catalogue

The provided 70-product sample catalogue is not inserted automatically. After
configuring `MONGODB_URI` in `backend/.env`, import it from the `backend`
directory:

```powershell
npm run import:sample-catalogue
```

The import adds products that are not already present by product code or SKU.
Existing products, prices, and stock are left unchanged.

### AI service

```powershell
Copy-Item .\ai-service\.env.example .\ai-service\.env
```

Set `SIE_BASE_URL`, `SIE_API_KEY`, and `SIE_LLM_MODEL` to values from your SIE
account. The embedding model is set to `BAAI/bge-m3`; the service requires its
embeddings to be 1024 dimensions. `SIE_TIMEOUT_SECONDS` defaults to 25 and
limits SIE requests.

### Optional Meta Cloud API

You do **not** need Meta credentials when using only the Twilio Sandbox. To
enable the separate Meta integration, configure `WHATSAPP_VERIFY_TOKEN`,
`WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_API_VERSION`,
and `META_APP_SECRET` in `backend/.env`. Configure Meta's callback as
`https://<your-public-host>/webhook` and subscribe to the `messages` field.

## Install dependencies

Run each setup once from the repository root:

```powershell
Set-Location .\backend
npm ci

Set-Location ..\frontend
npm ci

Set-Location ..\ai-service
py -3.12 -m venv .venv
.\.venv\Scripts\python.exe -m pip install --upgrade pip
.\.venv\Scripts\python.exe -m pip install -r requirements.txt

Set-Location ..
```

## Start the application

Open three PowerShell terminals at the repository root. Start the AI service
first so it is available when customers submit orders.

**Terminal 1 — AI service**

```powershell
Set-Location .\ai-service
.\.venv\Scripts\python.exe -m uvicorn app:app --reload --host 127.0.0.1 --port 8000
```

**Terminal 2 — backend**

```powershell
Set-Location .\backend
npm start
```

**Terminal 3 — admin dashboard**

```powershell
Set-Location .\frontend
npm run dev
```

Open the frontend URL printed by Vite, normally
`http://localhost:5173`. Enter the same `ADMIN_API_TOKEN` configured in the
backend. The backend health endpoint is `http://localhost:5000/health`; the
AI service health endpoint is `http://127.0.0.1:8000/health`.

## Windows CMD quick start

The same steps as above, for `cmd.exe`. Run them from the repository root after
filling in `backend\.env` and `ai-service\.env`.

```bat
copy backend\.env.example backend\.env
copy ai-service\.env.example ai-service\.env

cd backend
npm ci
npm run import:sample-catalogue
npm run migrate:credit
cd ..

cd frontend
npm ci
cd ..

cd ai-service
py -3.12 -m venv .venv
.venv\Scripts\python.exe -m pip install -r requirements.txt
cd ..
```

Then start each service in its own CMD window, starting with the AI service:

```bat
:: Window 1 - AI service
cd ai-service
.venv\Scripts\python.exe -m uvicorn app:app --reload --host 127.0.0.1 --port 8000

:: Window 2 - backend
cd backend
npm start

:: Window 3 - dashboard (http://localhost:5173)
cd frontend
npm run dev

:: Window 4 - public tunnel for Twilio (copy the https address into
:: TWILIO_WEBHOOK_PUBLIC_URL as <address>/webhooks/twilio/whatsapp, then restart the backend)
ngrok http 5000
```

Generate `ADMIN_API_TOKEN` with:

```bat
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

### Required environment variables

| File | Variable | Purpose |
| --- | --- | --- |
| `backend/.env` | `MONGODB_URI`, `ADMIN_API_TOKEN` | Database and dashboard access |
| `backend/.env` | `AI_SERVICE_URL` | AI service address (`http://127.0.0.1:8000`) |
| `backend/.env` | `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_WHATSAPP_FROM`, `TWILIO_WEBHOOK_PUBLIC_URL` | Twilio WhatsApp |
| `backend/.env` | `TWILIO_SANDBOX_TEST_MODE=1`, `TWILIO_SANDBOX_EXPECTED_FROM`, `TWILIO_SANDBOX_ALLOWED_TO` | Sandbox sending. List **every** test phone number, comma separated, or replies to unlisted numbers are blocked. |
| `ai-service/.env` | `SIE_BASE_URL`, `SIE_API_KEY` | SIE endpoint and key |
| `ai-service/.env` | `SIE_LLM_MODEL` | Qwen chat model name (extraction, reranking, grounded replies). No default. |
| `ai-service/.env` | `SIE_EMBEDDING_MODEL` | `BAAI/bge-m3` (1024 dimensions) |
| `ai-service/.env` | `SIE_OCR_MODEL`, `SIE_STT_MODEL` | OCR and speech-to-text models (same SIE key) |
| `ai-service/.env` (optional) | `SIE_PDF_OCR_MODEL`, `SIE_VISION_MODEL`, `MEDIA_*` limits, `FFMPEG_PATH`, `LOCAL_STT_FALLBACK` | PDF OCR override, package photos, cost limits, optional converters |
| `backend/.env` (optional) | `MEDIA_STORAGE_DIR`, `MEDIA_RETENTION_DAYS`, `MEDIA_JOB_MAX_ATTEMPTS`, `MEDIA_SEND_ACK`, `MEDIA_WORKER_DISABLED`, `REQUIRE_TEXT_ORDER_CONFIRMATION` | Media worker, storage and confirmation behaviour |
| `backend/.env` (optional) | `TWILIO_REMINDER_CONTENT_SID` | Approved template for reminders outside the 24-hour window |
| `backend/.env` (optional) | `PRODUCT_RERANK_CONFIDENCE_THRESHOLD`, `AI_SERVICE_TIMEOUT_MS`, `PORT`, `FRONTEND_ORIGIN` | Tuning; working defaults |
| `frontend` (optional) | `VITE_API_BASE_URL` | Backend address for the dashboard (default `http://localhost:5000`) |
| `backend/.env` (tests only) | `TEST_MONGO_URI`, `TEST_MONGO_EXPECTED_DATABASE`, `TEST_MONGO_ALLOWED_HOSTNAME`, `RUN_ISOLATED_WORKFLOW_TESTS` | Dedicated test database for `npm run test:workflow` |

### Order workflow tests on a dedicated MongoDB

`npm run test:workflow` runs the order workflow (extraction to approval, two
customers, stock and credit, order numbers, dashboard API) and the
multimodal workflow (photo, voice and PDF orders through the media worker,
confirmation and corrections, retries, recovery, retention, reports,
invoices, reminders and audit) with WhatsApp and AI calls replaced by test
doubles. The two files run one after the other. It only runs when
`RUN_ISOLATED_WORKFLOW_TESTS=1` and the `TEST_MONGO_*` variables point to an
empty database whose name contains `test`. It refuses any other database.

```bat
cd backend
set RUN_ISOLATED_WORKFLOW_TESTS=1
npm run test:workflow
```

Run it against a **real MongoDB** test database (for example a local `mongod`
or a separate Atlas database). Do not set `TEST_MONGO_FERRETDB_COMPAT`; that
flag exists only for a MongoDB-compatible emulator that lacks pipeline updates
and is not evidence that production MongoDB operations work. The atomic
order-number test is skipped under that flag.

## Add products before testing orders

The application does not automatically populate a new database with a product
catalogue. In the dashboard:

1. Open **Products** and add each product with its unique product code, name,
   unit, actual price, current stock, and useful aliases.
2. Include brand and pack size where they distinguish products.
3. Active products are embedded automatically when created or updated. The
   sample catalogue importer indexes active products and reports failures.
4. To regenerate missing or outdated embeddings for existing active products,
   configure a dedicated reindex-only test database and explicitly enable test
   mode. Existing unchanged embeddings are skipped. The reindex database must be
   different from the workflow integration-test database. The admin API also
   provides a secured bulk reindex operation for normal application use.

```powershell
Set-Location .\backend
$env:REINDEX_TEST_MODE = "1"
npm run reindex:products
Remove-Item Env:REINDEX_TEST_MODE
```

Before running the command, configure these variables locally in
`backend/.env`: `REINDEX_TEST_MONGO_URI`,
`REINDEX_TEST_EXPECTED_DATABASE`, `REINDEX_TEST_ALLOWED_HOSTNAME`, and
`TEST_MONGO_EXPECTED_DATABASE`. The URI database must exactly equal the
expected reindex database, and its hostname must exactly match the separately
configured allowed hostname. The reindex database must differ from the
workflow-test database. Use a separate database-scoped user with `readWrite`
on only the reindex database. The command displays only the validated database
name; it never logs the URI or credentials.

The workflow integration suite uses a fixed database named by
`TEST_MONGO_EXPECTED_DATABASE`, not a generated database. Configure
`TEST_MONGO_URI`, `TEST_MONGO_EXPECTED_DATABASE`, and
`TEST_MONGO_ALLOWED_HOSTNAME` locally. The URI's database and hostname must
exactly match those expected values. Use a separate database-scoped user with
`readWrite` on only this workflow-test database. The database must contain no
application data before the first run. The suite takes an ownership lock,
clears only its known application collections, removes its test data at
teardown, and never drops the database. A stale lock or existing data causes
the test to abort for manual cleanup.

Keep catalogue prices and stock accurate; pending order totals use the values
stored in MongoDB.

## Connect the Twilio WhatsApp Sandbox

1. Start the backend on port `5000`.
2. In another terminal, run `ngrok http 5000` and copy the HTTPS forwarding
   address shown by ngrok.
3. Set `TWILIO_WEBHOOK_PUBLIC_URL` to that exact address followed by
   `/webhooks/twilio/whatsapp`, for example
   `https://<your-ngrok-host>/webhooks/twilio/whatsapp`.
4. Restart the backend after changing `.env`.
5. In the Twilio Console, activate the WhatsApp Sandbox and set **When a
   message comes in** to the same URL with method **HTTP POST**.
6. Join the Sandbox from your test WhatsApp account using the join phrase
   shown in the Twilio Console.
7. For a manually initiated Sandbox test, set
   `TWILIO_SANDBOX_TEST_MODE=1`,
   `TWILIO_SANDBOX_EXPECTED_FROM=whatsapp:+14155238886`, and
   `TWILIO_SANDBOX_ALLOWED_TO` to only the test number that joined the
   Sandbox. The configured `TWILIO_WHATSAPP_FROM` must match that expected
   Sandbox sender. With the mode unset or disabled, outbound messages from the
   Sandbox sender are blocked. Other configured production senders retain the
   existing production behavior.
8. With the backend running, manually send `Hi` from the allowlisted Sandbox
   phone. Confirm that the reply arrives only at that number. This is the
   explicit manual invocation; automated tests never send real messages.
   The existing webhook verifies `X-Twilio-Signature` and must remain enabled.
   The outbound service rejects all Sandbox recipients outside the allowlist.
   Set the mode back to `0` and clear the allowlist when this check is complete.
9. To continue manually, send a text order. A new customer is asked for a
   name; after registration, the original order is resumed and submitted for
   admin approval.

The webhook validates `X-Twilio-Signature` against the configured public URL.
Keep signature verification enabled. If ngrok assigns a new hostname, update
both the backend environment variable and Twilio's callback setting.

WhatsApp permits free-form replies during the customer-service window after an
inbound message. Out-of-window business-initiated notifications require an
approved WhatsApp template. The current Twilio outbound service sends free-form
text, so delayed admin approval or rejection notifications may be rejected
outside that window. No real WhatsApp message is sent by the automated tests.

Text orders are processed by the AI service. Twilio image, audio and PDF
attachments can be recorded/downloaded, but their contents are not currently
OCR-processed or transcribed into orders.

## Order and admin workflow

- New senders are registered after providing a valid name; the first message
  is retained and processed after registration.
- Product matching considers names, aliases, embeddings and requested brand,
  unit and pack size. Ambiguous matches prompt the customer for clarification.
- Stock, credit and the MongoDB product price are checked before a pending
  order is created.
- Pending and held orders appear in the dashboard. Admin approval rechecks
  stock and credit; approval/rejection notifications use the configured
  WhatsApp provider.
- Admin API routes are protected by the Bearer token configured in
  `ADMIN_API_TOKEN`. The dashboard checks a token with `GET /api/admin/session`
  before storing it in `sessionStorage`; invalid tokens are never stored.

## WhatsApp account questions

Customers can ask about their own orders and account. The customer is always
the authenticated WhatsApp sender, and every value in the reply is read from
MongoDB by the backend. Qwen only classifies the question; it never supplies
an amount, status or date.

| Customer asks | Intent | Reply contains |
| --- | --- | --- |
| "What is my order status?", "Where is my order?", "Show my latest order", "What happened to order ORD-2026-0001?" | `CHECK_ORDER_STATUS` | Order number, products and quantities, total, status, payment status, hold or rejection reason, due amount and date. With several open orders, the customer is asked which one. |
| "How much do I owe?", "How much credit is available?" | `CHECK_CREDIT` | Credit limit, outstanding balance, available credit |
| "When is my payment due?", "Can I pay part of my bill?" | `CHECK_PAYMENT_DUE` | Outstanding balance, next due date, overdue amount |

Status and account questions take priority over an open product
clarification, and they still work if the AI service is unavailable.

## Credit sales and payments

- **Credit profile** (Customers > customer > Credit profile): credit
  enabled, credit limit, payment terms in days and account status. A
  customer with credit disabled or a zero limit is never given credit
  automatically; the order is held and the customer is told why.
- **Order approval**: the admin chooses how the sale is paid. *Credit* adds
  the total to the outstanding balance after re-checking available credit, and
  sets a due date from the payment terms. *Cash, UPI, bank transfer* or
  *cheque* records the order as paid and leaves credit untouched. An admin can
  approve an over-limit credit sale only by recording a reason; it is stored on
  the order and in the ledger.
- **Payments** (Record payment): full or partial; cash, UPI, bank transfer or
  cheque; reference number (required except for cash), payment date and notes.
  Overpayments are rejected. A reference already recorded for the customer is
  rejected, and resubmitting the same form is recorded once. Payments are
  applied to the oldest unpaid credit orders first.
- **Ledger** (`credit_transactions` collection): every opening balance,
  credit sale, payment, adjustment and reversal, with order number, date and
  the admin who recorded it. `Customer.outstandingAmount` is kept as a
  synchronized snapshot of the ledger total, and the customer screen warns if
  the two ever differ. Balance changes happen only through ledger entries.
- **Migration**: on startup (or `npm run migrate:credit`), each customer's
  existing non-zero `outstandingAmount` is recorded once as an opening-balance
  entry. Running it again creates nothing, and balances are never reset.

## Tests and checks

**Backend unit and route tests**

```powershell
Set-Location .\backend
npm test
```

**Full MongoDB and AI order-workflow integration tests**

These tests require a running AI service with working SIE credentials and an
explicit `TEST_MONGO_URI` for a dedicated test database. Set
`TEST_MONGO_EXPECTED_DATABASE` and `TEST_MONGO_ALLOWED_HOSTNAME` separately;
the parsed URI database and hostname must match exactly. There is no fallback
to `MONGO_URI`, `MONGODB_URI`, or `DATABASE_URL`. The suite uses a fixed
database for compatibility with a database-scoped `readWrite` user, refuses
existing application data or unknown collections, and acquires an ownership
lock. Teardown clears only the suite's known application collections and
removes the lock; it does not drop the database.

```powershell
Set-Location .\backend
$env:RUN_ORDER_WORKFLOW_INTEGRATION = "1"
npm test
Remove-Item Env:RUN_ORDER_WORKFLOW_INTEGRATION
```

Configure the three `TEST_MONGO_*` variables in the local backend environment
before enabling the suite. The integration tests use real records only in
that fixed test database and the configured AI service. Outbound Twilio calls
use a test sender, so the suite does not message real customers. Never set the
workflow URI to the reindex database or an application/production database.

**AI service tests**

```powershell
Set-Location .\ai-service
.\.venv\Scripts\python.exe -m unittest discover -s tests -v
```

**Frontend production build**

```powershell
Set-Location .\frontend
npm run build
```

To check live SIE connectivity and the embedding dimension:

```powershell
Set-Location .\ai-service
.\.venv\Scripts\python.exe verify_sie_models.py --smoke-test
```

## Troubleshooting

- **MongoDB connection fails:** verify `MONGODB_URI`, network access and the
  database user's permissions. The backend creates its indexes during
  startup.
- **Port already in use:** stop the old server or choose another `PORT` in
  `backend/.env`; update the frontend API URL and webhook URL to match.
- **Twilio returns 403:** verify the SID and auth token are from the account
  that owns the Sandbox sender, and that `TWILIO_WEBHOOK_PUBLIC_URL` exactly
  matches the HTTPS URL configured in Twilio.
- **AI requests fail:** start the AI service, check its `/health` endpoint,
  and verify the SIE endpoint, API key and model names in
  `ai-service/.env`.
- **Dashboard returns 401/503:** set `ADMIN_API_TOKEN` in `backend/.env`,
  restart the backend, then enter that token in the dashboard.

## Security notes

- Never commit `.env` files, API keys, auth tokens, database URIs or generated
  production data.
- Keep the admin token private and use HTTPS for public webhooks.
- Do not disable Twilio or Meta webhook signature validation.
