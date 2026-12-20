"""driver_profiles.hospital_id — searchable hospital picker persistence

Drivers pick their destination hospital by id (registry row) from the
app; the id is stored alongside the canonical name snapshot so routing
resolves by id instead of fragile free-text name matching.

Revision ID: profile_hospital_0017
Revises: rls_enable_0016
Create Date: 2026-12-19
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "profile_hospital_0017"
down_revision: str | None = "rls_enable_0016"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "driver_profiles",
        sa.Column("hospital_id", sa.Uuid(), nullable=True),
    )
    op.create_foreign_key(
        "fk_driver_profiles_hospital_id",
        "driver_profiles",
        "hospitals",
        ["hospital_id"],
        ["id"],
        ondelete="SET NULL",
    )
    op.create_index(
        "ix_driver_profiles_hospital_id", "driver_profiles", ["hospital_id"]
    )


def downgrade() -> None:
    op.drop_index("ix_driver_profiles_hospital_id", table_name="driver_profiles")
    op.drop_constraint(
        "fk_driver_profiles_hospital_id", "driver_profiles", type_="foreignkey"
    )
    op.drop_column("driver_profiles", "hospital_id")
