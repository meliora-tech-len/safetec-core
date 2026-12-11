"""Subcontractor costing "Sent" flag — shared period + lock helpers.

A truck's costing for a period can be marked SENT (truck_costing_sent). Two
rules flow from that flag:

1. Roll-forward: an expense contribution whose natural costing period was
   already sent when the expense was CAPTURED (created_at after sent_at)
   moves forward into the next unsent month's costing, so the statement the
   subcontractor received never changes retroactively. This is the office's
   rule (SAF-36): once a month is locked and sent, anything added afterwards
   falls on the next month. To keep a late expense on a sent month anyway,
   pin it there with the invoice's costing-period override.
   ROLL_FORWARD_LAST_PERIOD can switch the roll off for later periods
   (late contributions then stay in their natural month, flagged
   captured_after_sent); by default it applies to every period.
2. Lock: an invoice that sits ON a sent costing (captured before the send)
   may no longer be amended, archived or deleted. A late capture is not part
   of what went out, so it stays editable.
"""
import os
from datetime import timezone
from decimal import Decimal
from typing import Optional

from fastapi import HTTPException
from sqlalchemy import extract, func
from sqlalchemy.orm import Session, selectinload

from app.models.models import (
    BusinessEntity, DieselFillUp, PaymentTermType, Subcontractor, SupplierInvoice,
    Truck, TruckCostingIncome, TruckCostingNote, TruckCostingSent, TruckLoad,
)

# Safety bound on the roll-forward walk (a chain this long cannot occur in
# practice — it would need every one of these consecutive months sent before
# the expense was captured).
_MAX_ROLL_MONTHS = 24

# Last costing period (year, month) the sent roll-forward applies to. The
# default (9999-12) rolls every period forward, which is the office's rule
# (SAF-36). Overridable without a deploy via COSTING_ROLL_FORWARD_LAST_PERIOD
# ("YYYY-MM"): e.g. "2026-07" keeps late expenses from Aug 2026 on in their own
# month, flagged AFTER SEND (the SAF-13 behaviour).
def _roll_forward_last_period() -> tuple:
    raw = (os.getenv("COSTING_ROLL_FORWARD_LAST_PERIOD") or "").strip()
    if raw:
        try:
            y, m = raw.split("-")
            return (int(y), int(m))
        except ValueError:
            pass
    return (9999, 12)


ROLL_FORWARD_LAST_PERIOD = _roll_forward_last_period()


def period_add(year: int, month: int, delta: int):
    """Shift a (year, month) pair by `delta` whole months."""
    idx = year * 12 + (month - 1) + delta
    return idx // 12, idx % 12 + 1


MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun",
               "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]


def fmt_period(period: tuple) -> str:
    return f"{MONTH_NAMES[period[1] - 1]} {period[0]}"


def costing_start(truck: Truck) -> Optional[tuple]:
    """The truck's first subcontractor-costing month (SAF-40), or None when it
    has no start month and so belongs on every month's costing."""
    y, m = truck.costing_start_year, truck.costing_start_month
    if y and m:
        return (y, m)
    return None


def truck_on_costing(truck: Truck, year: int, month: int) -> bool:
    """Does this truck belong on the subcontractor costing for (year, month)?
    Months before its costing start leave it off entirely — no row, no fixed
    monthly admin fee, nothing in the totals."""
    start = costing_start(truck)
    return start is None or (year, month) >= start


def _fillup_natural_period(f: DieselFillUp) -> tuple:
    """A fill-up's natural costing (year, month), as the costing buckets it:
    a costing override on its supplier invoice wins; otherwise the statement
    period (slip date when unlinked), one month earlier for cash suppliers."""
    si = f.supplier_invoice
    override = costing_override_period(si)
    if override is not None:
        return override
    y = si.statement_year if (si and si.statement_year) else f.fillup_date.year
    m = si.statement_month if (si and si.statement_month) else f.fillup_date.month
    if f.supplier and f.supplier.payment_term == PaymentTermType.current:
        return period_add(y, m, -1)
    return (y, m)


