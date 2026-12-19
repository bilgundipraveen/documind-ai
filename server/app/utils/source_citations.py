"""Assign, normalize and validate answer-local document reference IDs."""

import re

# Accept the ASCII, CJK and fullwidth brackets observed in model outputs.
# Matched bracket pairs only; do not treat a bare ID or page number as a citation.
CITATION_PATTERN = re.compile(
    r"\[\s*(S[0-9]+)\s*\]|【\s*(S[0-9]+)\s*】|［\s*(S[0-9]+)\s*］"
)


def _citation_id(match: re.Match) -> str:
    return next(group for group in match.groups() if group is not None)


def assign_source_ids(sources: list) -> list:
    return [
        {**source, "source_id": f"S{index}"}
        for index, source in enumerate(sources, start=1)
    ]


def normalize_citations(answer: str) -> str:
    """Convert supported bracket styles to the canonical [S1] format."""
    return CITATION_PATTERN.sub(
        lambda match: f"[{_citation_id(match)}]", answer
    )


def extract_citation_ids(answer: str) -> list:
    """Return unique cited IDs in their first-appearance order."""
    return list(dict.fromkeys(
        _citation_id(match) for match in CITATION_PATTERN.finditer(answer)
    ))


def validate_citations(answer: str, sources: list) -> dict:
    available_ids = {source["source_id"] for source in sources}
    cited_ids = extract_citation_ids(answer)

    valid_ids = [citation for citation in cited_ids if citation in available_ids]
    invalid_ids = [citation for citation in cited_ids if citation not in available_ids]

    return {
        "valid_citations": valid_ids,
        "invalid_citations": invalid_ids,
        "has_citations": bool(cited_ids),
        "all_citations_valid": bool(cited_ids) and not invalid_ids,
    }
