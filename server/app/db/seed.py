"""Seed demo data: Benz Circle Vijayawada + approaches + device + driver + ambulance.

M8 gating: this module plants KNOWN demo passwords, so it refuses to run
against a real database unless the operator opts in explicitly, one of:
- SEED_ALLOW_KNOWN_PASSWORDS=1 (or DEMO_MODE=1): use the known demo
  passwords below (local/demo databases only — never production), or
- SEED_ADMIN_PASSWORD / SEED_DRIVER_PASSWORD / SEED_HOSPITAL_PASSWORD /
  SEED_POLICE_PASSWORD env vars: use those (any role without env password
  falls back to the known demo password ONLY under the opt-in above).

With neither, seed() raises SystemExit before touching the DB — no more
known `Admin123!` admin silently planted on any database.

The seeded dataset is coherent for a gated demo: hospital + hospital user,
police user assigned to the junction, driver + profile, and an ambulance
owned by BOTH the demo driver and the demo hospital (never NULL-owner).
"""

import asyncio
import os
import secrets

from sqlalchemy import select

import app.models  # noqa: F401
from app.core.dependencies import hash_api_key
from app.core.security import hash_password
from app.db.session import get_session_factory
from app.models.device import Device
from app.models.hospital import Hospital
from app.models.junction import Approach, Junction, PoliceAssignment
from app.models.profile import DriverProfile
from app.models.user import Ambulance, User
from app.utils.geo import offset_point

BENZ_LAT, BENZ_LON = 16.5058, 80.6520
HOSPITAL_NAME = "Benz Circle Hospital"

# Known demo passwords — only ever used behind the explicit gate above.
_KNOWN = {
    "admin": ("admin@demo.io", "Admin123!"),
    "driver": ("driver@demo.io", "Demo123!"),
    "hospital": ("hospital@demo.io", "Hospital123!"),
    "police": ("police@demo.io", "Police123!"),
}
_ENV_KEYS = {
    "admin": "SEED_ADMIN_PASSWORD",
    "driver": "SEED_DRIVER_PASSWORD",
    "hospital": "SEED_HOSPITAL_PASSWORD",
    "police": "SEED_POLICE_PASSWORD",
}


def _truthy(value: str) -> bool:
    return value.strip().lower() in ("1", "true", "yes")


def seed_passwords() -> dict[str, tuple[str, str]]:
    """Resolve {role: (email, password)} or raise ValueError (the gate).

    Env-provided passwords always win. Known demo passwords are only
    included when SEED_ALLOW_KNOWN_PASSWORDS=1 or DEMO_MODE=1.
    """
    allow_known = _truthy(os.environ.get("SEED_ALLOW_KNOWN_PASSWORDS", "")) or _truthy(
        os.environ.get("DEMO_MODE", "")
    )
    out: dict[str, tuple[str, str]] = {}
    missing: list[str] = []
    for role, (email, known) in _KNOWN.items():
        env_pw = os.environ.get(_ENV_KEYS[role], "").strip()
        if env_pw:
            out[role] = (email, env_pw)
        elif allow_known:
            out[role] = (email, known)
        else:
            missing.append(_ENV_KEYS[role])
    if missing:
        raise ValueError(
            "Refusing to seed known demo passwords without explicit opt-in. "
            "Set SEED_ALLOW_KNOWN_PASSWORDS=1 for a local/demo database, or "
            f"provide env passwords (missing: {', '.join(missing)}). "
            "Never seed demo credentials into a production database."
        )
    return out


