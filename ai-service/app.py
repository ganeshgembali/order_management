import json
import re
from contextlib import asynccontextmanager
from typing import AsyncIterator, Literal

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field

from sie_service import close_sie_client, embed_text, generate_text


class GenerateRequest(BaseModel):
    prompt: str = Field(min_length=1)
    max_completion_tokens: int = Field(default=256, gt=0, le=4096)


class GenerateResponse(BaseModel):
    text: str


class EmbedRequest(BaseModel):
    text: str = Field(min_length=1)


class EmbedResponse(BaseModel):
    embedding: list[float]
    dimensions: int


class OrderItem(BaseModel):
    requestedName: str = Field(min_length=1)
    brand: str | None = None
    quantity: float | None = Field(default=None, gt=0)
    unit: str | None = None
    packSize: str | float | None = None


class OrderExtractionRequest(BaseModel):
    text: str = Field(min_length=1)


class OrderExtractionResponse(BaseModel):
    intent: Literal[
        "PLACE_ORDER",
        "INQUIRE",
        "CHECK_STOCK",
        "CHECK_CREDIT",
        "CANCEL",
        "OTHER",
    ]
    language: str = Field(min_length=1)
    items: list[OrderItem] = Field(default_factory=list)
    needsClarification: bool


def parse_extraction_json(raw_text: str) -> dict:
    candidate = raw_text.strip()
    if candidate.startswith("```"):
        candidate = re.sub(r"^```(?:json)?\s*", "", candidate, flags=re.I)
        candidate = re.sub(r"\s*```$", "", candidate)

    try:
        parsed = json.loads(candidate)
    except json.JSONDecodeError as error:
        raise ValueError("The generation model returned malformed JSON.") from error

    if not isinstance(parsed, dict):
        raise ValueError("The generation model response must be a JSON object.")
    return parsed


def build_order_extraction_prompt(text: str) -> str:
    return (
        "Extract a wholesale order request as strict JSON only. "
        "Do not include markdown or explanations.\n"
        "Return this exact object shape:\n"
        '{"intent":"PLACE_ORDER","language":"English","items":[{"requestedName":"Maggi",'
        '"brand":null,"quantity":10,"unit":"box","packSize":null}],"needsClarification":false}\n'
        "Rules:\n"
        "- intent is PLACE_ORDER, INQUIRE, CHECK_STOCK, CHECK_CREDIT, CANCEL, or OTHER.\n"
        "- quantity must be null when a quantity is missing or unclear.\n"
        "- brand must be null unless the customer explicitly names a brand.\n"
        "- unit must be null when missing.\n"
        "- packSize must be null when missing.\n"
        "- needsClarification is true whenever quantity, unit, or product identity is missing or unclear.\n"
        "- Preserve the customer's language name, for example English, Hindi, or Telugu.\n"
        f"Customer message: {text}"
    )


@asynccontextmanager
async def lifespan(_: FastAPI) -> AsyncIterator[None]:
    yield
    close_sie_client()


app = FastAPI(title="Order Management AI Service", lifespan=lifespan)


@app.get("/health")
async def health_check():
    return {"status": "ok"}


@app.post("/generate", response_model=GenerateResponse)
def generate(request: GenerateRequest) -> GenerateResponse:
    return GenerateResponse(
        text=generate_text(
            request.prompt,
            max_completion_tokens=request.max_completion_tokens,
        )
    )


@app.post("/embed", response_model=EmbedResponse)
def embed(request: EmbedRequest) -> EmbedResponse:
    embedding = embed_text(request.text)
    return EmbedResponse(embedding=embedding, dimensions=len(embedding))


@app.post("/extract-order", response_model=OrderExtractionResponse)
def extract_order(request: OrderExtractionRequest) -> OrderExtractionResponse:
    try:
        raw_text = generate_text(
            build_order_extraction_prompt(request.text),
            max_completion_tokens=512,
        )
        parsed = parse_extraction_json(raw_text)
        return OrderExtractionResponse.model_validate(parsed)
    except (ValueError, json.JSONDecodeError) as error:
        raise HTTPException(
            status_code=502,
            detail="The generation model returned invalid order extraction output.",
        ) from error
