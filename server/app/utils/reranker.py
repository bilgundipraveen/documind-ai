"""CPU-based, lazy-loaded multilingual cross-encoder for passage reranking."""

import logging
import math
from threading import Lock
from time import perf_counter

logger = logging.getLogger(__name__)

MODEL_NAME = "cross-encoder/mmarco-mMiniLMv2-L12-H384-v1"
MAX_LENGTH = 512
BATCH_SIZE = 4

_model = None
_model_lock = Lock()
_predict_lock = Lock()


def get_reranker():
    """Load the model once per backend process; first use may download weights."""
    global _model
    with _model_lock:
        if _model is None:
            from sentence_transformers import CrossEncoder

            started = perf_counter()
            _model = CrossEncoder(
                MODEL_NAME,
                device="cpu",
                max_length=MAX_LENGTH,
            )
            logger.info("Reranker initialized in %.2fs", perf_counter() - started)
        return _model


def rank_passages(
    question: str,
    passages: list[str],
    top_k: int = 6,
) -> list[dict]:
    """Return ranked passage indices, text, and raw relevance scores.

    The original indices are preserved so retrieved document metadata and
    citation IDs can be matched to the correct passage after reranking.
    This function never contacts an external LLM or modifies the vector store.
    """
    question = question.strip()
    if not question:
        raise ValueError("Question must not be empty.")
    if top_k < 0:
        raise ValueError("top_k must be non-negative.")

    candidates = [
        (index, passage.strip())
        for index, passage in enumerate(passages)
        if isinstance(passage, str) and passage.strip()
    ]
    if not candidates or top_k == 0:
        return []

    pairs = [(question, passage) for _, passage in candidates]
    model = get_reranker()

    started = perf_counter()
    # Serial CPU inference prevents competing requests from overwhelming
    # the shared model. Keep the batch small for a local development machine.
    with _predict_lock:
        scores = model.predict(
            pairs,
            batch_size=BATCH_SIZE,
            show_progress_bar=False,
            convert_to_numpy=True,
        )

    if len(scores) != len(candidates):
        raise RuntimeError("Reranker returned an unexpected number of scores.")

    ranked = []
    for (index, passage), score in zip(candidates, scores):
        score = float(score)
        if not math.isfinite(score):
            raise RuntimeError("Reranker returned a non-finite score.")
        ranked.append({"index": index, "content": passage, "score": score})

    # Stable descending sort retains original retrieval order for ties.
    ranked.sort(key=lambda result: result["score"], reverse=True)
    logger.info(
        "Ranked %d passages in %.2fs", len(candidates), perf_counter() - started
    )
    return ranked[:top_k]
