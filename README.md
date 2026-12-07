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

### FFmpeg (required for WhatsApp voice notes) and local transcription on Windows

WhatsApp voice notes arrive as OGG/Opus. Before transcription the AI service:

1. Checks every Ogg page and its CRC. A cut-off or damaged file is rejected
   with `INCOMPLETE_AUDIO` or `CORRUPT_AUDIO` and the customer is asked to
   record again; no model call is made.
2. Converts the audio with FFmpeg to 16 kHz, mono, 16-bit PCM WAV, which is
   what Whisper is sent.

FFmpeg is therefore **required** for voice notes. Without it a voice note
fails with `FFMPEG_UNAVAILABLE` (shown in Settings > Media processing
queue) and is not retried. WAV and MP3 files are still sent unconverted
when FFmpeg is missing. Install it with:

```bat
winget install --id Gyan.FFmpeg -e
```

Open a new terminal and check `ffmpeg -version`. Alternatively, download a
release build from https://www.gyan.dev/ffmpeg/builds/, unzip it, and set
`FFMPEG_PATH=C:\ffmpeg\bin\ffmpeg.exe` in `ai-service/.env`. `FFMPEG_PATH`
wins over `PATH`; if it points to a missing file, FFmpeg counts as
unavailable. `GET http://127.0.0.1:8000/config` reports `ffmpegAvailable`.

The backend also checks that the downloaded file is as long as Twilio's
`Content-Length` header says. An incomplete download is retried; an invalid
file is not.

Local Faster-Whisper is an optional fallback that is used only when SIE
speech-to-text fails:

```bat
cd ai-service
.venv\Scripts\python.exe -m pip install faster-whisper
```

Then set `LOCAL_STT_FALLBACK=faster-whisper` (and optionally
`LOCAL_STT_MODEL=small`) in `ai-service/.env`.

## Dashboard

A light, navy-and-teal interface with a grouped, collapsible sidebar
(Overview, Operations, Finance, System) that becomes a slide-out drawer on
tablets and phones. Sidebar counters show orders awaiting approval, media
needing review, low-stock products and overdue accounts. Pages have their own
addresses (`#/orders`, `#/settings`, ...), so reload and the browser Back
button work. Animations are short and are turned off when the operating
system's "reduce motion" setting is on. All figures come from the backend;
nothing is sample data.

The dashboard has eight pages:

- **Dashboard:** "needs attention" alerts, key figures, 14-day approved-sales chart, order pipeline, recent orders, media processing, low stock, customer activity and recent payments.
- **Orders:** status tabs with counts, search, payment filter, details in a side panel, approve with payment mode, reject with reason, and invoice PDF.
- **Products & Inventory:** search, category and stock filters, pagination, add and edit forms.
- **Customers:** summary figures, credit terms and due status; each customer opens in a side panel with credit overview, ledger, orders and conversation tabs.
- **Credit & Payments:** receivables, overdue accounts, recent payments and payment reminders.
- **WhatsApp Inbox:** per-customer threads with photo, audio and PDF previews, OCR text, transcripts, processing status, draft items and confirmation state.
- **Reports:** daily, weekly and monthly sales, product- and customer-wise sales, outstanding debt, collections and low stock, with CSV export that opens in Excel.
- **Settings:** tabs for business profile (invoice details, notification preferences), AI models & processing (secrets are never shown), media queue with Retry, and audit history.

Admin actions are written to `audit_logs`. These include approvals and
rejections, payments, reversals, adjustments, credit-profile changes, price
and stock changes, settings changes, media retries and reminders.

Payment reminders are sent only when an admin clicks **Send reminder**.
Inside WhatsApp's 24-hour service window they go as a normal message.
Outside it they need an approved template (`TWILIO_REMINDER_CONTENT_SID`).
The same customer cannot be reminded twice within 20 hours.



The Twilio Sandbox webhook is the recommended local WhatsApp setup. The Meta
Cloud API webhook remains available as a separate, optional integration.

## Windows setup guide (CMD)

All commands below are for **Command Prompt (cmd.exe)**. In VS Code, open
four terminal tabs and pick *Command Prompt* as the profile for each (the
dropdown next to **+** in the Terminal panel, or set
`"terminal.integrated.defaultProfile.windows": "Command Prompt"`).

