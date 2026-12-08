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
- **Staff accounts:** there is one admin account (email and password). Staff
  accounts and roles (owner, sales, accounts, inventory) are not implemented.
- **Customer portal email:** invitation and password links are copied by the
  admin and sent by the business (email, SMS, in person). No email provider
  is built in.
- **Stock reservation:** pending orders do not reserve stock. Stock is
  checked when an order is created and again, atomically, on approval.
- **Transactions:** balance and ledger updates use conditional single-document
  writes with compensation, not multi-document transactions.
- **Meta Cloud API:** media sent through the optional Meta webhook is not
  processed; the media pipeline is built for Twilio.

## How the applications fit together

| Component | Default address | Purpose |
| --- | --- | --- |
| React + Vite frontend | `http://localhost:5173` | Admin dashboard at `/`, Customer Portal at `/portal` |
| Express backend | `http://localhost:5000` | Webhooks, MongoDB, order processing, admin API (`/api/admin`) and customer portal API (`/api/portal`) |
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
  job shows as "Needs Your Review" under Settings > Message Attachments and in
  Customer Messages, where an admin can read it again.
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
unavailable. **Settings > Automation & Connections > Advanced technical
details** in the dashboard reports it (the AI service's `/config` needs the
service key, see below).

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
(Overview, Daily work, Money, Workspace) that becomes a slide-out drawer on
tablets and phones. Sidebar counters show orders awaiting your approval,
customer messages that need you (files to review, products to choose),
low-stock products and overdue accounts. Pages have their own
addresses (`#/orders`, `#/settings`, ...), so reload and the browser Back
button work. Animations are short and are turned off when the operating
system's "reduce motion" setting is on. All figures come from the backend;
nothing is sample data.

The dashboard has eight pages:

- **Business Overview:** "needs attention" alerts, key figures, 14-day approved-sales chart, order pipeline, recent orders, message attachments, low stock, customer activity and recent payments.
- **Orders:** status tabs with counts (Awaiting Your Approval, On Hold, Needs Clarification, ...), search, payment filter, details in a side panel (including what the customer originally asked for), approve with payment mode, reject with reason, and invoice PDF.
- **Products & Stock:** search, category, stock and search-status filters, pagination, add and edit forms with Product Code, Stock Available, Low-stock Alert Level and "Other names customers use", Product Search Status per product and **Refresh Product Search**.
- **Customers:** summary figures, credit terms and due status; each customer opens in a side panel with credit overview, account statement, orders (with invoice download) and messages tabs.
- **Payments & Credit:** money owed, overdue accounts, recent payments and payment reminders.
- **Customer Messages:** per-customer WhatsApp threads with photo, audio and PDF previews, extracted text and transcripts, the requested products with the reason each was or was not matched, **Choose product** for unmatched lines, and confirmation state.
- **Reports:** daily, weekly and monthly sales, product- and customer-wise sales, outstanding debt, collections and low stock, with CSV export that opens in Excel.
- **Settings:** Business profile (invoice details, notification preferences); Automation & Connections (AI Service Connection, WhatsApp, attachments, product search; model details under "Advanced technical details", secrets never shown); Message Attachments (Files to Review, with **Read again**); and Activity History.

Screen labels are for people; the stored values do not change. For example
`PENDING_APPROVAL` shows as "Awaiting Your Approval", `NO_MATCH` as "No
Suitable Product Found", `AMBIGUOUS` as "Product Needs Confirmation" and an
inactive product as "Not Available for Ordering".

Admin actions are written to `audit_logs` (shown as Activity History), with
the signed-in admin's email. These include approvals and rejections,
payments, reversals, adjustments, credit-profile changes, price and stock
changes, products chosen for customers, remembered product names, settings
changes, attachment retries and reminders.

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
AI service is running, **Settings > Automation & Connections > Advanced
technical details** must show FFmpeg as available.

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

