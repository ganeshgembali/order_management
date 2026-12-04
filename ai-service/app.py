from contextlib import asynccontextmanager
from typing import AsyncIterator

from fastapi import FastAPI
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
