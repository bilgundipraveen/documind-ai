
from fastapi import Header
from pydantic import UUID4


def get_session_id(
    x_session_id: UUID4 = Header(
        ...,
        alias="X-Session-ID",
    ),
) -> str:

    return x_session_id.hex