Set up the admin sign-in (one admin account). In `backend\.env`:

1. `ADMIN_EMAIL` = the email address you will sign in with.
2. Create the password hash. You type the password twice; it is not shown and
   not saved anywhere. Only the hash is printed:

   ```bat
   cd backend
   npm run hash-password
   cd ..
   ```

   Copy the printed line (`ADMIN_PASSWORD_HASH=scrypt$...`) into `backend\.env`.
   Use at least 12 characters for the password.
3. Create the session secret and paste the output into `ADMIN_SESSION_SECRET`:

   ```bat
   node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
   ```

Never put the password itself in any file, and do not paste the hash or secret
into source files, screenshots or chat messages. Sessions last 12 hours.
Changing the hash or the secret signs out every open session.

Create the **AI service access key** and put the same value in both files,
as `AI_SERVICE_API_KEY` in `backend\.env` and `ai-service\.env`:

```bat
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
```

Without it the AI service refuses every request except `/health`.

Create the **customer portal secret** (a different value) and put it in
`PORTAL_SESSION_SECRET` in `backend\.env`. Without it the Customer Portal
is switched off:

```bat
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
```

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
| `backend\.env` | `ADMIN_EMAIL`, `ADMIN_PASSWORD_HASH`, `ADMIN_SESSION_SECRET` | yes | Admin sign-in: email, password hash from `npm run hash-password`, signing secret (32+ characters) |
| `backend\.env` | `ALLOW_LEGACY_ADMIN_TOKEN`, `ADMIN_API_TOKEN` | temporary | Set `ALLOW_LEGACY_ADMIN_TOKEN=1` only while moving from the old token; remove both afterwards |
| `backend\.env` | `TRUST_PROXY_HOPS` | optional | Proxies in front of the backend. Empty: 1 on Render, 0 elsewhere. Set `1` behind ngrok |
| `backend\.env` | `AI_SERVICE_API_KEY` | yes | Shared key sent to the AI service; same value as in `ai-service\.env` |
| `backend\.env` | `PORTAL_SESSION_SECRET` | for the Customer Portal | Signs customer sessions (32+ characters, different from `ADMIN_SESSION_SECRET`) |
| `backend\.env` | `PORTAL_SESSION_TTL_HOURS`, `PORTAL_INVITE_TTL_HOURS`, `AUTH_FAILURE_DELAY_MS` | optional | Customer session length (12 h), invitation link life (72 h), extra delay after failed sign-ins |
| `backend\.env` | `AI_SERVICE_URL` | yes | `http://127.0.0.1:8000` |
| `backend\.env` | `FRONTEND_ORIGIN` | yes | Allowed dashboard origins, comma separated: `http://localhost:5173` locally, plus your Vercel URL when deployed |
| `backend\.env` | `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_WHATSAPP_FROM` | for WhatsApp | Twilio account and sender (`whatsapp:+14155238886` for the Sandbox) |
| `backend\.env` | `TWILIO_WEBHOOK_PUBLIC_URL` | for WhatsApp | `https://<ngrok-domain>/webhooks/twilio/whatsapp`, exactly as entered in Twilio |
| `backend\.env` | `TWILIO_SANDBOX_TEST_MODE`, `TWILIO_SANDBOX_EXPECTED_FROM`, `TWILIO_SANDBOX_ALLOWED_TO` | for Sandbox replies | Sandbox sending. List **every** test phone number, comma separated, or replies to unlisted numbers are blocked |
| `backend\.env` | `TWILIO_REMINDER_CONTENT_SID` | optional | Approved template for payment reminders outside the 24-hour window |
| `backend\.env` | `PORT`, `AI_SERVICE_TIMEOUT_MS`, `PRODUCT_AUTO_SELECT_SCORE`, `PRODUCT_AMBIGUITY_GAP`, `PRODUCT_LEXICAL_MIN_SCORE`, `PRODUCT_SEMANTIC_MIN_SCORE`, `PRODUCT_SEMANTIC_AUTOSELECT`, `PRODUCT_RERANK_CONFIDENCE_THRESHOLD`, `PRODUCT_SEARCH_REFRESH_DISABLED` | optional | Working defaults in the example file. `PRODUCT_MATCH_THRESHOLD` is no longer used |
| `backend\.env` | `MEDIA_STORAGE_DIR`, `MEDIA_RETENTION_DAYS`, `MEDIA_JOB_MAX_ATTEMPTS`, `MEDIA_SEND_ACK`, `MEDIA_WORKER_DISABLED`, `REQUIRE_TEXT_ORDER_CONFIRMATION` | optional | Media worker, storage and confirmation behaviour |
| `ai-service\.env` | `AI_SERVICE_API_KEY` | yes | Same value as in `backend\.env`; only the backend may call the AI service |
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
| AI service key | `curl http://127.0.0.1:8000/config` | `401` (the key is required); the dashboard check below shows the models |
| Backend | http://localhost:5000/health | `{"status":"ok"}`; Tab 2 shows `MongoDB connected` and `Media processing worker started.` |
| Backend through ngrok | `curl -H "ngrok-skip-browser-warning: true" https://your-name.ngrok-free.app/health` | `{"status":"ok"}` |
| Dashboard | http://localhost:5173 | "Welcome back" sign-in page; sign in with `ADMIN_EMAIL` and your password |
| Customer Portal | http://localhost:5173/portal | "Sign in to order" page (invite a customer first, see [Customer Portal](#customer-portal)) |
| Models (optional) | `cd ai-service` then `.venv\Scripts\python.exe verify_sie_models.py --catalogue` | models listed; uses no credits |

