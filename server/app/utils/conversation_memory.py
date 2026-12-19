from collections import deque
from threading import Lock

MAX_HISTORY = 5

_conversation_store = {}
_memory_lock = Lock()


def get_chat_history(session_id: str) -> list:
    """Retrieve conversation history for a session."""

    with _memory_lock:
        history = _conversation_store.get(session_id, [])
        return [message.copy() for message in history]


def add_to_history(
    session_id: str,
    question: str,
    answer: str
) -> None:
    """Store a completed question-answer pair."""

    with _memory_lock:

        if session_id not in _conversation_store:
            _conversation_store[session_id] = deque(
                maxlen=MAX_HISTORY
            )

        _conversation_store[session_id].append({
            "question": question,
            "answer": answer
        })


def clear_chat_history(session_id: str) -> None:
    """Clear conversation history for a session."""

    with _memory_lock:
        _conversation_store.pop(session_id, None)