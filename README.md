# TradeFlow AI

### AI-Powered Wholesale Commerce & Operations Platform

**Smarter ordering. Intelligent inventory. Better business.**

TradeFlow AI helps wholesale businesses receive and manage customer orders through **WhatsApp and a web-based customer portal**. Customers can place orders by typing a message, sending a photo of a handwritten or printed list, recording a voice note, or sharing a PDF purchase order. The platform extracts the requested items, matches them against the product catalogue, checks pricing, stock and credit, and asks the customer to confirm before the order enters the admin approval workflow.

The admin dashboard brings orders, products, inventory, customers, payments, credit, invoices, reminders and reports together in one place.

> **Repository name:** `order_management`  
> **Product name:** TradeFlow AI

---

## Table of contents

- [Why TradeFlow AI?](#why-tradeflow-ai)
- [Key features](#key-features)
- [How it works](#how-it-works)
- [System architecture](#system-architecture)
- [Technology stack](#technology-stack)
- [Repository structure](#repository-structure)
- [Getting started](#getting-started)
- [Environment configuration](#environment-configuration)
- [AI models and media processing](#ai-models-and-media-processing)
- [Admin dashboard](#admin-dashboard)
- [Customer portal](#customer-portal)
- [Product matching](#product-matching)
- [Orders, credit and payments](#orders-credit-and-payments)
- [WhatsApp setup](#whatsapp-setup)
- [Testing](#testing)
- [Deployment](#deployment)
- [Upgrade notes](#upgrade-notes)
- [Known limitations](#known-limitations)
- [Troubleshooting](#troubleshooting)
- [Security](#security)

---

## Why TradeFlow AI?

Wholesale orders often arrive in different formats: short WhatsApp messages, photos of handwritten lists, voice notes and formal purchase orders. Manually reading each request, identifying products, checking stock and calculating totals takes time and can lead to mistakes.

TradeFlow AI brings these steps into one workflow. It converts incoming order formats into structured product requests, checks them against the business catalogue and keeps the customer and admin involved before an order is approved.

## Key features

| Area | What it provides |
|---|---|
| **Multimodal ordering** | Accepts text, photos, voice notes and PDF purchase orders through WhatsApp. |
| **AI-assisted extraction** | Converts supported media into text and extracts products, quantities and order intent. |
| **Catalogue matching** | Uses exact, normalized and embedding-based matching, with clarification when a match is uncertain. |
| **Customer confirmation** | Shows extracted items, catalogue names, prices, totals and a credit note before a media-based order is created. |
| **Order management** | Review, approve, reject or hold orders, with payment selection and invoice generation. |
| **Inventory management** | Maintain product codes, aliases, prices, stock levels and low-stock alert levels. |
| **Customer management** | View customer activity, credit profiles, account statements, orders and messages. |
| **Payments and credit** | Record full or partial payments, track balances and maintain a credit transaction ledger. |
| **Customer portal** | Give registered customers a separate sign-in experience to browse products, place orders and view their own orders and invoices. |
| **Reports and audit history** | Review sales, debt, collections and stock reports; track admin actions in Activity History. |
| **Media processing controls** | Process attachments in the background, retry eligible failures and retain files according to configuration. |

## How it works

```mermaid
flowchart TD
    A[Customer sends a WhatsApp message] --> B{Input type}
    B -->|Text| C[Text request]
    B -->|Photo| D[OCR / vision fallback]
    B -->|Voice note| E[FFmpeg + speech-to-text]
    B -->|PDF| F[PDF text extraction / OCR]
    C --> G[Common text pipeline]
    D --> G
    E --> G
    F --> G
    G --> H[AI order and intent extraction]
    H --> I[Catalogue matching and reranking]
    I --> J[MongoDB price, stock and credit checks]
    J --> K[Customer reviews order summary]
    K -->|CONFIRM| L[Pending order]
    K -->|Correction| M[Update draft and show summary again]
    M --> K
    L --> N[Admin review and approval]
    N --> O[Order, payment and ledger updates]
```

### Multimodal message processing

1. The Twilio webhook validates the incoming request signature, stores the message and creates a media job for supported attachments. It returns without waiting for media processing to finish.
2. A backend worker claims the job, downloads the attachment, checks its actual file type and stores it privately under `backend/storage/media` using a hash-based filename.
3. The AI service extracts text from the media. A previously processed file with the same SHA-256 hash can reuse its stored extraction result.
4. The order pipeline extracts the requested items, matches them against the catalogue and checks the current product price, stock and customer credit information.
5. For photo, voice and PDF orders, the customer receives a summary and must reply `CONFIRM` before a pending order is created. Corrections update the draft and trigger a new summary.
6. The admin reviews the order and approves it with a payment method or rejects it with a reason.

Transient media failures are retried with backoff up to `MEDIA_JOB_MAX_ATTEMPTS`. Jobs left in `PROCESSING` after a restart can be picked up again. If the order pipeline has already run, the job is moved to `NEEDS_REVIEW` rather than creating a second customer summary. Unreadable files are surfaced in the dashboard for admin review.

## System architecture

| Component | Local address | Responsibility |
|---|---|---|
| React + Vite frontend | `http://localhost:5173` | Admin dashboard (`/`) and Customer Portal (`/portal`). |
| Express backend | `http://localhost:5000` | WhatsApp webhooks, MongoDB access, order workflows, media worker, admin API and portal API. |
| FastAPI AI service | `http://127.0.0.1:8000` | SIE model calls, extraction, embeddings, OCR, speech-to-text and PDF text processing. |
| MongoDB | Configured by `MONGODB_URI` | Customers, conversations, messages, media jobs, products, orders, sessions and ledger records. |

```mermaid
flowchart LR
    WA[WhatsApp / Twilio] --> API[Express backend]
    PORTAL[Customer Portal] --> API
    DASH[Admin dashboard] --> API
    API <--> DB[(MongoDB)]
    API --> WORKER[Media worker]
    WORKER --> AI[FastAPI AI service]
    API --> AI
    AI --> SIE[Superlinked SIE models]
```

## Technology stack

- **Frontend:** React, Vite
- **Backend:** Node.js, Express
- **AI service:** Python, FastAPI
- **Database:** MongoDB
- **AI and retrieval:** Superlinked SIE, Qwen language model, BAAI/bge-m3 embeddings
- **Media processing:** OCR, Whisper speech-to-text, PyMuPDF and FFmpeg
- **Messaging:** Twilio WhatsApp Sandbox; optional Meta Cloud API webhook
- **Deployment:** Vercel for the frontend; Render for the backend and AI service; ngrok for local webhook testing

## Repository structure

```text
order_management/
├── ai-service/     # FastAPI service, model integration and media extraction
├── backend/        # Express API, MongoDB workflows and media worker
├── docs/           # Project and workflow documentation
├── frontend/       # React + Vite dashboard and customer portal
└── README.md
```

---

## Getting started

The steps below use **Windows Command Prompt (`cmd.exe`)**. The project can be run locally with four terminal windows or VS Code terminal tabs.

### 1. Prerequisites

| Software / account | Requirement | Verify |
|---|---|---|
| Git | Recent version | `git --version` |
| Node.js | 22.12 or newer | `node --version` |
| Python | 3.12 | `py -3.12 --version` |
| FFmpeg | Recent build; required for WhatsApp voice notes | `ffmpeg -version` |
| ngrok | v3 | `ngrok version` |
| MongoDB Atlas | Database and database user | Atlas dashboard |
| Superlinked SIE | API access and model catalogue | SIE account |
| Twilio | Account with WhatsApp Sandbox enabled | Twilio Console |

On Windows, the listed tools can be installed with `winget`:

```cmd
winget install --id Git.Git -e
winget install --id OpenJS.NodeJS.LTS -e
winget install --id Python.Python.3.12 -e
winget install --id Gyan.FFmpeg -e
winget install --id Ngrok.Ngrok -e
```

Restart VS Code after installation so that the updated PATH is available.

If FFmpeg is not on PATH, install a release build from [gyan.dev](https://www.gyan.dev/ffmpeg/builds/), extract it (for example, to `C:\ffmpeg`) and set `FFMPEG_PATH=C:\ffmpeg\bin\ffmpeg.exe` in `ai-service\.env`.

### 2. Clone the repository

```cmd
git clone https://github.com/ganeshgembali/order_management.git
cd order_management
git checkout feat/multimodal-tradeflow
```

### 3. Create environment files

Copy the example files:

```cmd
copy backend\.env.example backend\.env
copy ai-service\.env.example ai-service\.env
copy frontend\.env.example frontend\.env.local
```

Do not commit these files. They contain private credentials and are covered by `.gitignore`.

#### Configure the admin account

Set `ADMIN_EMAIL` in `backend\.env`. Generate the password hash from the backend directory:

```cmd
cd backend
npm run hash-password
cd ..
```

Enter the password when prompted. Copy the printed `ADMIN_PASSWORD_HASH=scrypt$...` line into `backend\.env`. Use a password with at least 12 characters. The plain-text password is not printed or saved by the hash command.

Generate the admin session secret and set it as `ADMIN_SESSION_SECRET` in `backend\.env`:

```cmd
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
```

Admin sessions last 12 hours. Changing the password hash or session secret signs out existing admin sessions.

#### Configure the AI service key

Generate one key and use the same value for `AI_SERVICE_API_KEY` in both `backend\.env` and `ai-service\.env`:

```cmd
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
```

The AI service requires this key for requests other than `/health`.

#### Configure the Customer Portal

Generate a separate secret and set it as `PORTAL_SESSION_SECRET` in `backend\.env`:

```cmd
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
```

This secret must be different from `ADMIN_SESSION_SECRET`. The portal is disabled when it is not configured.

### 4. Configure MongoDB Atlas

1. Create a MongoDB Atlas cluster.
2. Create a database user with read/write access to the application database.
3. Add your current IP address under **Network Access**.
4. Open **Connect → Drivers** and copy the connection string.
5. Set the connection string as `MONGODB_URI` in `backend\.env`. Include the database name in the URI path.

Example format:

```text
mongodb+srv://<user>:<password>@<cluster-host>/tradeflow
```

URL-encode special characters in the database password. The backend creates its indexes on startup and records existing non-zero customer balances as opening-balance ledger entries. This migration is safe to run again.

### 5. Configure Superlinked SIE

In `ai-service\.env`, set:

- `SIE_BASE_URL`
- `SIE_API_KEY`
- `SIE_LLM_MODEL`

The same `SIE_API_KEY` is used for the configured SIE models. The example environment file includes defaults for embeddings, OCR and speech-to-text; see [AI models and media processing](#ai-models-and-media-processing).

### 6. Install dependencies

Run the following commands from the repository root, using separate command blocks as shown:

```cmd
cd ai-service
py -3.12 -m venv .venv
.venv\Scripts\python.exe -m pip install --upgrade pip
.venv\Scripts\python.exe -m pip install -r requirements.txt
```

```cmd
cd ..\backend
npm ci
npm run import:sample-catalogue
npm run migrate:credit
```

```cmd
cd ..\frontend
npm ci
cd ..
```

`npm run import:sample-catalogue` adds the 70-product sample catalogue without overwriting existing products. Both backend setup scripts require `MONGODB_URI` to be configured.

### 7. Configure ngrok

Sign in to [ngrok](https://dashboard.ngrok.com), copy your authtoken and run:

```cmd
ngrok config add-authtoken <your-ngrok-authtoken>
```

Claiming a static ngrok domain is recommended. It keeps the public webhook URL stable across restarts. Without a static domain, the forwarding URL can change each time ngrok starts.

### 8. Start the services

Start each service in its own terminal, from the repository root.

**Terminal 1 — AI service**

```cmd
cd ai-service
.venv\Scripts\python.exe -m uvicorn app:app --host 127.0.0.1 --port 8000
```

**Terminal 2 — Express backend and media worker**

```cmd
cd backend
npm start
```

**Terminal 3 — React dashboard**

```cmd
cd frontend
npm run dev
```

**Terminal 4 — ngrok tunnel**

```cmd
ngrok http --url=your-name.ngrok-free.app 5000
```

Replace `your-name.ngrok-free.app` with your claimed domain. On older ngrok v3 releases, use `--domain=` instead of `--url=`. Without a static domain, use `ngrok http 5000` and copy the HTTPS forwarding address shown in the terminal.

### 9. Verify the local setup

| Service | URL / command | Expected result |
|---|---|---|
| AI service | `http://127.0.0.1:8000/health` | `{"status":"ok"}` |
| Backend | `http://localhost:5000/health` | `{"status":"ok"}` |
| Dashboard | `http://localhost:5173` | Admin sign-in page |
| Customer Portal | `http://localhost:5173/portal` | Customer sign-in page; invite a customer first |
| Model catalogue check | `cd ai-service` then `.venv\Scripts\python.exe verify_sie_models.py --catalogue` | Lists account-accessible models without using credits |

The AI service's `/config` endpoint requires the service key, so a request without it should return `401`. In the dashboard, **Settings → Automation & Connections** shows the connection status for the AI service, WhatsApp, attachment processing and product search.

### 10. Add products before testing orders

A new database is not automatically populated with a business catalogue. In the dashboard, open **Products & Stock** and add each product with:

- A unique product code and product name
- Unit, actual price and current stock
- A low-stock alert level
- Useful alternative names (aliases), including local-language names where relevant
- Brand and pack size when they distinguish one product from another

Active products are embedded when they are created or updated. Keep catalogue prices and stock accurate because order totals and availability checks use the values stored in MongoDB.

---

## Environment configuration

The following table groups the main variables. Refer to `backend/.env.example`, `ai-service/.env.example` and `frontend/.env.example` for the complete settings and defaults. **Never publish the values of secrets.**

### Backend — `backend/.env`

| Variable | Required / use | Purpose |
|---|---|---|
| `MONGODB_URI` | Required | MongoDB Atlas connection string. |
| `ADMIN_EMAIL` | Required | Admin sign-in email. |
| `ADMIN_PASSWORD_HASH` | Required | Password hash generated by `npm run hash-password`. |
| `ADMIN_SESSION_SECRET` | Required | Signs admin sessions; use a random secret of at least 32 characters. |
| `AI_SERVICE_API_KEY` | Required | Shared key used by the backend to call the AI service. |
| `AI_SERVICE_URL` | Required | AI service base URL; locally `http://127.0.0.1:8000`. |
| `FRONTEND_ORIGIN` | Required | Comma-separated allowed dashboard origins. |
| `PORTAL_SESSION_SECRET` | Customer Portal | Separate secret for customer sessions; at least 32 characters. |
| `PORTAL_SESSION_TTL_HOURS`, `PORTAL_INVITE_TTL_HOURS` | Optional | Customer session and invitation-link lifetimes; invitation links default to 72 hours. |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_WHATSAPP_FROM` | WhatsApp | Twilio account and sender details. |
| `TWILIO_WEBHOOK_PUBLIC_URL` | WhatsApp | Public webhook URL ending in `/webhooks/twilio/whatsapp`. |
| `TWILIO_SANDBOX_TEST_MODE`, `TWILIO_SANDBOX_EXPECTED_FROM`, `TWILIO_SANDBOX_ALLOWED_TO` | Sandbox testing | Restricts Sandbox replies to explicitly allowlisted test numbers. |
| `TWILIO_REMINDER_CONTENT_SID` | Optional | Approved WhatsApp template for reminders outside the 24-hour service window. |
| `TRUST_PROXY_HOPS` | Optional | Proxy configuration; use `1` behind ngrok. Render defaults to `1` when its `RENDER` variable is present. |
| `MEDIA_STORAGE_DIR`, `MEDIA_RETENTION_DAYS`, `MEDIA_JOB_MAX_ATTEMPTS` | Optional | Media storage, retention and retry configuration. |
| `MEDIA_SEND_ACK`, `MEDIA_WORKER_DISABLED`, `REQUIRE_TEXT_ORDER_CONFIRMATION` | Optional | Media worker and order-confirmation behavior. |
| `PRODUCT_AUTO_SELECT_SCORE`, `PRODUCT_AMBIGUITY_GAP`, `PRODUCT_LEXICAL_MIN_SCORE`, `PRODUCT_SEMANTIC_MIN_SCORE`, `PRODUCT_SEMANTIC_AUTOSELECT`, `PRODUCT_RERANK_CONFIDENCE_THRESHOLD` | Optional | Product matching and selection thresholds. |
| `AI_SERVICE_TIMEOUT_MS`, `PORT` | Optional | AI request timeout and backend port. Render supplies `PORT` in deployment. |

`PRODUCT_MATCH_THRESHOLD` is no longer used. Do not add it to new configurations.

### AI service — `ai-service/.env`

| Variable | Required / use | Purpose |
|---|---|---|
| `AI_SERVICE_API_KEY` | Required | Must match the key configured in `backend/.env`. |
| `SIE_BASE_URL`, `SIE_API_KEY`, `SIE_LLM_MODEL` | Required | SIE endpoint, API key and language model. |
| `SIE_EMBEDDING_MODEL`, `SIE_OCR_MODEL`, `SIE_STT_MODEL` | Required defaults | Embeddings, OCR and speech-to-text model selection. |
| `FFMPEG_PATH` | Conditional | Full path to `ffmpeg.exe` when FFmpeg is not available on PATH. |
| `SIE_PDF_OCR_MODEL`, `SIE_VISION_MODEL` | Optional | PDF OCR override and optional package-photo vision model. |
| `MEDIA_*`, `LOCAL_STT_FALLBACK`, `SIE_TIMEOUT_SECONDS` | Optional | Media limits, local transcription fallback and model timeout. |

### Frontend — `frontend/.env.local`

| Variable | Required / use | Purpose |
|---|---|---|
| `VITE_API_BASE_URL` | Production | Public backend URL baked into the Vite build. Leave empty for local development; the frontend then uses `http://localhost:5000`. |

### Test-only backend variables

| Variables | Purpose |
|---|---|
| `TEST_MONGO_URI`, `TEST_MONGO_EXPECTED_DATABASE`, `TEST_MONGO_ALLOWED_HOSTNAME` | Restrict workflow tests to a dedicated MongoDB test database. |
| `RUN_ISOLATED_WORKFLOW_TESTS` | Explicitly enables the isolated workflow test suite. |
| `REINDEX_TEST_MONGO_URI`, `REINDEX_TEST_EXPECTED_DATABASE`, `REINDEX_TEST_ALLOWED_HOSTNAME` | Restrict the product reindex test command to a dedicated reindex database. |

---

## AI models and media processing

One `SIE_API_KEY` is used for all SIE model requests. Each task has its own model setting in `ai-service/.env`.

| Task | Setting | Default / behavior |
|---|---|---|
| Extraction, intent classification, reranking, replies and order edits | `SIE_LLM_MODEL` | Your configured Qwen model. |
| Embeddings | `SIE_EMBEDDING_MODEL` | `BAAI/bge-m3` (1024 dimensions). |
| Photo and scanned-page OCR | `SIE_OCR_MODEL` | `zai-org/GLM-OCR`. |
| Scanned PDF pages | `SIE_PDF_OCR_MODEL` | Falls back to `SIE_OCR_MODEL`; `lightonai/LightOnOCR-2-1B` is an optional choice for table layout. |
| Voice notes | `SIE_STT_MODEL` | `openai/whisper-large-v3-turbo`. |
| Package photos | `SIE_VISION_MODEL` | Empty by default; only used when the configured catalogue supports image input. |

The configured OCR, speech-to-text and vision models have not been verified against every live SIE account. Check the model catalogue and run an estimate before relying on them.

From `ai-service`:

```cmd
.venv\Scripts\python.exe verify_sie_models.py --catalogue
.venv\Scripts\python.exe verify_sie_models.py --estimate
```

To make a minimal real request to the configured chat, embedding, OCR and speech-to-text models (this uses a few credits):

```cmd
.venv\Scripts\python.exe verify_sie_models.py --smoke-test
```

Optional flags include `--image my_photo.jpg`, `--audio my_voice.ogg`, `--only ocr,stt` and `--provision-timeout 300`. Use small sample files when testing.

### Voice notes and FFmpeg

WhatsApp voice notes arrive as OGG/Opus. The AI service checks Ogg pages and CRCs, rejects incomplete or damaged recordings, and uses FFmpeg to convert valid audio to 16 kHz, mono, 16-bit PCM WAV before sending it to Whisper.

FFmpeg is required for WhatsApp voice-note conversion. Without it, voice-note processing reports `FFMPEG_UNAVAILABLE`; WAV and MP3 files can still be sent without conversion. After installing FFmpeg, verify it with `ffmpeg -version` and restart the AI service.

An optional local Faster-Whisper fallback can be installed from `ai-service`:

```cmd
.venv\Scripts\python.exe -m pip install faster-whisper
```

Then set `LOCAL_STT_FALLBACK=faster-whisper` and, optionally, `LOCAL_STT_MODEL=small` in `ai-service/.env`. This fallback is used only when SIE speech-to-text fails.

### Cost and file handling

Media size, page count, OCR page count and voice duration limits are enforced before model calls using the `MEDIA_*` settings. Text-based PDFs are processed with PyMuPDF without a model call. Vision is used only when OCR finds almost no text. SIE request IDs and credit usage are logged as `sie_usage`; prompts, files and keys are not logged.

Stored media files are deleted after `MEDIA_RETENTION_DAYS`. Extracted text and media job history are retained.

---

## Admin dashboard

The dashboard uses a light navy-and-teal interface with a grouped, collapsible sidebar. On tablets and phones, the sidebar becomes a slide-out drawer. The dashboard uses backend data rather than sample figures. Pages use hash-based addresses such as `#/orders` and `#/settings`, supporting reloads and browser Back navigation. Animations respect the operating system's reduced-motion preference.

| Page | Main capabilities |
|---|---|
| **Business Overview** | Attention alerts, key figures, 14-day approved-sales chart, order pipeline, recent orders, attachments, low stock, customer activity and recent payments. |
| **Orders** | Status tabs and counts, search, payment filters, order details, approval with payment mode, rejection with reason and invoice PDF. |
| **Products & Stock** | Product search, category and stock filters, product forms, aliases, low-stock levels and product search status. |
| **Customers** | Customer summaries, credit terms, due status, account statement, orders and messages. |
| **Payments & Credit** | Outstanding balances, overdue accounts, recent payments and payment reminders. |
| **Customer Messages** | WhatsApp threads, photo/audio/PDF previews, extracted text, transcripts, product-match explanations and confirmation state. |
| **Reports** | Daily, weekly and monthly sales, product/customer sales, outstanding debt, collections and low stock; CSV export. |
| **Settings** | Business profile, connection settings, model details, files to review, attachment retries and Activity History. |

The dashboard uses human-readable labels while stored status values remain unchanged. For example, `PENDING_APPROVAL` appears as **Awaiting Your Approval**, `NO_MATCH` as **No Suitable Product Found**, and `AMBIGUOUS` as **Product Needs Confirmation**.

Admin actions are recorded in `audit_logs` and displayed under Activity History. Logged actions include order approvals and rejections, payments, reversals, adjustments, credit changes, price and stock changes, product selections, remembered aliases, settings changes, attachment retries and reminders.

Payment reminders are sent only when an admin selects **Send reminder**. Inside WhatsApp's 24-hour customer-service window, they are sent as normal messages. Outside that window, an approved template is required through `TWILIO_REMINDER_CONTENT_SID`. The same customer cannot be reminded twice within 20 hours.

---

## Customer portal

The Customer Portal is available at `/portal` (for example, `https://<your-app>.vercel.app/portal`). It gives registered customers a separate sign-in experience to browse the product list, build a cart, place orders and view their own orders and invoices.

There is **no public sign-up**. An admin grants access as follows:

1. Open **Customers**, select a customer and open the **Customer Portal** tab.
2. Enter the customer's email address. Enable WhatsApp-number sign-in only after confirming that the number belongs to the customer.
3. Create an invitation link and send it to the customer. The link works once and expires after 72 hours by default.
4. The customer opens the link, creates a password of at least 10 characters and signs in.

An admin can create a password-reset link, sign out all devices or suspend portal access. Suspending access signs the customer out immediately but does not delete their records.

Portal visibility is controlled under **Settings → Customer Portal**. The business can choose whether customers can place orders, see prices, see stock (status only, exact quantities or hidden), download invoices, and view their own balance and payments. Balance and payment visibility is off by default.

Portal orders use the same product, stock, credit and approval checks as WhatsApp orders. They appear in the admin Orders page as **Customer Portal** and wait for approval. Duplicate submissions of the same cart are handled idempotently. Customers may request a change or cancellation before approval; approved orders cannot be changed online. Every portal API uses the signed-in customer identity, not a customer ID supplied in the request.

---

## Product matching

For each requested product, the backend compares the customer text with the product catalogue, including products that are currently unavailable for ordering.

1. **Exact matching:** product name, product code (including forms with spaces or dashes) and saved aliases.
2. **Normalized matching:** ignores case, punctuation and spacing; handles singular/plural forms, common abbreviations and spelling variations. Words can appear in a different order.
3. **Meaning-based matching:** uses embeddings for products whose search index is ready. Exact and normalized matching continue to work if the AI service is unavailable.

Brand, pack size and unit are checked after product identity is established, so a wrong brand does not hide the underlying product match.

| Matching result | Customer experience |
|---|---|
| One clear match | Product is selected; text orders continue to approval, while media orders ask for confirmation. |
| Several similar products | Customer receives a numbered list to choose from. |
| Different brand or pack size | Customer is told which brand/size is unavailable and what alternatives exist. |
| Different unit | Customer is asked to confirm the required unit. |
| Product unavailable | Customer is told the product is not currently available for ordering. |
| No relevant match | Customer is told that no catalogue product could be found. |

Automatic selection requires a strong name match (`PRODUCT_AUTO_SELECT_SCORE`, default `0.9`) and a clear lead over the next candidate (`PRODUCT_AMBIGUITY_GAP`, default `0.12`). Meaning-only matches go through the AI ranker, which can select only from the products already retrieved.

In **Customer Messages**, an admin can inspect why each requested product was or was not matched. For unmatched or ambiguous lines, **Choose product** lets the admin select the correct catalogue item and optionally save the customer's wording as another alias. The customer receives an updated summary and must confirm again; stock, credit and admin approval checks still apply.

Adding or editing a product triggers a search-index update. Failed updates are retried by a background job every five minutes. The Products & Stock page displays each product's search status and provides **Refresh Product Search**.

### Rebuilding product embeddings

To regenerate missing or outdated embeddings for existing active products, use a dedicated reindex-only test database. Do not use the workflow-test database. Configure `REINDEX_TEST_MONGO_URI`, `REINDEX_TEST_EXPECTED_DATABASE`, `REINDEX_TEST_ALLOWED_HOSTNAME` and `TEST_MONGO_EXPECTED_DATABASE` in `backend/.env`. The URI database name and hostname must exactly match the expected values. Use a database-scoped user with read/write access only to that database.

```cmd
cd backend
set REINDEX_TEST_MODE=1
npm run reindex:products
set REINDEX_TEST_MODE=
```

Existing unchanged embeddings are skipped. The command displays the validated database name, not the URI or credentials. For normal application use, the admin API also provides a secured bulk reindex operation.

---

## Orders, credit and payments

### Order approval

- Stock, credit and the current MongoDB product price are checked before a pending order is created.
- Admin approval checks stock and credit again.
- The admin chooses the payment method when approving an order.
- Credit sales update the outstanding balance and due date after available credit is checked again.
- Cash, UPI, bank transfer and cheque can be recorded as paid without changing the credit balance.
- An over-limit credit sale can be approved only when the admin records a reason; the reason is stored with the order and in the ledger.

Pending orders do not reserve stock. Stock is checked when the order is created and again atomically during approval.

### Credit ledger

Customer credit profiles include whether credit is enabled, the credit limit, payment terms and account status. Customers with credit disabled or a zero limit are not automatically given credit; the order is held and the reason is shown to the customer.

The `credit_transactions` collection records opening balances, credit sales, payments, adjustments and reversals with the order number, date and admin identity. `Customer.outstandingAmount` is maintained as a snapshot of the ledger total. Balance changes are made through ledger entries.

Payments can be full or partial and can use cash, UPI, bank transfer or cheque. A reference number is required except for cash. Overpayments and duplicate references are rejected. Payments are applied to the oldest unpaid credit orders first. Re-submitting the same payment form is recorded once.

The credit migration records each existing non-zero customer balance once as an opening-balance entry. It can run at startup or through:

```cmd
cd backend
npm run migrate:credit
```

The migration is safe to repeat and does not reset balances.

### WhatsApp account questions

Customers can ask about their own order status, credit balance and payment due date. The authenticated WhatsApp sender determines whose records are queried. The backend reads the values from MongoDB; the language model classifies the question but does not supply account amounts, statuses or dates. These account questions take priority over an open product clarification and continue to work when the AI service is unavailable.

---

## WhatsApp setup

The recommended local integration is the **Twilio WhatsApp Sandbox**. The Meta Cloud API webhook remains available as a separate optional integration, but media processing through that optional Meta webhook is not implemented; the media pipeline is built for Twilio.

### Connect the Twilio Sandbox

1. Start the backend on port `5000` and start the ngrok tunnel to that port.
2. Set `TWILIO_WEBHOOK_PUBLIC_URL` in `backend/.env` to the exact public URL ending in `/webhooks/twilio/whatsapp`.
3. For Sandbox testing, set:

   ```env
   TWILIO_SANDBOX_TEST_MODE=1
   TWILIO_SANDBOX_EXPECTED_FROM=whatsapp:+14155238886
   TWILIO_SANDBOX_ALLOWED_TO=whatsapp:+91XXXXXXXXXX
   ```

   Replace the example recipient with each test number that has joined the Sandbox. Multiple allowlisted numbers are comma-separated.
4. Set `TWILIO_WHATSAPP_FROM` to the configured Sandbox sender and restart the backend.
5. In the Twilio Console, open **Messaging → Try it out → Send a WhatsApp message → Sandbox settings**. Set **When a message comes in** to the same webhook URL with method `POST`.
6. From each test phone, send the join phrase shown in the Twilio Console to the Sandbox number.
7. Send a test message such as `Hi` and confirm that the reply goes only to the allowlisted number.

The webhook validates `X-Twilio-Signature` against the configured public URL. Keep signature validation enabled. With Sandbox test mode disabled, outbound messages from the Sandbox sender are blocked. When the manual Sandbox check is complete, set `TWILIO_SANDBOX_TEST_MODE=0` and clear the test allowlist.

### Try an order

| Test | Example input | Expected behavior |
|---|---|---|
| Text order | `I need 20 bags of basmati rice` | A new number is asked for a name. The order is then processed and appears for admin approval. |
| Voice note | “Send me twenty bags of basmati rice and five tins of sunflower oil.” | A transcript and order summary are returned. Reply `CONFIRM` to create the pending order. |
| Photo | A clear photo of a written or printed list | OCR extracts the list and follows the confirmation flow. |
| PDF | A purchase-order PDF with product lines | PDF text extraction/OCR is used, followed by the confirmation flow. |
| Correction | `Change rice to 25 bags` or `remove sunflower oil` | The draft is updated and a new summary is shown. |
| Order status | `What is my order status?` | The customer receives their order number, items, total and status. |

After confirmation, open **Orders** in the dashboard to approve or reject the order. Attachment previews, extracted text and transcripts are available under Customer Messages. Unreadable files appear under **Settings → Message Attachments**, where an admin can select **Read again**.

WhatsApp allows free-form replies during the 24-hour customer-service window after an inbound message. Business-initiated messages outside that window require an approved template. The current Twilio outbound service sends free-form text, so delayed approval or rejection notifications may be rejected outside the service window.

---

## Testing

Automated tests use test doubles for WhatsApp and AI calls. They do not send real WhatsApp messages or call paid SIE models.

### Backend tests

```cmd
cd backend
npm test
```

### AI service tests

```cmd
cd ai-service
.venv\Scripts\python.exe -m unittest discover -s tests -v
```

The three tests requiring real FFmpeg audio processing are skipped when FFmpeg is missing. To specify an FFmpeg binary:

```cmd
set FFMPEG_PATH=C:\ffmpeg\bin\ffmpeg.exe
.venv\Scripts\python.exe -m unittest discover -s tests -v
```

### Frontend production build

```cmd
cd frontend
npm run build
```

### Live SIE smoke test

This test uses a few model credits:

```cmd
cd ai-service
.venv\Scripts\python.exe verify_sie_models.py --smoke-test
```

### Legacy live integration test

The legacy `customerOrderResumption.integration.test.js` suite requires a running AI service, working SIE credentials and the three `TEST_MONGO_*` settings for a dedicated test database. It refuses databases with existing application data and never drops the database. Outbound Twilio calls use a test sender.

```cmd
cd backend
set RUN_ORDER_WORKFLOW_INTEGRATION=1
npm test
set RUN_ORDER_WORKFLOW_INTEGRATION=
```

### Isolated workflow suite

`npm run test:workflow` exercises the order workflow, multimodal media workflow and Customer Portal suite. It covers extraction through approval, multiple customers, stock and credit checks, order numbers, dashboard APIs, media retries and recovery, retention, reports, invoices, reminders, audit history, portal invitations, sessions, ordering, idempotency, ownership checks and visibility settings.

This suite runs only when `RUN_ISOLATED_WORKFLOW_TESTS=1` and `TEST_MONGO_*` point to an empty, dedicated MongoDB database whose name contains `test`. It refuses any other database. Configure `TEST_MONGO_URI`, `TEST_MONGO_EXPECTED_DATABASE` and `TEST_MONGO_ALLOWED_HOSTNAME` locally. The URI database name and hostname must exactly match the expected values. Use a separate database-scoped user with read/write access only to this workflow-test database.

```cmd
cd backend
set RUN_ISOLATED_WORKFLOW_TESTS=1
npm run test:workflow
```

The suite takes an ownership lock, clears only its known application collections, removes its test data at teardown and never drops the database. A stale lock or existing data causes the test to stop for manual cleanup. Do not set `TEST_MONGO_FERRETDB_COMPAT` when validating behavior against real MongoDB; that flag is only for a compatible emulator and skips the atomic order-number test.

---

## Deployment

The supported deployment layout is a static React dashboard on Vercel, an Express backend on Render and a FastAPI AI service on Render. MongoDB Atlas stores application data.

```mermaid
flowchart LR
    Browser[Browser] --> Vercel[Vercel: React dashboard]
    Vercel --> Backend[Render: Express backend]
    Backend --> Mongo[(MongoDB Atlas)]
    Backend --> AI[Render: FastAPI AI service]
    AI --> SIE[Superlinked SIE]
    Twilio[Twilio WhatsApp] --> Backend
```

### Deploy the AI service to Render

Create a Render Web Service from the repository with:

| Setting | Value |
|---|---|
| Runtime | Python 3 |
| Root Directory | `ai-service` |
| Build Command | `pip install -r requirements.txt` |
| Start Command | `uvicorn app:app --host 0.0.0.0 --port $PORT` |
| Health Check Path | `/health` |
| Python version | `PYTHON_VERSION=3.12.x` |

Configure `AI_SERVICE_API_KEY`, `SIE_BASE_URL`, `SIE_API_KEY`, `SIE_LLM_MODEL`, `SIE_EMBEDDING_MODEL`, `SIE_OCR_MODEL` and `SIE_STT_MODEL`, plus any optional `SIE_*` and `MEDIA_*` settings that are needed.

After deployment, `https://<ai-service>.onrender.com/health` should return `{"status":"ok"}`. A request to `/config` without the service key should return `401`. Confirm in the dashboard's **Settings → Automation & Connections → Advanced technical details** that the key is configured and FFmpeg is available.

Render's standard Python runtime is not guaranteed to include FFmpeg. If FFmpeg is unavailable, deploy the AI service as a Docker service with FFmpeg installed (for example, `apt-get install -y ffmpeg`) or configure `FFMPEG_PATH`. Without FFmpeg, WhatsApp voice-note conversion will not work; text, photos and PDFs can still work.

### Deploy the backend to Render

Create a second Render Web Service from the same repository:

| Setting | Value |
|---|---|
| Runtime | Node |
| Root Directory | `backend` |
| Build Command | `npm ci` |
| Start Command | `npm start` |
| Health Check Path | `/health` |

Configure these environment variables in Render:

| Variable | Value |
|---|---|
| `MONGODB_URI` | MongoDB Atlas connection string. Configure Atlas Network Access to allow the Render service to connect. |
| `AI_SERVICE_URL` | `https://<ai-service>.onrender.com` (no trailing slash). |
| `AI_SERVICE_TIMEOUT_MS`, `MEDIA_AI_TIMEOUT_MS` | `60000` and `150000` respectively for cold-start tolerance. |
| `FRONTEND_ORIGIN` | Your Vercel URL; add `http://localhost:5173` if local development is also used. |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD_HASH`, `ADMIN_SESSION_SECRET` | Admin email, generated password hash and random session secret. |
| `AI_SERVICE_API_KEY` | The exact same key configured on the AI service. |
| `PORTAL_SESSION_SECRET` | Random 32+ character secret, different from the admin secret. |
| `TRUST_PROXY_HOPS` | `1`. |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_WHATSAPP_FROM` | Twilio account and sender settings. |
| `TWILIO_WEBHOOK_PUBLIC_URL` | `https://<backend>.onrender.com/webhooks/twilio/whatsapp`. |
| `TWILIO_SANDBOX_TEST_MODE`, `TWILIO_SANDBOX_EXPECTED_FROM`, `TWILIO_SANDBOX_ALLOWED_TO` | Configure only when using the Sandbox. |
| `MEDIA_STORAGE_DIR` | Optional mounted Render Disk path, such as `/var/data/media`, to persist uploaded media. |

Do not set `PORT`; Render provides it. Set the Twilio Sandbox callback URL to the same `TWILIO_WEBHOOK_PUBLIC_URL` using HTTP POST.

### Deploy the frontend to Vercel

1. Import `ganeshgembali/order_management` as a Vercel project.
2. Set the project configuration:

   | Setting | Value |
   |---|---|
   | Framework Preset | Vite |
   | Root Directory | `frontend` |
   | Build Command | `npm run build` |
   | Output Directory | `dist` |
   | Install Command | `npm ci` |
   | Production Branch | `feat/multimodal-tradeflow` |
   | Node.js version | `22.x` |

3. Add `VITE_API_BASE_URL` as an environment variable for Production (and Preview if required). Set it to `https://<backend>.onrender.com` with no trailing slash.
4. Redeploy after changing this variable because Vite reads it at build time.
5. Add the Vercel origin to the backend's `FRONTEND_ORIGIN` setting and restart the backend.

Example:

```env
FRONTEND_ORIGIN=http://localhost:5173,https://your-app.vercel.app
```

Origins must match exactly: scheme and host, with no trailing path. Add preview URLs only when they need access.

The frontend bundle contains only the public backend URL. It must not contain API keys, database URIs, Twilio credentials, passwords or SIE secrets. After sign-in, the 12-hour admin session is kept in that browser tab's `sessionStorage`.

### Deployment verification

- The backend `/health` endpoint returns `{"status":"ok"}`.
- Backend logs show MongoDB connected and the media processing worker started.
- The Vercel dashboard displays the sign-in page and admin sign-in works.
- `https://<your-app>.vercel.app/portal` displays the customer sign-in page.
- **Settings → Automation & Connections** shows the AI service and WhatsApp as connected and product search as ready.
- A Sandbox text order can be submitted and appears in the admin Orders page.
- A test customer can be invited to the portal, sign in, place an order and see it appear as **Customer Portal** in the admin Orders page.

### Render and local-demo notes

- Render free instances sleep after inactivity. The first request can take 30–60 seconds, which may cause the first Twilio webhook to time out. A paid instance avoids this sleep behavior.
- A Render service's local disk is wiped on deploy and restart. Attach a Render Disk and set `MEDIA_STORAGE_DIR` to retain customer photos, voice notes and PDFs. Extracted text and orders are stored in MongoDB regardless.
- Sessions and sign-in limits are stored in MongoDB, so they survive restarts and work across backend instances.
- For additional isolation, run the AI service as a Render Private Service and use its internal address in `AI_SERVICE_URL`.
- A Vercel frontend connected to a laptop through ngrok works only while the laptop, backend, AI service and ngrok are running. It is a demo arrangement, not a production deployment.
- With a non-static ngrok URL, update `VITE_API_BASE_URL`, `TWILIO_WEBHOOK_PUBLIC_URL` and the Twilio callback URL whenever the address changes.
- ngrok's free plan has usage limits. Requests from tools outside the dashboard may also need the `ngrok-skip-browser-warning` header.
- While ngrok is running, the laptop backend is reachable from the internet. Use a strong admin password and rotate it after sharing a demo.
- For production, host the backend and AI service on a server or container platform with a stable HTTPS address.

---

## Upgrade notes

### Move from legacy token sign-in to email/password sign-in

Earlier versions used `ADMIN_API_TOKEN`. To move to email/password sign-in:

1. Pull the latest code and run `npm install` in `backend` if needed.
2. Run `npm run hash-password` in `backend` and copy the printed `ADMIN_PASSWORD_HASH` value.
3. Generate a new secret with:

   ```cmd
   node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
   ```

4. Set `ADMIN_EMAIL`, `ADMIN_PASSWORD_HASH` and `ADMIN_SESSION_SECRET` in the backend environment.
5. Set `ALLOW_LEGACY_ADMIN_TOKEN=0` when no remaining scripts need the old token. Remove `ADMIN_API_TOKEN` once nothing uses it.
6. Remove the obsolete `PRODUCT_MATCH_THRESHOLD` variable. If an older configuration has `PRODUCT_AMBIGUITY_GAP=0.08`, change it to `0.12` or remove it.
7. Restart the backend and redeploy the dashboard.

### Upgrade to the Customer Portal release

The portal upgrade does not intentionally delete application data. Deploy in this order:

1. Generate one `AI_SERVICE_API_KEY` and configure the same value on the AI service and backend. Deploy both services together; AI extraction, semantic search and attachment features require the key on both sides.
2. Set `PORTAL_SESSION_SECRET` on the backend. It must be at least 32 characters and different from `ADMIN_SESSION_SECRET`.
3. Deploy the backend. Startup replaces the order index `one_order_per_source` with `one_order_per_whatsapp_message` and creates the portal/session collections: `customer_accounts`, `portal_invitations`, `portal_order_requests`, `auth_sessions` and `login_attempts`.
4. Admins sign in again because sessions from the previous version are no longer accepted.
5. Redeploy the Vercel dashboard. The existing `frontend/vercel.json` rewrite supports `/portal` and its pages.

**Rollback warning:** after portal orders exist, the older release may fail to rebuild its `one_order_per_source` index because portal orders have no WhatsApp message. Before starting the older release, create the compatible partial index in the MongoDB shell:

```javascript
db.orders.createIndex(
  { originalMessageId: 1, conversationId: 1 },
  {
    unique: true,
    name: "one_order_per_source",
    partialFilterExpression: { originalMessageId: { $type: "objectId" } }
  }
)
```

Portal orders remain in the database, but the older release cannot display their origin.

---

## Known limitations

- **SIE model availability:** OCR, speech-to-text and vision model choices must be checked against the live SIE account before use. Run `verify_sie_models.py --catalogue` and `--estimate`.
- **Staff roles:** only one admin account is implemented. Separate staff accounts and owner, sales, accounts and inventory roles are not implemented.
- **Portal email delivery:** invitation and password links are copied by the admin and sent manually by the business. No email provider is built in.
- **Stock reservation:** pending orders do not reserve stock. Stock is checked at order creation and again atomically on approval.
- **Ledger transactions:** balance and ledger updates use conditional single-document writes with compensation, not multi-document transactions.
- **Meta media processing:** the optional Meta Cloud API webhook does not process media. The current media pipeline is built for Twilio.

---

## Troubleshooting

| Problem | What to check |
|---|---|
| MongoDB connection fails | Verify `MONGODB_URI`, Atlas Network Access and the database user's permissions. Backend indexes are created at startup. |
| Port already in use | Stop the old process or change `PORT` in `backend/.env`; update the frontend API URL and webhook URL if the port changes. |
| Twilio returns 403 | Check that the SID and auth token belong to the account owning the Sandbox sender and that `TWILIO_WEBHOOK_PUBLIC_URL` exactly matches the Twilio callback URL. |
| AI requests fail | Start the AI service, check `/health`, and verify the SIE endpoint, API key and model names. |
| Sign-in says “Sign-in isn't available right now” | Check `ADMIN_EMAIL`, `ADMIN_PASSWORD_HASH` and `ADMIN_SESSION_SECRET` in the backend environment. The secret must be at least 32 characters. |
| Correct password is rejected | Generate a new hash with `npm run hash-password` and replace `ADMIN_PASSWORD_HASH`. |
| “Too many sign-in attempts” appears | Wait 15 minutes. The limit is stored in MongoDB, so restarting the backend does not reset it. |
| AI service refuses the backend key | Make `AI_SERVICE_API_KEY` identical in `backend/.env` and `ai-service/.env`, then restart both services. |
| Portal says online ordering is unavailable | Set a 32+ character `PORTAL_SESSION_SECRET` on the backend and restart it. |
| Portal invitation link cannot be used | The link may have expired, already been used or been replaced by a newer link. Create a new one from the customer's Customer Portal tab. |
| Vercel cannot reach the backend | Check that the backend is running, `VITE_API_BASE_URL` is correct and the Vercel origin is present in `FRONTEND_ORIGIN`. Redeploy after changing the frontend variable and restart the backend after changing CORS settings. |
| Voice notes fail with `FFMPEG_UNAVAILABLE` | Install FFmpeg or set `FFMPEG_PATH`, restart the AI service and use **Read again** under Settings → Message Attachments. |

---

## Security

- Never commit `.env` files, API keys, auth tokens, database URIs, passwords or generated production data.
- Keep `ADMIN_PASSWORD_HASH`, `ADMIN_SESSION_SECRET`, `PORTAL_SESSION_SECRET` and `AI_SERVICE_API_KEY` private.
- Use HTTPS for public webhooks.
- Do not disable Twilio or Meta webhook signature validation.
- Use a separate database and database-scoped credentials for workflow and reindex tests. Never point test commands at production data.
- Changing `ADMIN_SESSION_SECRET` signs out admin users. Changing `PORTAL_SESSION_SECRET` signs out customer portal users.

---

<p align="center">
  <strong>TradeFlow AI</strong><br />
  Smarter ordering. Better wholesale operations.
</p>