async def seed():
    try:
        passwords = seed_passwords()
    except ValueError as e:
        raise SystemExit(str(e)) from None
    factory = get_session_factory()
    async with factory() as db:
        hospital = (
            await db.execute(select(Hospital).where(Hospital.name == HOSPITAL_NAME))
        ).scalar_one_or_none()
        if not hospital:
            hlat, hlon = offset_point(BENZ_LAT, BENZ_LON, 90, 1200)
            hospital = Hospital(
                name=HOSPITAL_NAME,
                address="Benz Circle, Vijayawada (demo seed)",
                latitude=hlat,
                longitude=hlon,
                phone="+918****4567",
            )
            db.add(hospital)
            await db.flush()

        j = (
            await db.execute(select(Junction).where(Junction.name == "Benz Circle, Vijayawada"))
        ).scalar_one_or_none()
        if not j:
            j = Junction(
                name="Benz Circle, Vijayawada",
                latitude=BENZ_LAT,
                longitude=BENZ_LON,
                radius_m=500.0,
            )
            db.add(j)
            await db.flush()
            windows = {
                "NORTH": (300, 60),
                "SOUTH": (120, 240),
                "EAST": (30, 150),
                "WEST": (210, 330),
            }
            entries = {
                "NORTH": (0, 150),
                "SOUTH": (180, 150),
                "EAST": (90, 150),
                "WEST": (270, 150),
            }
            for d, (lo, hi) in windows.items():
                b, dist = entries[d]
                elat, elon = offset_point(BENZ_LAT, BENZ_LON, b, dist)
                db.add(
                    Approach(
                        junction_id=j.id,
                        direction=d,
                        heading_min=lo,
                        heading_max=hi,
                        entry_lat=elat,
                        entry_lon=elon,
                    )
                )

        def _user(role: str) -> User:
            email, pw = passwords[role]
            return User(email=email, password_hash=hash_password(pw), role=role)

        async def _get(role: str) -> User:
            email = passwords[role][0]
            u = (await db.execute(select(User).where(User.email == email))).scalar_one_or_none()
            if not u:
                u = _user(role)
                if role == "hospital":
                    u.hospital_id = hospital.id
                db.add(u)
                await db.flush()
            return u

        driver = await _get("driver")
        admin = await _get("admin")  # noqa: F841 (created for its side effect)
        hospital_user = await _get("hospital")
        if hospital_user.hospital_id is None:
            hospital_user.hospital_id = hospital.id
        police = await _get("police")

        pa = (
            await db.execute(
                select(PoliceAssignment).where(
                    PoliceAssignment.user_id == police.id,
                    PoliceAssignment.junction_id == j.id,
                )
            )
        ).scalar_one_or_none()
        if pa is None:
            db.add(PoliceAssignment(user_id=police.id, junction_id=j.id))

        amb = (
            await db.execute(select(Ambulance).where(Ambulance.vehicle_no == "AP39-0001"))
        ).scalar_one_or_none()
        if not amb:
            amb = Ambulance(
                vehicle_no="AP39-0001", driver_id=driver.id, hospital_id=hospital.id
            )
            db.add(amb)
            await db.flush()
        else:
            # heal NULL-owner legacy rows from pre-M8 seeds
            if amb.driver_id is None:
                amb.driver_id = driver.id
            if amb.hospital_id is None:
                amb.hospital_id = hospital.id
        prof = (
            await db.execute(select(DriverProfile).where(DriverProfile.user_id == driver.id))
        ).scalar_one_or_none()
        if not prof:
            db.add(
                DriverProfile(
                    user_id=driver.id,
                    name="Rohit Sharma",
                    phone="+91 90000 00124",
                    region="Benz Circle, Vijayawada",
                    hospital=HOSPITAL_NAME,
                    control_center="Vijayawada Traffic Control",
                )
            )
        dev = (
            await db.execute(select(Device).where(Device.junction_id == j.id))
        ).scalar_one_or_none()
        raw = None
        if not dev:
            raw = secrets.token_hex(24)
            dev = Device(junction_id=j.id, name="PI-BENZ-01", api_key_hash=hash_api_key(raw))
            db.add(dev)
        await db.commit()
        print(
            f"Seeded junction={j.id} ambulance={amb.id} driver={driver.email} "
            f"hospital={HOSPITAL_NAME} users=4 (admin/driver/hospital/police)"
        )
        if raw:
            print(f"DEVICE_API_KEY (save now, shown once)={raw}")


if __name__ == "__main__":
    asyncio.run(seed())
