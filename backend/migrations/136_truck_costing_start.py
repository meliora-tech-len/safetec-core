"""Migration 136: first costing month per truck (SAF-40).

A subcontractor truck was on every month's costing from the day it was linked,
so a new truck showed up in months before it started working and took the
fixed monthly admin fee off those months' totals. costing_start_year/month mark
the first month the truck belongs on the subcontractor costing; earlier months
leave it off. Both NULL keeps the old behaviour (every month), so existing
trucks are unaffected until someone sets a start month.

Idempotent (ADD COLUMN IF NOT EXISTS); PostgreSQL (prod). Run it BEFORE the
code that reads the columns is deployed. SQLite dev gets the columns from
main.py's Base.metadata.create_all on a fresh database.
"""
from sqlalchemy import text


def upgrade(conn):
    conn.execute(text("ALTER TABLE trucks ADD COLUMN IF NOT EXISTS costing_start_year INTEGER"))
    conn.execute(text("ALTER TABLE trucks ADD COLUMN IF NOT EXISTS costing_start_month INTEGER"))
    conn.commit()
    print("  added trucks.costing_start_year / costing_start_month")
