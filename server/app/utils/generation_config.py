"""Generation settings shared across DocuMind's backend tasks.

These are initial tuning values, not guarantees about model output length.
Groq quotas, model limits and response times may require adjustment.
"""

from app.config import LLM_MODEL, TEMPERATURE

MODEL_NAME = LLM_MODEL

# (initial completion-token limit, one optional retry limit)
TOKEN_BUDGETS = {
    "rewrite": (1024, 2048),
    "query": (3072, 4096),
    "summary": (4096, 6144),
    "quiz": (4096, 6144),
}


def get_token_budgets(task: str) -> tuple[int, int]:
    """Reject unknown task names rather than silently applying a wrong limit."""
    if task not in TOKEN_BUDGETS:
        raise ValueError(f"Unknown generation task: {task}")
    return TOKEN_BUDGETS[task]


def incomplete_response_message(finish_reason: str | None) -> str:
    """Provide a safe, actionable message without exposing model internals."""
    if finish_reason == "length":
        return (
            "The AI reached its response limit. "
            "Please retry or request a shorter, more focused answer."
        )
    return "The AI response did not finish normally. Please try again."