def earliest_costing_period(db: Session, truck_id: int) -> Optional[tuple]:
    """The earliest costing (year, month) in which this truck has its own
    activity: a truck load, a diesel fill-up, a manual costing income line or a
    manual net-payable override. A costing start later than this would hide
    that activity from the costing, so the start month may not pass it.

    Periods follow the costing's own rules: loads by statement period (else
    load date); fill-ups by their natural period (costing override, else the
    statement period, one month earlier for cash/current suppliers). The sent
    roll-forward only ever moves later, so the natural period is the earliest.
    Supplier invoices are matched by registration at costing time and are not
    checked here."""
    found = []

    load_y = func.coalesce(TruckLoad.statement_year, extract("year", TruckLoad.load_date))
    load_m = func.coalesce(TruckLoad.statement_month, extract("month", TruckLoad.load_date))
    first_load = (
        db.query(func.min(load_y * 12 + load_m - 1))
        .filter(TruckLoad.truck_id == truck_id, TruckLoad.is_archived == False)  # noqa: E712
        .scalar()
    )
    if first_load is not None:
        found.append(divmod(int(first_load), 12))

    fillups = (
        db.query(DieselFillUp)
        .options(selectinload(DieselFillUp.supplier), selectinload(DieselFillUp.supplier_invoice))
        .filter(DieselFillUp.truck_id == truck_id, DieselFillUp.is_archived == False)  # noqa: E712
        .all()
    )
    found.extend((y, m - 1) for (y, m) in map(_fillup_natural_period, fillups))

    for model, extra in (
        (TruckCostingIncome, None),
        (TruckCostingNote, TruckCostingNote.net_payable_override.isnot(None)),
    ):
        q = db.query(func.min(model.year * 12 + model.month - 1)).filter(model.truck_id == truck_id)
        if extra is not None:
            q = q.filter(extra)
        first = q.scalar()
        if first is not None:
            found.append(divmod(int(first), 12))

    if not found:
        return None
    y, m0 = min(found)
    return (int(y), int(m0) + 1)


def _dt_lte(a, b) -> bool:
    """Compare two datetimes that may differ in tz-awareness (SQLite stores
    naive, Postgres aware) — a naive value is read as UTC."""
    if a.tzinfo is None and b.tzinfo is not None:
        a = a.replace(tzinfo=timezone.utc)
    elif b.tzinfo is None and a.tzinfo is not None:
        b = b.replace(tzinfo=timezone.utc)
    return a <= b


def build_sent_map(db: Session, truck_ids) -> dict:
    """{(truck_id, year, month): sent_at} for every sent costing period of the
    given trucks."""
    ids = list(truck_ids)
    if not ids:
        return {}
    return {
        (s.truck_id, s.year, s.month): s.sent_at
        for s in db.query(TruckCostingSent).filter(TruckCostingSent.truck_id.in_(ids)).all()
    }


def roll_past_sent(period: tuple, truck_id: int, created_at, sent_map: dict) -> tuple:
    """Effective costing period for one truck's share of an expense: starting
    from the natural period, step forward past every period that was already
    SENT when the expense was captured. Stops at the first period that is
    unsent, or that was sent only after the capture (the expense was part of
    what went out). Periods after ROLL_FORWARD_LAST_PERIOD never roll — see
    the module docstring."""
    if period > ROLL_FORWARD_LAST_PERIOD:
        return period
    for _ in range(_MAX_ROLL_MONTHS):
        sent_at = sent_map.get((truck_id, period[0], period[1]))
        if sent_at is None or created_at is None or _dt_lte(created_at, sent_at):
            return period
        period = period_add(period[0], period[1], 1)
    return period


def captured_after_sent(period: tuple, truck_id: int, created_at, sent_map: dict) -> bool:
    """True when this truck's costing for `period` had already been marked sent
    when the expense was captured — i.e. the subcontractor's copy does not
    include it and the costing should be re-sent."""
    sent_at = sent_map.get((truck_id, period[0], period[1]))
    if sent_at is None or created_at is None:
        return False
    return not _dt_lte(created_at, sent_at)


def costing_override_period(inv) -> Optional[tuple]:
    """Manual "Manage → Move" costing override, or None. When set, the invoice
    costs in exactly this (year, month) — bypassing both the cash-supplier shift
    and the sent-costing roll-forward."""
    if inv is None:
        return None
    y = getattr(inv, "costing_period_year", None)
    m = getattr(inv, "costing_period_month", None)
    if y and m:
        return (y, m)
    return None