Inside the dashboard, **Settings > Automation & Connections** shows whether the
AI service, WhatsApp, attachment reading and product search are working. The
model names and limits are under **Advanced technical details** on that tab.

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
appear in **Customer Messages** with their preview, extracted text and
status; files that could not be read are listed in **Settings > Message
Attachments** with a **Read again** button.

## Moving to email and password sign-in

Earlier versions signed in with `ADMIN_API_TOKEN`. To move an existing setup:

1. Pull the new code and run `npm install` in `backend` (no new packages are
   needed, the commands only use Node's built-in `crypto`).
2. In `backend`, run `npm run hash-password`, type the new password twice and
   copy the printed `ADMIN_PASSWORD_HASH=...` line.
3. Create a secret:
   `node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"`
4. Set these on the backend (locally in `backend\.env`, on Render under
   **Environment**):

   | Name | Value |
   | --- | --- |
   | `ADMIN_EMAIL` | your sign-in email |
   | `ADMIN_PASSWORD_HASH` | the printed hash (starts with `scrypt$`) |
   | `ADMIN_SESSION_SECRET` | the printed secret |
   | `ALLOW_LEGACY_ADMIN_TOKEN` | `0` (or `1` only while scripts still use the old token) |

5. Remove `ADMIN_API_TOKEN` once nothing uses it, and remove
   `PRODUCT_MATCH_THRESHOLD` (no longer read). If you set
   `PRODUCT_AMBIGUITY_GAP=0.08` from the old example, change it to `0.12` or
   delete it.
6. Restart the backend and redeploy the dashboard, then sign in with the
   email and password.

## Upgrading to the Customer Portal release

No data is changed or deleted. In order:

1. **AI service key.** Create one value
   (`node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`)
   and set `AI_SERVICE_API_KEY` to it on **both** the AI service and the
   backend. Deploy the AI service and the backend together: until both have
   the key, AI features (extraction, search by meaning, attachments) fail
   while text product search keeps working.
2. **Portal secret.** Set `PORTAL_SESSION_SECRET` on the backend (32+
   characters, different from `ADMIN_SESSION_SECRET`).
3. **Deploy the backend.** On start it replaces the order index
   `one_order_per_source` with `one_order_per_whatsapp_message` (needed so
   orders without a WhatsApp message can exist) and creates the new
   collections `customer_accounts`, `portal_invitations`,
   `portal_order_requests`, `auth_sessions` and `login_attempts`. The log
   shows "Replaced the order index ..." once. Existing orders keep their
   origin "WhatsApp".
4. **Everyone signs in again once.** Admin sessions are now stored in
   MongoDB, so sessions issued by the previous version are no longer
   accepted.
5. **Redeploy the dashboard on Vercel** (no new Vercel variables). The
   existing rewrite in `frontend/vercel.json` already serves `/portal` and
   its pages.

**Rolling back** to the previous release after portal orders exist: the
older release tries to rebuild the unique index `one_order_per_source`,
which fails at start-up because portal orders have no WhatsApp message. Before
starting the older release, run in the MongoDB shell (Atlas > Collections >
`orders` > Indexes, or `mongosh`):
`db.orders.createIndex({ originalMessageId: 1, conversationId: 1 }, { unique: true, name: "one_order_per_source", partialFilterExpression: { originalMessageId: { $type: "objectId" } } })`.
This keeps the older release's index name with the safe partial rule. Portal
orders stay in the database but the older release cannot show their origin.

## Deploying the backend and AI service to Render

The backend (Express) and AI service (FastAPI) run as two Render **Web
Services** from this repository; the dashboard stays on Vercel.

```
Browser ──> Vercel (dashboard) ──> https://<backend>.onrender.com ──> https://<ai-service>.onrender.com
Twilio ───> https://<backend>.onrender.com/webhooks/twilio/whatsapp
```

### AI service

| Setting | Value |
| --- | --- |
| Runtime | Python 3 |
| Root Directory | `ai-service` |
| Build Command | `pip install -r requirements.txt` |
| Start Command | `uvicorn app:app --host 0.0.0.0 --port $PORT` |
| Health Check Path | `/health` |
| Environment | `AI_SERVICE_API_KEY`, `SIE_BASE_URL`, `SIE_API_KEY`, `SIE_LLM_MODEL`, `SIE_EMBEDDING_MODEL`, `SIE_OCR_MODEL`, `SIE_STT_MODEL`, plus any optional `SIE_*` / `MEDIA_*` settings from `ai-service/.env.example`; `PYTHON_VERSION=3.12.x` |

After the first deploy, `https://<ai-service>.onrender.com/health` returns
`{"status":"ok"}` and `/config` returns `401` without the key (that is
correct). Once the backend is deployed, **Settings > Automation &
Connections** shows the AI service as connected; under **Advanced technical
details** check that the SIE key is configured and FFmpeg is available. If
FFmpeg is not available, voice notes cannot be converted; photos, PDFs and
text still work. Render's Python runtime is not guaranteed to include
FFmpeg; if it shows as unavailable, deploy the AI service as a Docker service
with FFmpeg installed (`apt-get install -y ffmpeg`) or set `FFMPEG_PATH`.

### Backend

| Setting | Value |
| --- | --- |
| Runtime | Node |
| Root Directory | `backend` |
| Build Command | `npm ci` |
| Start Command | `npm start` |
| Health Check Path | `/health` |

Environment variables:

| Name | Value |
| --- | --- |
| `MONGODB_URI` | MongoDB Atlas connection string (allow Render's outbound IPs, or `0.0.0.0/0`, under Atlas **Network Access**) |
| `AI_SERVICE_URL` | `https://<ai-service>.onrender.com` (no trailing slash) |
| `AI_SERVICE_TIMEOUT_MS`, `MEDIA_AI_TIMEOUT_MS` | `60000` and `150000` (cold starts are slow) |
| `FRONTEND_ORIGIN` | `https://<your-app>.vercel.app` (comma-separate several; add `http://localhost:5173` if you also develop locally) |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD_HASH`, `ADMIN_SESSION_SECRET` | see [Moving to email and password sign-in](#moving-to-email-and-password-sign-in) |
| `AI_SERVICE_API_KEY` | the same value as on the AI service |
| `PORTAL_SESSION_SECRET` | random, 32+ characters, different from `ADMIN_SESSION_SECRET` (turns the Customer Portal on) |
| `TRUST_PROXY_HOPS` | `1` (also the default when Render's `RENDER` variable is present) |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_WHATSAPP_FROM` | as before |
| `TWILIO_WEBHOOK_PUBLIC_URL` | `https://<backend>.onrender.com/webhooks/twilio/whatsapp` |
| `TWILIO_SANDBOX_TEST_MODE`, `TWILIO_SANDBOX_EXPECTED_FROM`, `TWILIO_SANDBOX_ALLOWED_TO` | as before, if you use the Sandbox |
| `MEDIA_STORAGE_DIR` | a mounted Render Disk path (for example `/var/data/media`) if you attach one |

Do not set `PORT`; Render provides it. Then, in the Twilio Sandbox settings,
set **When a message comes in** to the same `TWILIO_WEBHOOK_PUBLIC_URL`
(HTTP POST).

### Dashboard on Vercel

Set `VITE_API_BASE_URL=https://<backend>.onrender.com` in Vercel and redeploy
(details below). Sign in with `ADMIN_EMAIL` and your password.

### Check after deploying

1. `https://<backend>.onrender.com/health` returns `{"status":"ok"}`.
2. The backend log shows `MongoDB connected` and `Media processing worker started.`
3. The Vercel dashboard shows "Welcome back"; sign-in works.
   `https://<your-app>.vercel.app/portal` shows "Sign in to order".
4. **Settings > Automation & Connections** shows the AI service and WhatsApp
   as connected and product search as ready (a few minutes after the first
   start, the background job finishes the search index).
5. Send "I need 20 bags of basmati rice" from a Sandbox phone.
6. Invite a test customer to the portal (Customers > customer > Customer
   Portal), open the link in a private window, set a password, place an
   order, and check it appears in **Orders** as "Customer Portal".

### Render notes

- **Free instances sleep** after inactivity; the first request (and the
  first WhatsApp message) can take 30-60 seconds. Twilio may time out on that
  first webhook; a paid instance avoids this.
- **Files:** a Render service's own disk is wiped on every deploy and
  restart. Attach a Render Disk and point `MEDIA_STORAGE_DIR` at it to keep
  customer photos, voice notes and PDFs. Extracted text and orders are in
  MongoDB either way.
- **Sessions and sign-in limits are stored in MongoDB** (`auth_sessions`,
  `login_attempts`), so sign-outs and lockouts survive restarts and work with
  more than one backend instance. MongoDB removes expired records itself.
- **AI service access:** the AI service accepts only requests carrying
  `AI_SERVICE_API_KEY`. For extra isolation you can also run it as a Render
  Private Service and use its internal address in `AI_SERVICE_URL`.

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
| `VITE_API_BASE_URL` | `https://<backend>.onrender.com`, or `https://your-name.ngrok-free.app` for the laptop setup (no trailing slash) |

Vite reads this at **build time**, so redeploy (**Deployments > ... >
Redeploy**) after changing it. A production build without it shows "This
build cannot sign in ("Sign-in isn't available right now"); it never falls
back to `localhost`. Only this public URL goes into the dashboard bundle; no
API key, database URI, Twilio credential, password or SIE secret is used by
the frontend. After sign-in, the 12-hour session is kept in that browser tab
only (`sessionStorage`).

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
  internet. Otherwise sign-in shows "We couldn't reach the server".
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
  is protected by the admin email and password. Use a long password, and
  change it (new `ADMIN_PASSWORD_HASH`) after sharing a demo. Repeated wrong
  passwords are blocked for 15 minutes. Your laptop's backend is reachable
  from the internet while ngrok runs.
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
- Product matching is described in [How product matching works](#how-product-matching-works).
- Stock, credit and the MongoDB product price are checked before a pending
  order is created.
- Pending and held orders appear in the dashboard. Admin approval rechecks
  stock and credit; approval/rejection notifications use the configured
  WhatsApp provider.
- Admin sign-in: `POST /api/auth/login` with `{ "email", "password" }`
  returns a signed session token (HMAC-SHA256, 12 hours). Every
  `/api/admin/*` route needs `Authorization: Bearer <token>`;
  `GET /api/admin/session` reports the signed-in email and expiry, and
  `POST /api/auth/logout` ends the session (`POST /api/auth/logout-all` ends
  every admin session). Sessions are stored in MongoDB, so a sign-out
  survives restarts; changing the password ends every session. Wrong email
  and wrong password get the same answer. Sign-in attempts are limited to 5
  failures per address and 50 per account within 15 minutes (HTTP 429), with
  a growing delay after each failure, so one attacker cannot lock the owner
  out. Passwords and tokens are never logged.

## Customer Portal

A separate website for your registered customers at `/portal` (for example
`https://<your-app>.vercel.app/portal`). Customers browse the product list,
build a cart, send orders and follow their own orders and invoices. It uses
the same products, orders, invoices and credit records as the admin panel,
and keeps working when WhatsApp is unavailable, as long as the backend and
MongoDB are running.

**Giving a customer access** (there is no public sign-up):

1. **Customers** > open the customer > **Customer Portal** tab.
2. Enter their email address. Tick "Allow sign-in with their registered
   WhatsApp number" only if you have confirmed the number is theirs.
3. **Create invitation link**, then **Copy link** and send it to the
   customer. The link works once and expires after 72 hours
   (`PORTAL_INVITE_TTL_HOURS`). Only a hash of it is stored.
4. The customer opens the link, sets a password (10+ characters) and signs in.

From the same tab you can create a password reset link, **Sign out all
devices**, or **Suspend access** (the customer is signed out at once; their
records are kept). You never see the customer's password.

**What customers can see** is set in **Settings > Customer Portal**: whether
they can order, see prices, see stock (only "In stock / Low stock / Out of
stock" by default, exact quantities, or nothing), download invoices, and see
their own balance and payments (off by default).

**Portal orders** go through the same checks as WhatsApp orders (current
price from the product list, stock, credit, order numbers, approval). They
appear in **Orders** marked "Customer Portal" and wait for your approval. The
same cart sent twice (double click, refresh) creates one order. No WhatsApp
conversation is created for them. When you approve or reject a portal order,
a WhatsApp message is attempted if Twilio is configured; if it fails the
order is not affected and the customer sees the status in the portal.

Customers can ask to cancel or change an order that is not yet approved. The
request shows on the order in **Orders**; you can cancel the order, mark the
request as handled or decline it. Approved orders cannot be changed online.

Every portal API uses the signed-in customer from the session; customer ids
in a request are ignored, and another customer's order or invoice is
reported as not found.

## How product matching works

For each product the customer asks for, the backend compares the request with
**every** product, including ones not available for ordering:

1. **Exact:** product name, Product Code (with or without dashes or spaces,
   also when written next to the description as in purchase orders), or one
   of the product's other names (aliases, including local-language names).
2. **Normalised:** case, punctuation and spacing ignored; plural and singular
   treated the same (`bags` = `bag`); common short forms and spellings
   (`ltr` = `l`, `1 kg` = `1kg`, `daal` = `dal`, `chawal` = `rice`); small
   typing mistakes (`basmathi`); words in any order. Most of the customer's
   words must match, so "rock salt" is not taken as "Tata Salt".
3. **Meaning-based (embeddings):** used for products whose search index is
   ready. If the AI service is down, steps 1 and 2 still work.
4. **Brand, pack size and unit are checked after** the product is identified,
   so a wrong brand never hides the product.

Results:

| Result | What the customer is told |
| --- | --- |
| One clear match | The product is used (typed orders go to approval; media orders ask to CONFIRM) |
| Several similar products | A numbered list to choose from |
| Same product, different brand or pack size | "We don't have X in that brand/size. We do have: ..." |
| Same product, different unit | "X is sold per bag. How many bags do you need?" |
| Product not available for ordering | "Sorry, X is not available for ordering right now." |
| Nothing relevant | "I could not find a catalogue product for ..." |

A product is only chosen automatically when the name match is strong
(`PRODUCT_AUTO_SELECT_SCORE`, default 0.9) and clearly ahead of the next one
(`PRODUCT_AMBIGUITY_GAP`, default 0.12). Meaning-only matches go through the
AI ranker, which can only pick from the products found.

**Admin review.** In **Customer Messages**, each requested product shows what
the customer wrote and why it was or was not matched, in plain language. For
"No Suitable Product Found" and "Product Needs Confirmation" lines, **Choose
product** lets you pick the right catalogue product and, optionally, remember
the customer's wording as another name for it (refused if it is already a
name of a different product). The customer then gets the updated summary and
must reply CONFIRM; stock, credit and your approval still apply.

**Product search index.** Adding or editing a product updates its search
index straight away (one attempt). Products that could not be updated are
retried by a background job every 5 minutes. **Products & Stock** shows each
product's **Product Search Status**, and **Refresh Product Search** updates
all products on demand. Customers can always find products by name, even
while the index is updating.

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
doubles, and the Customer Portal suite (invitations, sign-in, sessions,
rate limits, catalogue, ordering, idempotency, ownership checks, invoices,
requests and visibility settings). The files run one after the other. It only runs when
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
- **Sign-in says "Sign-in isn't available right now":** the backend is missing
  `ADMIN_EMAIL`, `ADMIN_PASSWORD_HASH` or `ADMIN_SESSION_SECRET` (32+
  characters), or the hash was not copied completely. Fix `backend/.env` (or
  the Render environment) and restart.
- **"The email or password is incorrect" with the right password:** create a
  new hash with `npm run hash-password` and replace `ADMIN_PASSWORD_HASH`.
  If you see "Too many sign-in attempts", wait 15 minutes (the limit is
  stored in MongoDB, so a restart does not reset it).
- **Settings shows "The AI service refused this backend's access key":** make
  `AI_SERVICE_API_KEY` identical on the backend and the AI service, then
  restart both.
- **Customer Portal says "Online ordering isn't available right now":** set
  `PORTAL_SESSION_SECRET` (32+ characters) on the backend and restart.
- **Customer says their link "can't be used":** it was used already, has
  expired, or a newer link replaced it. Create a new link in the customer's
  Customer Portal tab.
- **Vercel dashboard says "We couldn't reach the server":** check that the laptop
  services and ngrok are running, that `VITE_API_BASE_URL` matches the ngrok
  URL (then redeploy), and that the Vercel domain is in `FRONTEND_ORIGIN`
  (then restart the backend). The browser console shows a CORS error when the
  origin is missing.
- **Voice notes fail with `FFMPEG_UNAVAILABLE`:** install FFmpeg or set
  `FFMPEG_PATH`, restart the AI service, then use **Read again** in
  **Settings > Message Attachments**.

## Security notes

- Never commit `.env` files, API keys, auth tokens, database URIs or generated
  production data.
- Keep the admin password, `ADMIN_PASSWORD_HASH`, `ADMIN_SESSION_SECRET`,
  `PORTAL_SESSION_SECRET` and `AI_SERVICE_API_KEY` private, and use HTTPS for
  public webhooks.
- Changing `PORTAL_SESSION_SECRET` signs every customer out; changing
  `ADMIN_SESSION_SECRET` signs every admin out.
- Do not disable Twilio or Meta webhook signature validation.
