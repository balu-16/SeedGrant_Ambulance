"""enable RLS on all public tables (Supabase Security Advisor)

The backend talks to Postgres directly (table owner) and never serves
anon/authenticated PostgREST traffic, so enabling RLS with no permissive
policies denies the anon and authenticated roles by default while leaving
owner/service-role access untouched (no FORCE ROW LEVEL SECURITY). This
clears the Security Advisor "RLS Disabled in Public" errors that appear
whenever a Supabase project's tables are exposed through PostgREST with
RLS off.

Revision ID: rls_enable_0016
Revises: ec2441ad8d81
Create Date: 2026-12-18
"""
from typing import Sequence, Union

from alembic import op

# revision identifiers, used by Alembic.
revision: str = "rls_enable_0016"
down_revision: Union[str, None] = "ec2441ad8d81"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    if op.get_bind().dialect.name != "postgresql":
        return  # RLS is PostgreSQL-only; non-Postgres harnesses skip.
    op.execute(
        """
        DO $$
        DECLARE t record;
        BEGIN
            FOR t IN
                SELECT tablename FROM pg_tables
                WHERE schemaname = 'public'
            LOOP
                EXECUTE format(
                    'ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t.tablename
                );
            END LOOP;
        END $$;
        """
    )


def downgrade() -> None:
    if op.get_bind().dialect.name != "postgresql":
        return  # RLS is PostgreSQL-only; non-Postgres harnesses skip.
    op.execute(
        """
        DO $$
        DECLARE t record;
        BEGIN
            FOR t IN
                SELECT tablename FROM pg_tables
                WHERE schemaname = 'public'
            LOOP
                EXECUTE format(
                    'ALTER TABLE public.%I DISABLE ROW LEVEL SECURITY', t.tablename
                );
            END LOOP;
        END $$;
        """
    )