def natural_invoice_period(inv: SupplierInvoice, is_safetec: bool) -> Optional[tuple]:
    """The costing (year, month) a supplier invoice naturally belongs to:
    a manual costing override wins outright; otherwise 30-day suppliers and
    custom (no-supplier) expenses cost in their statement period, while
    cash/current suppliers cost one month BEFORE their statement period (a June
    cash invoice belongs to May's costing). Safetec ignores the cash-vs-30-day
    timing rule entirely."""
    override = costing_override_period(inv)
    if override is not None:
        return override
    if inv.statement_year is None or inv.statement_month is None:
        return None
    stmt = (inv.statement_year, inv.statement_month)
    if is_safetec or inv.supplier_id is None:
        return stmt
    if inv.supplier and inv.supplier.payment_term == PaymentTermType.current:
        return period_add(stmt[0], stmt[1], -1)
    return stmt


def _norm_reg(reg) -> str:
    return (reg or "").replace(" ", "").strip().upper()


def truck_regs(truck: Truck) -> set:
    """Every registration this truck is known by: the real plate plus any
    temp/old plate, so invoices captured under either stay with the truck
    after a registration change."""
    return {r for r in (_norm_reg(truck.registration), _norm_reg(truck.temp_registration)) if r}


def _fuel_key(reg, litres, amount):
    """Identity of one fuel transaction: truck + litres + rand value, rounded so
    a float round-trip through the database cannot break the match."""
    return (
        _norm_reg(reg),
        Decimal(str(litres or 0)).quantize(Decimal("0.001")),
        Decimal(str(amount or 0)).quantize(Decimal("0.01")),
    )


def fuelled_lines_by_invoice(db: Session, invoice_ids) -> dict:
    """Which invoice lines are already costed as fuel, keyed by invoice id.

    A fill-up is created from its statement line and carries the same truck,
    litres and amount, so that triple identifies the line it came from. Used to
    keep fuel out of the supplier-invoice side of a costing: without it a fuel
    line captured WITHOUT a slip number is counted twice — once in the diesel
    section via its fill-up, and again as an ordinary invoice expense.
    """
    from app.models.models import DieselFillUp  # local: avoids an import cycle

    ids = list(invoice_ids)
    if not ids:
        return {}
    rows = (
        db.query(
            DieselFillUp.supplier_invoice_id,
            Truck.registration,
            DieselFillUp.litres,
            DieselFillUp.amount,
        )
        .join(Truck, Truck.id == DieselFillUp.truck_id)
        .filter(
            DieselFillUp.supplier_invoice_id.in_(ids),
            DieselFillUp.is_archived == False,  # noqa: E712 — SQL boolean
        )
        .all()
    )
    out = {}
    for inv_id, reg, litres, amount in rows:
        out.setdefault(inv_id, set()).add(_fuel_key(reg, litres, amount))
    return out


def truck_invoice_contribution(inv: SupplierInvoice, regs: set, fuelled: set = None):
    """How much of a non-diesel supplier invoice is attributable to one truck,
    split into a non-VAT (excl) and a VAT (incl) bucket.

    Returns (matched, excl_nonvat, incl_vat). `matched` is True when the invoice
    names this truck — a zero-amount record (e.g. a no-charge tyre jobcard)
    still pulls through so the invoice and its note show on the costing. The
    caller sums both buckets into the truck's expenses; the split only drives
    the Excl-VAT vs Incl-VAT columns.

    - Matching is against ALL the truck's known regs (real + temp plate).
    - Multi-line / split invoices whose sub-lines carry a per-line vehicle reg
      (stored in ``unit``) are matched per sub-line, and each line is bucketed by
      its OWN VAT status (a line is zero-rated when incl == excl), so a single
      invoice can now mix VAT and non-VAT lines.
    - Single-line invoices (and legacy multi-line invoices with no per-line reg)
      fall back to the main-line ``vehicle_reg`` and the invoice-level VAT flag.

    Diesel-supplier invoices are included so that their NON-fuel lines (parking,
    maintenance) still cost against the truck. Their fuel lines are already
    costed via the truck's DieselFillUp rows and are skipped here to avoid
    double-counting; a diesel single-line invoice is fuel by nature, so it
    contributes nothing on this path.

    A fuel line is recognised two ways: it carries a slip, or ``fuelled`` says a
    fill-up with its truck, litres and amount exists on this invoice. The slip
    alone is not enough — a statement typed in without slip numbers has fuel
    lines that look exactly like a parking charge, and counting those here is
    what billed the fuel to the costing twice. Pass ``fuelled`` from
    ``fuelled_lines_by_invoice``; omitting it keeps the slip-only behaviour.
    """
    D0 = Decimal("0")
    if not regs:
        return False, D0, D0
    is_diesel = bool(inv.supplier and inv.supplier.is_diesel_supplier)

    if inv.is_multi_line and inv.line_items:
        has_line_reg = any((li.unit or "").strip() for li in inv.line_items)
        if has_line_reg:
            excl_nonvat, incl_vat = D0, D0
            matched = False
            for li in inv.line_items:
                if _norm_reg(li.unit) not in regs:
                    continue
                # Fuel on a diesel statement is costed via its DieselFillUp, not
                # here. A slip marks it; so does a fill-up on this invoice with
                # the same truck, litres and amount — which is how a statement
                # captured without slip numbers is recognised.
                if is_diesel and (
                    (li.item_code or "").strip()
                    or (fuelled and _fuel_key(li.unit, li.quantity, li.amount_excl_vat) in fuelled)
                ):
                    continue
                e = Decimal(str(li.amount_excl_vat or 0))
                i = Decimal(str(li.amount_incl_vat or 0))
                matched = True
                if i > e:          # line carries VAT
                    incl_vat += i
                else:              # zero-rated / non-VAT line (incl == excl)
                    excl_nonvat += e
            return matched, excl_nonvat, incl_vat

    if is_diesel:
        # Single-line / legacy diesel invoice: fuel, already costed via fill-ups.
        return False, D0, D0

    if _norm_reg(inv.vehicle_reg) in regs:
        amt = Decimal(str(inv.amount))
        if inv.vat_applicable:
            return True, D0, amt
        return True, amt, D0
    return False, D0, D0


