import re

from decimal import Decimal, InvalidOperation

from app.utils.financial_document import (
    FinancialDocument,
    ExtractedField,
)


def normalize_text(value: str) -> str:

    return " ".join(value.casefold().split())


def parse_amount(value: str | None):

    """Convert supported INR amounts into Decimal."""

    if not value:
        return None

    value = value.strip()

    pattern = (
        r"^(?:INR\s*|Rs\.?\s*|₹\s*)?"
        r"(-?(?:\d+|\d{1,3}(?:,\d{3})+|"
        r"\d{1,2}(?:,\d{2})+,\d{3})"
        r"(?:\.\d{1,2})?)$"
    )

    match = re.fullmatch(
        pattern,
        value,
        re.IGNORECASE,
    )

    if not match:
        return None

    try:
        return Decimal(
            match.group(1).replace(",", "")
        )

    except InvalidOperation:
        return None


def validate_financial_sources(
    document: FinancialDocument,
    passages: list[dict],
) -> dict:

    """Check source IDs and literal evidence."""

    source_map = {
        passage["source_id"]: normalize_text(
            passage["content"]
        )
        for passage in passages
    }

    issues = []

    def check_field(
        name: str,
        field: ExtractedField,
    ):

        if field.value is None:
            if field.source_ids:
                issues.append(
                    f"{name}: source IDs supplied "
                    "without a value."
                )
            return

        if not field.source_ids:
            issues.append(
                f"{name}: missing source references."
            )
            return

        invalid_ids = [
            source_id
            for source_id in field.source_ids
            if source_id not in source_map
        ]

        if invalid_ids:
            issues.append(
                f"{name}: invalid source IDs "
                f"{invalid_ids}."
            )
            return

        value = normalize_text(field.value)

        if not value:
            issues.append(
                f"{name}: empty extracted value."
            )
            return

        pattern = (
            r"(?<!\w)"
            + re.escape(value)
            + r"(?!\w)"
        )

        supported = any(
            re.search(pattern, source_map[source_id])
            for source_id in field.source_ids
        )

        if not supported:
            issues.append(
                f"{name}: value not found "
                "in cited passages."
            )

    for name in FinancialDocument.model_fields:

        field = getattr(document, name)

        if isinstance(field, ExtractedField):
            check_field(name, field)

    for index, item in enumerate(
        document.line_items
    ):

        for name, field in (
            ("description", item.description),
            ("quantity", item.quantity),
            ("unit_price", item.unit_price),
            ("amount", item.amount),
        ):

            check_field(
                f"line_items[{index}].{name}",
                field,
            )

    return {
        "passed": not issues,
        "issues": issues,
    }


def validate_financial_amounts(
    document: FinancialDocument,
) -> dict:

    """Check consistency of reported INR amounts."""

    currency = normalize_text(
        document.currency.value or ""
    )

    if currency not in {
        "inr", "rs", "rs.", "₹"
    }:
        return {
            "status": "not_checked",
            "reason": "Unsupported or missing currency.",
        }

    subtotal = parse_amount(
        document.subtotal.value
    )

    tax = parse_amount(
        document.tax.value
    )

    discount = parse_amount(
        document.discount.value
    )

    total = parse_amount(
        document.total_amount.value
    )

    if subtotal is None or total is None:
        return {
            "status": "not_checked",
            "reason": "Subtotal or total unavailable.",
        }

    if (
        document.tax.value is not None
        and tax is None
    ) or (
        document.discount.value is not None
        and discount is None
    ):
        return {
            "status": "not_checked",
            "reason": "Invalid tax or discount amount.",
        }

    calculated_total = (
        subtotal
        + (tax if tax is not None else Decimal("0"))
        - (
            discount
            if discount is not None
            else Decimal("0")
        )
    )

    difference = abs(
        calculated_total - total
    )

    return {
        "status": (
            "matched"
            if difference == Decimal("0")
            else "mismatch"
        ),
        "reported_total": str(total),
        "calculated_total": str(calculated_total),
        "difference": str(difference),
        "tax_reported": tax is not None,
        "discount_reported": discount is not None,
        "basis": "Reported subtotal, tax and discount only.",
    }


def validate_financial_document(
    document: FinancialDocument,
    passages: list[dict],
) -> dict:

    return {
        "source_validation": validate_financial_sources(
            document,
            passages,
        ),
        "amount_validation": validate_financial_amounts(
            document
        ),
    }