import os
import sys

from sie_service import embed_text, generate_text


def main() -> int:
    missing = [
        name
        for name in ("SIE_API_KEY", "SIE_BASE_URL", "SIE_LLM_MODEL", "SIE_EMBEDDING_MODEL")
        if not os.getenv(name)
    ]
    if missing:
        print(
            "Set these values in ai-service/.env before running verification: "
            + ", ".join(missing),
            file=sys.stderr,
        )
        return 2

    try:
        generate_text("Reply with the single word OK.", max_completion_tokens=32)
        embedding = embed_text("SIE embedding connectivity check")
    except Exception as error:
        print(
            f"SIE verification failed ({type(error).__name__}); "
            "the API key value was not displayed.",
            file=sys.stderr,
        )
        return 1

    print(f"Generation model accepted: {os.environ['SIE_LLM_MODEL']}")
    print(f"Dense embedding dimension: {len(embedding)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