def invoice_costing_targets(db: Session, inv: SupplierInvoice) -> list:
    """Value-verification targets for every costing row this invoice shows on:
    one `costing:{sub}:{YYYY-MM}:truck:{id}:invoice:{id}:amount` key per truck
    the invoice contributes to, in that truck's effective costing period — the
    same key the costing UI binds its per-invoice verification tick to."""
    trucks = (
        db.query(Truck)
        .join(Subcontractor, Subcontractor.id == Truck.subcontractor_id)
        .filter(Subcontractor.entity_id == inv.entity_id)
        .all()
    )
    fuelled = fuelled_lines_by_invoice(db, [inv.id]).get(inv.id)
    matched = [t for t in trucks if truck_invoice_contribution(inv, truck_regs(t), fuelled)[0]]
    if not matched:
        return []

    entity = db.query(BusinessEntity).filter(BusinessEntity.id == inv.entity_id).first()
    is_safetec = bool(entity and (entity.code or "").upper() == "SFT")
    natural = natural_invoice_period(inv, is_safetec)
    if natural is None:
        return []

    sent_map = build_sent_map(db, [t.id for t in matched])
    pinned = inv.is_fixed_expense or costing_override_period(inv) is not None
    targets = []
    for t in matched:
        eff = natural if pinned else roll_past_sent(natural, t.id, inv.created_at, sent_map)
        targets.append(
            f"costing:{t.subcontractor_id}:{eff[0]}-{eff[1]:02d}:truck:{t.id}:invoice:{inv.id}:amount"
        )
    return targets


def _profit_sheet_matches(inv: SupplierInvoice, regs: set) -> bool:
    """Does this invoice show on a truck's Profit Sheet tab? Mirrors the matching
    in `invoices_by_vehicle_regs._amount_for_regs` (the tab's data source):
    multi-line/split invoices with per-line regs match on any sub-line reg,
    everything else on the main-line reg. Unlike costing, diesel statements DO
    show (grouped under the tab's Diesel row), so no fuel-line skip here."""
    if not regs:
        return False
    items = inv.line_items or []
    if inv.is_multi_line and items and any((li.unit or "").strip() for li in items):
        return any(_norm_reg(li.unit) in regs for li in items)
    touched = {_norm_reg(inv.vehicle_reg)} | {_norm_reg(li.unit) for li in items}
    touched.discard("")
    return bool(touched & regs)


