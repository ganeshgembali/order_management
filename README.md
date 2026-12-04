# WhatsApp Order Management Agent

The project is split into three independent applications:

- `frontend/`: React admin-interface scaffold.
- `backend/`: Express API, MongoDB connection, and WhatsApp webhook.
- `ai-service/`: FastAPI service with SIE text-generation and dense-embedding endpoints.

## Backend

Create `backend/.env` from `backend/.env.example` and fill in the MongoDB and Meta values. Then run:

```powershell
cd backend
npm install
npm start
```

The API listens on port `5000` by default. Check `http://localhost:5000/health`.
The backend tests use `npm test`.

## Frontend

```powershell
cd frontend
npm install
npm run dev
```

Vite prints the local URL when the development server starts.

## AI service

```powershell
cd ai-service
py -3.12 -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install -r requirements.txt
Copy-Item .env.example .env
python -m uvicorn app:app --reload --host 127.0.0.1 --port 8000
```

Check `http://127.0.0.1:8000/health`. The SIE SDK requires Python 3.12 or newer. Add your private `SIE_API_KEY` to `ai-service/.env`; never commit that file. Model API calls are not considered verified until tested with your key.

The AI service provides `POST /generate` and `POST /embed`. To make a live, minimal request to both configured models after filling in `SIE_API_KEY`, run:

```powershell
cd ai-service
.\.venv\Scripts\python.exe verify_sie_models.py
```

The verification prints the configured generation model and embedding dimension, but never prints the API key or generated text. `BAAI/bge-m3` is expected to return a 1024-dimensional dense vector; the service rejects a different dimension.

## MongoDB collections

The backend initializes these five Mongoose collections when it connects:

- `customers`: normalized, unique WhatsApp phone number and registration state.
- `products`: catalogue name, aliases, unit price, and stock fields.
- `messages`: inbound WhatsApp message metadata/content and unique provider message ID.
- `conversations`: customer-linked state and message references.
- `orders`: customer/conversation/message references and order item snapshots.

Incoming WhatsApp messages are stored with unique provider message IDs, and new senders are given a pending customer record and active conversation. The first message remains linked to the conversation while the customer is asked for their name.

The reusable WhatsApp service provides text and template sending plus media metadata lookup and bounded media download. API calls were tested with mocked Graph API responses; no message was sent to a real recipient during local tests.

Active conversations expire after 24 hours without an incoming message. A case-insensitive `cancel` message cancels the active conversation.
