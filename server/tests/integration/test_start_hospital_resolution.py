"""Start-emergency hospital resolution (UI-fix plan §2).

The session must snapshot a canonical destination hospital even when the
client sends nothing: picked hospital_id > normalized name match >
ambulance's predefined hospital. Previously the client-sent free-text
string (often empty) was stored verbatim, producing "Unnamed hospital"
history rows and no route.
"""

import uuid

import pytest
from sqlalchemy import select

from app.models.emergency import EmergencySession
from tests.integration.conftest import make_hospital


async def _make_ambulance(client, admin, driver, hospital_id, vehicle_no="KA01-HR-0001"):
    r = await client.post(
        "/api/v1/ambulances",
        json={
            "vehicle_no": vehicle_no,
            "driver_id": str(driver["user"].id),
            "hospital_id": hospital_id,
        },
        headers=admin["headers"],
    )
    assert r.status_code == 200, r.text
    return r.json()["data"]


async def _session_row(db_factory, session_id: str) -> EmergencySession:
    async with db_factory() as db:
        return (
            await db.execute(
                select(EmergencySession).where(
                    EmergencySession.id == uuid.UUID(session_id)
                )
            )
        ).scalar_one()


async def _start(client, driver, ambulance: dict, **extra):
    body = {"ambulance_id": ambulance["id"], **extra}
    return await client.post(
        "/api/v1/emergencies/start", json=body, headers=driver["headers"]
    )


@pytest.mark.asyncio
async def test_start_snapshots_assigned_hospital_when_client_sends_none(
    client, admin, driver, db_factory
):
    assigned = await make_hospital(client, admin, "Assigned General Hospital")
    amb = await _make_ambulance(client, admin, driver, assigned["id"])
    r = await _start(client, driver, amb)
    assert r.status_code == 200, r.text
    s = await _session_row(db_factory, r.json()["data"]["session_id"])
    assert s.hospital == "Assigned General Hospital"
    assert str(s.owner_hospital_id) == assigned["id"]
    tr = await client.get(
        f"/api/v1/emergencies/{s.id}/tracking", headers=driver["headers"]
    )
    assert tr.status_code == 200, tr.text
    dest = tr.json()["data"]["destination"]
    assert dest["name"] == "Assigned General Hospital"
    assert dest["latitude"] == assigned["latitude"]


@pytest.mark.asyncio
async def test_start_picked_hospital_id_overrides_assigned(
    client, admin, driver, db_factory
):
    assigned = await make_hospital(client, admin, "Assigned General Hospital")
    picked = await make_hospital(client, admin, "Rainbow Children's Hospital")
    amb = await _make_ambulance(client, admin, driver, assigned["id"])
    r = await _start(client, driver, amb, hospital_id=picked["id"])
    assert r.status_code == 200, r.text
    s = await _session_row(db_factory, r.json()["data"]["session_id"])
    assert s.hospital == "Rainbow Children's Hospital"
    assert str(s.owner_hospital_id) == picked["id"]


@pytest.mark.asyncio
async def test_start_name_match_is_normalized(client, admin, driver, db_factory):
    await make_hospital(client, admin, "Rainbow Hospital")
    amb = await _make_ambulance(client, admin, driver, None, vehicle_no="KA01-HR-0002")
    r = await _start(client, driver, amb, hospital="  rainbow hospital ")
    assert r.status_code == 200, r.text
    s = await _session_row(db_factory, r.json()["data"]["session_id"])
    assert s.hospital == "Rainbow Hospital"
    assert s.owner_hospital_id is not None


@pytest.mark.asyncio
async def test_start_unknown_hospital_id_is_404(client, admin, driver):
    assigned = await make_hospital(client, admin, "Assigned General Hospital")
    amb = await _make_ambulance(client, admin, driver, assigned["id"])
    r = await _start(client, driver, amb, hospital_id=str(uuid.uuid4()))
    assert r.status_code == 404, r.text


@pytest.mark.asyncio
async def test_profile_patch_typed_name_with_null_id_resolves_canonical(
    client, admin, driver
):
    """Free-text hospital edit (id cleared by the client tri-state) must
    resolve by normalized name on the server — never silently revert."""
    rainbow = await make_hospital(client, admin, "Rainbow Hospital")
    r = await client.patch(
        "/api/v1/auth/profile",
        json={
            "name": "",
            "phone": "",
            "region": "",
            "hospital": "  rainbow hospital ",
            "hospital_id": None,
            "control_center": "",
        },
        headers=driver["headers"],
    )
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    assert data["hospital"] == "Rainbow Hospital"
    assert data["hospital_id"] == rainbow["id"]
