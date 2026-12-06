# WhatsApp Order Management

An order-management application for wholesale customers. Customers submit
orders through WhatsApp; the backend registers new customers, extracts and
matches requested products, checks current prices, stock and credit, and
creates orders for an administrator to review. A React dashboard manages
products, customers and pending orders.

## How the applications fit together

| Component | Default address | Purpose |
| --- | --- | --- |
| React + Vite frontend | `http://localhost:5173` | Admin dashboard |
| Express backend | `http://localhost:5000` | Webhooks, MongoDB, order processing and admin API |
| FastAPI AI service | `http://127.0.0.1:8000` | SIE order extraction and 1024-dimension embeddings |
| MongoDB | Your configured URI | Customers, conversations, messages, products and orders |

The Twilio Sandbox webhook is the recommended local WhatsApp setup. The Meta
Cloud API webhook remains available as a separate, optional integration.

## Prerequisites

- Git
- Node.js **22.12 or newer** (the current Vite and Twilio dependencies require
  recent Node.js versions)
- Python **3.12 or newer**
- A MongoDB database that the backend can access
- SIE API credentials and model names for live order extraction and embeddings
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
embeddings to be 1024 dimensions.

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

## Add products before testing orders

The application does not automatically populate a new database with a product
catalogue. In the dashboard:

1. Open **Products** and add each product with its unique product code, name,
   unit, actual price, current stock, and useful aliases.
2. Include brand and pack size where they distinguish products.
3. Use **Reindex** for products that need a generated embedding for semantic
   matching.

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
7. Send a text order. A new customer is asked for a name; after registration,
   the original order is resumed and submitted for admin approval.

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
  `ADMIN_API_TOKEN`.

## Tests and checks

**Backend unit and route tests**

```powershell
Set-Location .\backend
npm test
```

**Full MongoDB and AI order-workflow integration tests**

These tests require a running AI service with working SIE credentials and a
MongoDB URI that can create and drop a uniquely named temporary database. Set
`TEST_MONGO_URI` to a dedicated test-cluster URI if you do not want to use
`MONGODB_URI`. Do not point integration tests at a production database.

```powershell
Set-Location .\backend
$env:RUN_ORDER_WORKFLOW_INTEGRATION = "1"
npm test
Remove-Item Env:RUN_ORDER_WORKFLOW_INTEGRATION
```

The integration tests use real MongoDB records and the configured AI service.
Outbound Twilio calls use a test client, so the suite does not message real
customers.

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
.\.venv\Scripts\python.exe verify_sie_models.py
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