def invoice_profit_targets(db: Session, inv: SupplierInvoice) -> list:
    """Value-verification targets for every Profit Sheet row this invoice shows
    on: one `profit:{truckId}:{YYYY-MM}:invoice:{id}` key per Safetec-owned truck
    the invoice names, in the month the tab lists it — the same key the truck's
    Profit Sheet tab binds its per-invoice verification tick to.

    Only Safetec trucks have a Profit Sheet tab, and the tab fetches by reg
    without an entity filter, so trucks are matched across the SFT fleet
    regardless of the invoice's own entity. Period rules mirror
    `invoices_by_vehicle_regs._in_period`: Safetec timing (no cash shift), fixed
    expenses pinned to their month, everything else rolled past sent costings."""
    sft_ids = [
        e.id for e in db.query(BusinessEntity).filter(func.upper(BusinessEntity.code) == "SFT").all()
    ]
    if not sft_ids:
        return []
    trucks = db.query(Truck).filter(Truck.entity_id.in_(sft_ids)).all()
    matched = [t for t in trucks if _profit_sheet_matches(inv, truck_regs(t))]
    if not matched:
        return []

    natural = natural_invoice_period(inv, True)
    if natural is None:
        return []

    sent_map = build_sent_map(db, [t.id for t in matched])
    targets = []
    for t in matched:
        eff = natural if inv.is_fixed_expense else roll_past_sent(natural, t.id, inv.created_at, sent_map)
        targets.append(f"profit:{t.id}:{eff[0]}-{eff[1]:02d}:invoice:{inv.id}")
    return targets


def invoice_sheet_targets(db: Session, inv: SupplierInvoice) -> list:
    """Every sheet row this invoice appears on — subcontractor costing rows AND
    Safetec Profit Sheet rows — as value-verification targets. This is the set
    a supplier invoice's final lock writes through to."""
    return invoice_costing_targets(db, inv) + invoice_profit_targets(db, inv)


def invoice_sent_lock_message(db: Session, inv: SupplierInvoice,
                              extra_reg: str | None = None) -> Optional[str]:
    """If this invoice contributes to a truck costing period that has been
    marked Sent, return a human-readable lock message; else None. `extra_reg`
    lets a line-item add/edit include the incoming reg before it is saved."""
    regs = set()
    if inv.is_multi_line and inv.line_items:
        for li in inv.line_items:
            r = _norm_reg(li.unit)
            if r:
                regs.add(r)
    for r in (_norm_reg(inv.vehicle_reg), _norm_reg(extra_reg)):
        if r:
            regs.add(r)
    if not regs:
        return None

    trucks = (
        db.query(Truck)
        .join(Subcontractor, Subcontractor.id == Truck.subcontractor_id)
        .filter(Subcontractor.entity_id == inv.entity_id)
        .all()
    )
    matched = [
        t for t in trucks
        if regs & {x for x in (_norm_reg(t.registration), _norm_reg(t.temp_registration)) if x}
    ]
    if not matched:
        return None

    entity = db.query(BusinessEntity).filter(BusinessEntity.id == inv.entity_id).first()
    is_safetec = bool(entity and (entity.code or "").upper() == "SFT")
    natural = natural_invoice_period(inv, is_safetec)
    if natural is None:
        return None

    sent_map = build_sent_map(db, [t.id for t in matched])
    if not sent_map:
        return None

    pinned = inv.is_fixed_expense or costing_override_period(inv) is not None
    for t in matched:
        # Fixed general expenses are per-month clones pinned to their period, and
        # a manual costing override pins the month outright; everything else may
        # have rolled forward past sent months.
        eff = natural if pinned else roll_past_sent(natural, t.id, inv.created_at, sent_map)
        if (t.id, eff[0], eff[1]) in sent_map:
            # Captured after the send → not part of what the subcontractor
            # received, so it may still be corrected (the costing gets re-sent).
            if captured_after_sent(eff, t.id, inv.created_at, sent_map):
                continue
            return (
                f"This expense is part of the {eff[1]:02d}/{eff[0]} costing for {t.registration}, "
                "which has been sent to the subcontractor and is locked. "
                "It must be un-sent before this can change."
            )
    return None


def ensure_not_on_sent_costing(db: Session, inv: SupplierInvoice,
                               updates: dict | None = None,
                               allowed_fields: set | None = None,
                               extra_reg: str | None = None):
    """Raise 403 when the invoice sits on a sent (locked) costing. Pass
    `updates` + `allowed_fields` to let pure workflow-status changes (marking
    paid, notes) through on locked records — mirrors ensure_not_locked."""
    if updates is not None and allowed_fields is not None and set(updates) <= allowed_fields:
        return
    msg = invoice_sent_lock_message(db, inv, extra_reg=extra_reg)
    if msg:
        raise HTTPException(status_code=403, detail=msg)
