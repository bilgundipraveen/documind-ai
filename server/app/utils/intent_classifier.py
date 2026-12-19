"""Conservative, dependency-free intent classification for DocuMind AI.

This first stage recognizes clear English commands without an LLM call.
An undecided command can later be sent to a constrained LLM classifier.
"""
import re
import unicodedata

QUERY = "query"
SUMMARY = "summary"
QUIZ = "quiz"
INTERVIEW = "interview"
CLARIFY = "clarify"

# Common polite request forms; these are not part of the underlying intent.
_POLITE_PREFIX = re.compile(
    r"^(?:please\s+|(?:can|could|would|will)\s+you\s+(?:please\s+)?|"
    r"i\s+(?:want|need)\s+you\s+to\s+|i\s+would\s+like\s+you\s+to\s+)"
)
_ACTION = re.compile(
    r"^(?:generate|create|prepare|make|design|produce|provide|give|show|list|write|"
    r"get|i\s+(?:want|need|would\s+like))\b\s*(?:me\s+)?"
)
# Recognize the requested artifact at the beginning of the command, not a
# keyword anywhere in a factual question or in a document topic.
_MODIFIERS = (
    r"(?:(?:a|an|the|some|more|another|new|additional|extra|"
    r"brief|short|detailed|comprehensive|quick|concise|full|"
    r"easy|medium|hard|practice|\d+)\s+)*"
)
_ARTIFACTS = (
    (INTERVIEW, r"interview(?:\s+preparation)?\s+questions?"),
    (QUIZ, r"(?:quiz(?:zes)?(?:\s+questions?)?|mcqs?|multiple[- ]choice\s+questions?|practice\s+questions?)"),
    (SUMMARY, r"(?:summar(?:y|ies)|overview|revision\s+notes|key\s+concepts)"),
)
_QUERY_START = re.compile(
    r"^(?:what|why|how|when|where|who|which|is|are|was|were|"
    r"explain|describe|define|compare|contrast|tell\s+me)\b"
)
_SUMMARIZE = re.compile(r"^summari[sz]e\b")
_COMPOUND = re.compile(r"\s+(?:and(?:\s+then)?|then|also)\s+")


def normalize_question(question: str) -> str:
    """Normalize Unicode, case and whitespace for matching only."""
    text = unicodedata.normalize("NFKC", question).casefold()
    text = re.sub(r"[‐‑‒–—]", "-", text)
    text = re.sub(r"\s+", " ", text).strip().strip("?.!")
    while True:
        stripped = _POLITE_PREFIX.sub("", text, count=1).strip()
        if stripped == text:
            return text
        text = stripped


def _artifact(text: str) -> str | None:
    for intent, pattern in _ARTIFACTS:
        if re.match(r"^" + _MODIFIERS + pattern + r"\b", text):
            return intent
    return None


def _single_intent(text: str, *, allow_bare_artifact: bool = True) -> str | None:
    if _SUMMARIZE.match(text):
        return SUMMARY

    action = _ACTION.match(text)
    if action:
        remainder = text[action.end():].strip()
        artifact = _artifact(remainder)
        if artifact:
            return artifact
        # Explicit requests for another set of questions are quiz requests.
        if re.match(r"^(?:more|additional|another set of)\s+questions\b", remainder):
            return QUIZ
        return None

    # Short labels such as "quiz", "more summary", or "5 MCQs".
    # Do not use bare topic mentions inside longer declarative sentences.
    if allow_bare_artifact:
        for intent, pattern in _ARTIFACTS:
            if re.fullmatch(_MODIFIERS + pattern, text):
                return intent

    if _QUERY_START.match(text):
        return QUERY
    return None


def detect_rule_intent(question: str) -> str | None:
    """Return a known route, CLARIFY for explicit compound actions, or None."""
    text = normalize_question(question)
    if not text:
        return CLARIFY

    first = _single_intent(text)
    if first == QUERY:
        return QUERY

    # A single request can contain more than one explicit action. Avoid
    # silently executing only one tool when both summary and quiz are asked for.
    parts = _COMPOUND.split(text)
    if len(parts) > 1 and first in {SUMMARY, QUIZ, INTERVIEW}:
        for part in parts[1:]:
            other = _single_intent(part)
            if other in {SUMMARY, QUIZ, INTERVIEW} and other != first:
                return CLARIFY
    return first


def classify_intent(question: str) -> str:
    """Public initial classifier: ordinary or unmatched nonempty text uses RAG."""
    return detect_rule_intent(question) or QUERY
