import math
from decimal import Decimal, ROUND_HALF_UP
from typing import Optional
from datetime import datetime, timezone
from sqlalchemy.orm import Session
from fastapi import HTTPException
from ..models import Product, Invoice, InvoiceItem, ShopSettings
from ..schemas import InvoiceCreate
from .stock_service import record_movement


def _d2(val: float | int | Decimal) -> Decimal:
    return Decimal(str(val)).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)


def _f2(val: Decimal) -> float:
    return float(val.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP))


def number_to_words_indian(num: float) -> str:
    """Converts a monetary amount into Indian currency words representation."""
    if num is None:
        return ""

    num = round(num, 2)
    rupees = int(num)
    paise = int(round((num - rupees) * 100))

    if rupees == 0 and paise == 0:
        return "Rupees Zero Only"

    units = [
        "", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine",
        "Ten", "Eleven", "Twelve", "Thirteen", "Fourteen", "Fifteen", "Sixteen",
        "Seventeen", "Eighteen", "Nineteen"
    ]
    tens = [
        "", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"
    ]

    def two_digits(n: int) -> str:
        if n == 0:
            return ""
        if n < 20:
            return units[n]
        rem = n % 10
        return (tens[n // 10] + (" " + units[rem] if rem > 0 else "")).strip()

    def three_digits(n: int) -> str:
        h = n // 100
        rem = n % 100
        res = ""
        if h > 0:
            res += units[h] + " Hundred"
            if rem > 0:
                res += " and "
        if rem > 0:
            res += two_digits(rem)
        return res.strip()

    parts = []
    # Crores (10,000,000)
    crores = rupees // 10000000
    rupees %= 10000000
    if crores > 0:
        parts.append(two_digits(crores) + " Crore")

    # Lakhs (100,000)
    lakhs = rupees // 100000
    rupees %= 100000
    if lakhs > 0:
        parts.append(two_digits(lakhs) + " Lakh")

    # Thousands (1,000)
    thousands = rupees // 1000
    rupees %= 1000
    if thousands > 0:
        parts.append(two_digits(thousands) + " Thousand")

    # Hundreds and remainder
    if rupees > 0:
        parts.append(three_digits(rupees))

    rupees_str = " ".join(parts).strip() if parts else "Zero"
    result = f"Rupees {rupees_str}"

    if paise > 0:
        paise_str = two_digits(paise)
        result += f" and {paise_str} Paise"

    result += " Only"
    return result


def create_invoice_transactional(
    db: Session, 
    invoice_in: InvoiceCreate, 
    allow_negative_stock: bool = False,
    owner_id: Optional[str] = None,
) -> Invoice:
    """
    Creates an invoice and deducts stock in a single atomic database transaction.
    Validates stock availability before deducting.
    Supports client_uuid for idempotent offline sync retries.
    Apportions discounts across taxable items before GST calculation per Indian GST rules.
    """
    if not invoice_in.items:
        raise HTTPException(status_code=400, detail="Cannot generate bill with empty item list.")

    # 0. Check idempotent replay via client_uuid (scoped to owner_id)
    if invoice_in.client_uuid:
        q = db.query(Invoice).filter(Invoice.client_uuid == invoice_in.client_uuid)
        if owner_id is not None:
            q = q.filter(Invoice.owner_id == owner_id)
        existing = q.first()
        if existing:
            return existing

    try:
        # 1. Fetch shop settings for this owner to get invoice numbering and terms
        sq = db.query(ShopSettings)
        if owner_id is not None:
            sq = sq.filter(ShopSettings.owner_id == owner_id)
        else:
            sq = sq.filter(ShopSettings.owner_id.is_(None))
        settings = sq.with_for_update().first()
        if not settings:
            settings = ShopSettings(owner_id=owner_id)
            db.add(settings)
            db.flush()

        prefix = settings.invoice_prefix or "INV-"
        current_counter = settings.next_invoice_number or 1

        # Determine unique invoice number
        if invoice_in.offline_invoice_number:
            candidate_num = invoice_in.offline_invoice_number.strip()
            # If offline invoice number is not in use, adopt it
            if db.query(Invoice).filter(Invoice.invoice_number == candidate_num).first() is None:
                invoice_number = candidate_num
            else:
                # Disambiguate if collision
                invoice_number = f"{candidate_num}-S{current_counter:02d}"
                settings.next_invoice_number = current_counter + 1
        else:
            invoice_number = f"{prefix}{current_counter:04d}"
            while db.query(Invoice).filter(Invoice.invoice_number == invoice_number).first() is not None:
                current_counter += 1
                invoice_number = f"{prefix}{current_counter:04d}"
            settings.next_invoice_number = current_counter + 1

        # 2. Check stock and validate for each item
        product_cache = {}
        for item in invoice_in.items:
            if item.product_id:
                pq = db.query(Product).filter(Product.id == item.product_id)
                if owner_id is not None:
                    pq = pq.filter(Product.owner_id == owner_id)
                product = pq.with_for_update().first()
                if not product:
                    raise HTTPException(status_code=404, detail=f"Product ID {item.product_id} not found.")
                if not product.is_active:
                    raise HTTPException(status_code=400, detail=f"Product {product.name} ({product.code}) is inactive.")
                
                # Check sufficient stock unless allow_negative_stock is set for offline sync
                if not allow_negative_stock and product.stock_quantity < item.quantity:
                    raise HTTPException(
                        status_code=400,
                        detail=(
                            f"Insufficient stock for '{product.name}' (Code: {product.code}). "
                            f"Available: {product.stock_quantity} {product.unit}, Requested: {item.quantity} {item.unit}."
                        )
                    )
                product_cache[item.product_id] = product
            else:
                # In case an item is added by code without product_id
                pq = db.query(Product).filter(Product.code == item.product_code)
                if owner_id is not None:
                    pq = pq.filter(Product.owner_id == owner_id)
                product = pq.with_for_update().first()
                if product:
                    if not product.is_active:
                        raise HTTPException(status_code=400, detail=f"Product {product.name} ({product.code}) is inactive.")
                    if not allow_negative_stock and product.stock_quantity < item.quantity:
                        raise HTTPException(
                            status_code=400,
                            detail=(
                                f"Insufficient stock for '{product.name}' (Code: {product.code}). "
                                f"Available: {product.stock_quantity} {product.unit}, Requested: {item.quantity} {item.unit}."
                            )
                        )
                    product_cache[product.id] = product
                    item.product_id = product.id

        # 3. Determine Tax Treatment (Intrastate vs Interstate)
        shop_state = (settings.state or "Tamilnadu").strip().lower()
        shop_code = (settings.state_code or "33").strip()

        cust_state = (invoice_in.state or settings.state or "Tamilnadu").strip().lower()
        cust_code = (invoice_in.state_code or settings.state_code or "33").strip()

        # If customer GSTIN is provided, derive state code from first 2 digits if not explicitly passed
        gstin = (invoice_in.customer_gstin or "").strip().upper()
        if gstin and len(gstin) >= 2 and gstin[:2].isdigit():
            if not invoice_in.state_code or invoice_in.state_code == settings.state_code:
                cust_code = gstin[:2]

        # If customer state code or state name differs from shop, supply is Interstate (IGST)
        is_interstate = (
            (cust_code != "" and shop_code != "" and cust_code != shop_code)
            or (cust_state != "" and shop_state != "" and cust_state != shop_state)
        )

        is_gst = invoice_in.is_gst_bill

        # Calculate gross subtotal to apportion discount proportionally using Decimal arithmetic
        gross_subtotal = sum((_d2(item.unit_price) * Decimal(str(item.quantity))).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP) for item in invoice_in.items)
        discount_dec = min(max(Decimal("0.00"), _d2(invoice_in.discount_amount or 0.0)), gross_subtotal)
        discount_amount = _f2(discount_dec)

        # 1. First pass: compute each item's gross, discount, and initial goods taxable amount
        goods_taxable_items = []
        allocated_discount = Decimal("0.00")
        goods_subtotal_dec = Decimal("0.00")

        for i, item in enumerate(invoice_in.items):
            unit_price_dec = _d2(item.unit_price)
            qty_dec = Decimal(str(item.quantity)).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
            item_gross_dec = (unit_price_dec * qty_dec).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)

            # Proportional discount deduction before GST (Section 15(3) CGST Act)
            if discount_dec > Decimal("0.00") and gross_subtotal > Decimal("0.00"):
                if i == len(invoice_in.items) - 1:
                    item_discount_dec = (discount_dec - allocated_discount).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
                else:
                    item_discount_dec = ((item_gross_dec / gross_subtotal) * discount_dec).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
                    allocated_discount += item_discount_dec
            else:
                item_discount_dec = Decimal("0.00")

            taxable_base_dec = max(Decimal("0.00"), (item_gross_dec - item_discount_dec).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP))
            goods_subtotal_dec += taxable_base_dec
            goods_taxable_items.append({
                "item": item,
                "unit_price": _f2(unit_price_dec),
                "quantity": _f2(qty_dec),
                "item_gross": _f2(item_gross_dec),
                "item_discount": _f2(item_discount_dec),
                "taxable_base_dec": taxable_base_dec,
            })

        goods_subtotal_dec = goods_subtotal_dec.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
        transport_dec = _d2(invoice_in.transport_charges or 0.0)
        transport = _f2(transport_dec)

        # 2. Second pass: Apportion transport charges as incidental expenses into taxable value (Section 15(2)(c) CGST Act)
        allocated_transport = Decimal("0.00")
        total_cgst_dec = Decimal("0.00")
        total_sgst_dec = Decimal("0.00")
        total_igst_dec = Decimal("0.00")
        invoice_items_models = []

        for i, entry in enumerate(goods_taxable_items):
            item = entry["item"]
            taxable_base_dec = entry["taxable_base_dec"]

            if is_gst and transport_dec > Decimal("0.00") and goods_subtotal_dec > Decimal("0.00"):
                if i == len(goods_taxable_items) - 1:
                    item_transport_dec = (transport_dec - allocated_transport).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
                else:
                    item_transport_dec = ((taxable_base_dec / goods_subtotal_dec) * transport_dec).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
                    allocated_transport += item_transport_dec
            else:
                item_transport_dec = Decimal("0.00")

            # Effective taxable amount for this item (including incidental transport share per GST composite supply rules)
            item_effective_taxable = (taxable_base_dec + item_transport_dec).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)

            if is_gst and item.gst_rate > 0:
                gst_pct = Decimal(str(item.gst_rate))
                if is_interstate:
                    cgst_dec = Decimal("0.00")
                    sgst_dec = Decimal("0.00")
                    igst_dec = (item_effective_taxable * (gst_pct / Decimal("100"))).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
                else:
                    half_rate = gst_pct / Decimal("2")
                    cgst_dec = (item_effective_taxable * (half_rate / Decimal("100"))).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
                    sgst_dec = (item_effective_taxable * (half_rate / Decimal("100"))).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
                    igst_dec = Decimal("0.00")
            else:
                cgst_dec = Decimal("0.00")
                sgst_dec = Decimal("0.00")
                igst_dec = Decimal("0.00")

            item_total_dec = (taxable_base_dec + item_transport_dec + cgst_dec + sgst_dec + igst_dec).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
            total_cgst_dec += cgst_dec
            total_sgst_dec += sgst_dec
            total_igst_dec += igst_dec

            inv_item = InvoiceItem(
                product_id=item.product_id,
                product_code=item.product_code,
                product_name=item.product_name,
                unit=item.unit,
                quantity=entry["quantity"],
                unit_price=entry["unit_price"],
                gst_rate=item.gst_rate if is_gst else 0.0,
                taxable_amount=_f2(taxable_base_dec),
                cgst_amount=_f2(cgst_dec),
                sgst_amount=_f2(sgst_dec),
                igst_amount=_f2(igst_dec),
                total_amount=_f2(item_total_dec),
            )
            invoice_items_models.append(inv_item)

        subtotal = _f2(goods_subtotal_dec)
        total_cgst = _f2(total_cgst_dec)
        total_sgst = _f2(total_sgst_dec)
        total_igst = _f2(total_igst_dec)
        total_tax_dec = (total_cgst_dec + total_sgst_dec + total_igst_dec).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP) if is_gst else Decimal("0.00")
        total_tax = _f2(total_tax_dec)
        raw_total_dec = (goods_subtotal_dec + transport_dec + total_tax_dec).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
        if getattr(invoice_in, "auto_round_off", False):
            final_total = float(raw_total_dec.quantize(Decimal("1"), rounding=ROUND_HALF_UP))
        else:
            final_total = _f2(raw_total_dec)
        amount_in_words = number_to_words_indian(final_total)

        # 4. Construct Invoice instance
        terms = invoice_in.notes_terms if invoice_in.notes_terms else settings.default_terms

        invoice = Invoice(
            owner_id=owner_id,
            invoice_number=invoice_number,
            invoice_date=datetime.now(timezone.utc),
            payment_mode=invoice_in.payment_mode or "Cash",
            customer_name=(invoice_in.customer_name or "").strip(),
            customer_address=(invoice_in.customer_address or "").strip(),
            customer_phone=(invoice_in.customer_phone or "").strip(),
            customer_gstin=(invoice_in.customer_gstin or "").strip(),
            state=(invoice_in.state or settings.state or "Tamilnadu").strip(),
            state_code=(invoice_in.state_code or settings.state_code or "33").strip(),
            is_gst_bill=is_gst,
            discount_amount=discount_amount,
            transport_charges=transport,
            subtotal=subtotal,
            cgst_amount=round(total_cgst, 2),
            sgst_amount=round(total_sgst, 2),
            igst_amount=round(total_igst, 2),
            total_tax=total_tax,
            total_amount=final_total,
            total_amount_words=amount_in_words,
            terms_and_conditions=terms,
            client_uuid=invoice_in.client_uuid,
            device_id=invoice_in.device_id,
        )
        db.add(invoice)
        db.flush()  # assign invoice.id

        # 5. Attach items and deduct stock
        for item_model in invoice_items_models:
            item_model.invoice_id = invoice.id
            db.add(item_model)

            # Deduct stock if linked to a product (clamped to 0.0 minimum - physical stock cannot be negative)
            if item_model.product_id and item_model.product_id in product_cache:
                prod = product_cache[item_model.product_id]
                prod.stock_quantity = max(0.0, round(prod.stock_quantity - item_model.quantity, 2))
                movement_type = "SALE_OFFLINE" if allow_negative_stock else "SALE"
                record_movement(
                    db=db,
                    product_id=prod.id,
                    movement_type=movement_type,
                    quantity=-item_model.quantity,
                    balance_after=prod.stock_quantity,
                    invoice_id=invoice.id,
                    notes=f"Sold via Invoice {invoice.invoice_number} ({movement_type})",
                    owner_id=owner_id,
                )

        db.commit()
        db.refresh(invoice)
        return invoice

    except HTTPException:
        db.rollback()
        raise
    except Exception as e:
        db.rollback()
        raise HTTPException(status_code=500, detail=f"Failed to create invoice: {str(e)}")