| Tab | Runs | Folder | Local URL |
| --- | --- | --- | --- |
| 1 | Python FastAPI AI service | `ai-service` | http://127.0.0.1:8000 |
| 2 | Node.js Express backend (webhooks, admin API, media worker) | `backend` | http://localhost:5000 |
| 3 | React + Vite dashboard | `frontend` | http://localhost:5173 |
| 4 | ngrok tunnel to the backend (Twilio, and the Vercel dashboard) | any | `https://<name>.ngrok-free.app` |

### 1. Required software

| Software | Version | Check with |
| --- | --- | --- |
| Git | any recent | `git --version` |
| Node.js | **22.12 or newer** (Vite and Twilio need it) | `node --version` |
| Python | **3.12** (`sie-sdk` requires 3.12+) | `py -3.12 --version` |
| FFmpeg | any recent build | `ffmpeg -version` |
| ngrok | v3 | `ngrok version` |

Install with winget (or from each project's website):

```bat
winget install --id Git.Git -e
winget install --id OpenJS.NodeJS.LTS -e
winget install --id Python.Python.3.12 -e
winget install --id Gyan.FFmpeg -e
winget install --id Ngrok.Ngrok -e
```

Close and reopen VS Code afterwards so the new `PATH` is picked up.

**FFmpeg is required for WhatsApp voice notes.** Check it with
`ffmpeg -version`. If the command is not found, download a release build from
https://www.gyan.dev/ffmpeg/builds/, unzip it (for example to `C:\ffmpeg`)
and set `FFMPEG_PATH=C:\ffmpeg\bin\ffmpeg.exe` in `ai-service\.env`. Once the
AI service is running, http://127.0.0.1:8000/config must show
`"ffmpegAvailable": true`.

You also need accounts for MongoDB Atlas, Superlinked SIE, Twilio (with the
WhatsApp Sandbox enabled) and ngrok.

### 2. Get the code

```bat
git clone https://github.com/ganeshgembali/order_management.git
cd order_management
git checkout feat/multimodal-tradeflow
```

### 3. Create the environment files

Environment files hold private credentials. Copy the examples, fill them in
locally, and never commit them (`.env` is in `.gitignore`).

```bat
copy backend\.env.example backend\.env
copy ai-service\.env.example ai-service\.env
copy frontend\.env.example frontend\.env.local
```

Generate the admin token for the dashboard:

```bat
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Paste the output into `ADMIN_API_TOKEN` in `backend\.env`. Do not paste it into
source files, screenshots or chat messages.

#### MongoDB Atlas

1. Create a cluster, then a database user under **Database Access** with
   read/write rights on your application database.
2. Under **Network Access**, add your current IP address.
3. Under **Connect > Drivers**, copy the connection string and put it in
   `MONGODB_URI` in `backend\.env`, with the database name in the path, for
   example `mongodb+srv://<user>:<password>@<cluster-host>/tradeflow`.
   URL-encode special characters in the password.

The backend creates its indexes on startup and records any existing customer
balances as opening-balance ledger entries (safe to repeat).

#### SIE (Superlinked) API and models

One `SIE_API_KEY` is used for every model. In `ai-service\.env` set
`SIE_BASE_URL`, `SIE_API_KEY` and `SIE_LLM_MODEL` (your Qwen model, for example
`Qwen/Qwen3.8-27B-FP8`). The example file already contains
`SIE_EMBEDDING_MODEL=BAAI/bge-m3`, `SIE_OCR_MODEL=zai-org/GLM-OCR` and
`SIE_STT_MODEL=openai/whisper-large-v3-turbo`. See [SIE models](#sie-models)
for the optional settings and cost limits.

#### Environment variables

Names only; never commit the values.

| File | Variable | Required | Purpose |
| --- | --- | --- | --- |
| `backend\.env` | `MONGODB_URI` | yes | MongoDB Atlas connection string |
| `backend\.env` | `ADMIN_API_TOKEN` | yes | Dashboard and admin API token |
| `backend\.env` | `AI_SERVICE_URL` | yes | `http://127.0.0.1:8000` |
| `backend\.env` | `FRONTEND_ORIGIN` | yes | Allowed dashboard origins, comma separated: `http://localhost:5173` locally, plus your Vercel URL when deployed |
| `backend\.env` | `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_WHATSAPP_FROM` | for WhatsApp | Twilio account and sender (`whatsapp:+14155238886` for the Sandbox) |
| `backend\.env` | `TWILIO_WEBHOOK_PUBLIC_URL` | for WhatsApp | `https://<ngrok-domain>/webhooks/twilio/whatsapp`, exactly as entered in Twilio |
| `backend\.env` | `TWILIO_SANDBOX_TEST_MODE`, `TWILIO_SANDBOX_EXPECTED_FROM`, `TWILIO_SANDBOX_ALLOWED_TO` | for Sandbox replies | Sandbox sending. List **every** test phone number, comma separated, or replies to unlisted numbers are blocked |
| `backend\.env` | `TWILIO_REMINDER_CONTENT_SID` | optional | Approved template for payment reminders outside the 24-hour window |
| `backend\.env` | `PORT`, `AI_SERVICE_TIMEOUT_MS`, `PRODUCT_MATCH_THRESHOLD`, `PRODUCT_AMBIGUITY_GAP`, `PRODUCT_RERANK_CONFIDENCE_THRESHOLD` | optional | Working defaults in the example file |
| `backend\.env` | `MEDIA_STORAGE_DIR`, `MEDIA_RETENTION_DAYS`, `MEDIA_JOB_MAX_ATTEMPTS`, `MEDIA_SEND_ACK`, `MEDIA_WORKER_DISABLED`, `REQUIRE_TEXT_ORDER_CONFIRMATION` | optional | Media worker, storage and confirmation behaviour |
| `ai-service\.env` | `SIE_BASE_URL`, `SIE_API_KEY`, `SIE_LLM_MODEL` | yes | SIE endpoint, key and Qwen model |
| `ai-service\.env` | `SIE_EMBEDDING_MODEL`, `SIE_OCR_MODEL`, `SIE_STT_MODEL` | yes | Embeddings (1024-d), OCR and speech-to-text |
| `ai-service\.env` | `FFMPEG_PATH` | if `ffmpeg` is not on `PATH` | Full path to `ffmpeg.exe` |
| `ai-service\.env` | `SIE_PDF_OCR_MODEL`, `SIE_VISION_MODEL`, `MEDIA_*`, `LOCAL_STT_FALLBACK`, `SIE_TIMEOUT_SECONDS` | optional | PDF OCR override, package photos, cost limits, local STT fallback |
| `frontend\.env.local` | `VITE_API_BASE_URL` | production only | Backend URL baked into the dashboard build. Leave empty locally (uses `http://localhost:5000`) |
| `backend\.env` (tests only) | `TEST_MONGO_URI`, `TEST_MONGO_EXPECTED_DATABASE`, `TEST_MONGO_ALLOWED_HOSTNAME`, `RUN_ISOLATED_WORKFLOW_TESTS` | tests | Dedicated test database for `npm run test:workflow` |

### 4. Install dependencies (once)

```bat
cd ai-service
py -3.12 -m venv .venv
.venv\Scripts\python.exe -m pip install --upgrade pip
.venv\Scripts\python.exe -m pip install -r requirements.txt
cd ..\backend
npm ci
npm run import:sample-catalogue
npm run migrate:credit
cd ..\frontend
npm ci
cd ..
```

`import:sample-catalogue` adds the 70-product sample catalogue (existing
products are left unchanged). Both backend scripts need `MONGODB_URI`.

### 5. ngrok (once)

Sign in at https://dashboard.ngrok.com, copy your authtoken, then:

```bat
ngrok config add-authtoken <your-ngrok-authtoken>
```

Under **Domains**, claim your free static domain (for example
`your-name.ngrok-free.app`). A static domain keeps the same URL after every
restart, so Twilio, `TWILIO_WEBHOOK_PUBLIC_URL` and Vercel do not need
updating each time.

### 6. Start the four services

Start them in this order, each in its own VS Code terminal tab, from the
repository root.

```bat
:: Tab 1 - AI service
cd ai-service
.venv\Scripts\python.exe -m uvicorn app:app --host 127.0.0.1 --port 8000
```

```bat
:: Tab 2 - backend (also runs the media worker)
cd backend
npm start
```

```bat
:: Tab 3 - dashboard
cd frontend
npm run dev
```

```bat
:: Tab 4 - tunnel to the backend (use your static domain)
ngrok http --url=your-name.ngrok-free.app 5000
```

On older ngrok v3 releases use `--domain=` instead of `--url=`.

```bat
```

Without a static domain, run `ngrok http 5000` and copy the `https://...`
forwarding address it prints.

### 7. Check that each service is running

| Service | Open or run | Expected |
| --- | --- | --- |
| AI service | http://127.0.0.1:8000/health | `{"status":"ok"}` |
| AI models and FFmpeg | http://127.0.0.1:8000/config | model ids, `"apiKeyConfigured": true`, `"ffmpegAvailable": true` |
| Backend | http://localhost:5000/health | `{"status":"ok"}`; Tab 2 shows `MongoDB connected` and `Media processing worker started.` |
| Backend through ngrok | `curl -H "ngrok-skip-browser-warning: true" https://your-name.ngrok-free.app/health` | `{"status":"ok"}` |
| Dashboard | http://localhost:5173 | TradeFlow AI sign-in page; sign in with `ADMIN_API_TOKEN` |
| Models (optional) | `cd ai-service` then `.venv\Scripts\python.exe verify_sie_models.py --catalogue` | models listed; uses no credits |

Inside the dashboard, **Settings > AI models & processing** shows the
configured models, whether the media worker is running, and the media limits.

### 8. Connect the Twilio WhatsApp Sandbox

1. In `backend\.env` set `TWILIO_WEBHOOK_PUBLIC_URL=https://your-name.ngrok-free.app/webhooks/twilio/whatsapp`,
   plus `TWILIO_SANDBOX_TEST_MODE=1`,
   `TWILIO_SANDBOX_EXPECTED_FROM=whatsapp:+14155238886` and
   `TWILIO_SANDBOX_ALLOWED_TO=whatsapp:+91XXXXXXXXXX` (every test phone,
   comma separated). Restart the backend (Tab 2).
2. In the Twilio Console, open **Messaging > Try it out > Send a WhatsApp
   message > Sandbox settings** and set **When a message comes in** to the same
   URL with method **POST**.
3. From each test phone, send the Sandbox join phrase shown in the console to
   `+1 415 523 8886`.

More detail is in [Connect the Twilio WhatsApp Sandbox](#connect-the-twilio-whatsapp-sandbox).

### 9. Try an order

Use a phone that joined the Sandbox and is listed in `TWILIO_SANDBOX_ALLOWED_TO`.

| Test | What to send | What should happen |
| --- | --- | --- |
| Text order | `I need 20 bags of basmati rice` | A new number is first asked for a name. Then an order receipt; the order appears under **Orders** as *Pending approval*. |
| Voice note | Hold the mic and say "Send me twenty bags of basmati rice and five tins of sunflower oil" | "I received your voice note..." then a summary starting "From your voice note, I understood your order as:". Reply `CONFIRM`. |
| Photo | A clear photo of a written or printed list, e.g. "Basmati Rice - 20 bags" | Same flow with "From your photo...". |
| PDF | A purchase order PDF with product lines | Same flow with "From your PDF...". |
| Correction | Before confirming: `change rice to 25 bags`, `remove sunflower oil` | An updated summary; nothing is ordered until `CONFIRM`. |
| Status | `What is my order status?` | Order number, items, total and status. |

Then approve or reject the order in **Orders**. Photos, voice notes and PDFs
appear in **WhatsApp Inbox** with their preview, extracted text and
processing status; failed files are listed in **Settings > Media queue** with
a **Retry** button.

## Deploying the dashboard to Vercel

The React dashboard (`frontend`) is a static Vite build and can be hosted on
Vercel. The backend and AI service are **not** deployed to Vercel; for the
demo they keep running on your laptop behind ngrok.

```
Browser ──> Vercel (dashboard, static files)
   └──────> https://your-name.ngrok-free.app ──> laptop: backend :5000 ──> AI service :8000
Twilio ───> https://your-name.ngrok-free.app/webhooks/twilio/whatsapp
```

### Vercel project settings

Import `ganeshgembali/order_management` in Vercel (**Add New > Project**) and
enter:

| Setting | Value |
| --- | --- |
| Framework Preset | Vite |
| Root Directory | `frontend` |
| Build Command | `npm run build` |
| Output Directory | `dist` |
| Install Command | `npm ci` (default) |
| Production Branch (Settings > Git) | `feat/multimodal-tradeflow` |
| Node.js version (Settings > General) | 22.x |

`frontend/vercel.json` sets the same framework, build command and output
directory, and rewrites every path to `index.html`. The dashboard uses
`#/page` addresses, so the rewrite is not strictly required, but it keeps
reloads and shared links working.

### Environment variable

In **Settings > Environment Variables** add, for *Production* (and *Preview*
if you use preview deployments):

| Name | Value |
| --- | --- |
| `VITE_API_BASE_URL` | `https://your-name.ngrok-free.app` (no trailing slash) |

Vite reads this at **build time**, so redeploy (**Deployments > ... >
Redeploy**) after changing it. A production build without it shows "This
build has no backend address" on the sign-in page; it never falls back to
`localhost`. Only this public URL goes into the dashboard bundle; no API key,
database URI, Twilio credential or SIE secret is used by the frontend. The
admin token is typed in at sign-in and kept in that browser tab only.

### Allow the Vercel domain in the backend (CORS)

After the first deployment, copy the domain Vercel assigned (for example
`https://order-management-xyz.vercel.app`) and add it to `FRONTEND_ORIGIN` in
`backend\.env`, keeping the local one:

```
FRONTEND_ORIGIN=http://localhost:5173,https://order-management-xyz.vercel.app
```

Restart the backend. Origins must match exactly: scheme, host, no trailing
path. Each Vercel preview deployment has its own URL; add any preview URL you
want to use, or only use the production URL.

### Limitations of the laptop + ngrok arrangement

- **Availability:** the dashboard on Vercel works only while your laptop is
  on, all three local services and ngrok are running, and the laptop has
  internet. Otherwise sign-in shows "Cannot reach the backend".
- **URL changes:** without a static ngrok domain the address changes on every
  restart; update `VITE_API_BASE_URL` (then redeploy), `TWILIO_WEBHOOK_PUBLIC_URL`
  and the Twilio Sandbox URL each time.
- **ngrok free plan:** limited bandwidth and requests per month, and a
  browser warning page that the dashboard skips by sending the
  `ngrok-skip-browser-warning` header. API calls from tools other than the
  dashboard need the same header.
- **Performance:** every dashboard request travels to your laptop, so pages
  load slower than a hosted backend, and large photos or PDFs depend on your
  upload speed.
- **Security:** anyone with the dashboard URL can reach the sign-in page; data
  is protected only by `ADMIN_API_TOKEN`. Use a long random token, share it
  only with people who need it, and rotate it after the demo. Your laptop's
  backend is reachable from the internet while ngrok runs.
- **Data and media:** customer media is stored on your laptop under
  `backend\storage\media`; the database stays in MongoDB Atlas.
- For anything beyond a demo, host the backend and AI service on a server
  (for example a small VM or a container platform) with a fixed HTTPS
  address.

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

```bat
cd backend
set REINDEX_TEST_MODE=1
npm run reindex:products
set REINDEX_TEST_MODE=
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

1. Start the backend on port `5000` (Tab 2).
2. In Tab 4, run `ngrok http --url=your-name.ngrok-free.app 5000` (or
   `ngrok http 5000` and copy the HTTPS forwarding address it prints).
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

Photos, voice notes and PDFs are processed by the media worker (see
[Multimodal ordering](#multimodal-ordering)); the customer confirms the
extracted order before it is created.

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

Automated tests never send WhatsApp messages and never call paid SIE models;
WhatsApp and AI calls are test doubles.

```bat
:: Backend unit and route tests
cd backend
npm test

:: AI service tests (the 3 real-FFmpeg audio tests are skipped if FFmpeg is missing)
cd ..\ai-service
.venv\Scripts\python.exe -m unittest discover -s tests -v

:: Dashboard production build
cd ..\frontend
npm run build
```

To run the AI-service tests with a specific FFmpeg binary:

```bat
set FFMPEG_PATH=C:\ffmpeg\bin\ffmpeg.exe
.venv\Scripts\python.exe -m unittest discover -s tests -v
```

**Live SIE check (uses a few credits):**

```bat
cd ai-service
.venv\Scripts\python.exe verify_sie_models.py --smoke-test
```

**Legacy live integration suite** (`customerOrderResumption.integration.test.js`)
needs a running AI service with working SIE credentials and the three
`TEST_MONGO_*` variables for a dedicated test database. It refuses existing
application data and never drops the database. Outbound Twilio calls use a
test sender.

```bat
cd backend
set RUN_ORDER_WORKFLOW_INTEGRATION=1
npm test
set RUN_ORDER_WORKFLOW_INTEGRATION=
```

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
- **Vercel dashboard says "Cannot reach the backend":** check that the laptop
  services and ngrok are running, that `VITE_API_BASE_URL` matches the ngrok
  URL (then redeploy), and that the Vercel domain is in `FRONTEND_ORIGIN`
  (then restart the backend). The browser console shows a CORS error when the
  origin is missing.
- **Voice notes fail with `FFMPEG_UNAVAILABLE`:** install FFmpeg or set
  `FFMPEG_PATH`, restart the AI service, then use **Retry** in
  **Settings > Media queue**.

## Security notes

- Never commit `.env` files, API keys, auth tokens, database URIs or generated
  production data.
- Keep the admin token private and use HTTPS for public webhooks.
- Do not disable Twilio or Meta webhook signature validation.
