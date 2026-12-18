/**
 * Hermetic mock of the SeedGrant backend for Playwright e2e (node --test-free).
 * Implements the exact subset of /api/v1 the driver app calls, with the same
 * {success, data} envelope and error shape as FastAPI. Starts empty: history
 * grows only from sessions started/stopped through the app.
 *
 * Run: node tests/mock-backend.mjs  (listens on MOCK_PORT or 8787)
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";

const PORT = Number(process.env.MOCK_PORT ?? 8787);

const USER = {
  id: "usr-driver-1",
  email: "driver001@example.com",
  password: "123456",
  role: "DRIVER",
};
const AMBULANCE = {
  id: "amb-1",
  vehicle_no: "KA 01 MJ 5511",
  driver_id: USER.id,
  on_duty: true,
  hospital: {
    id: "hos-1",
    name: "City General Hospital",
    address: "1 Rescue Road",
    latitude: 12.9805,
    longitude: 77.5946,
    phone: "+91 80000 00000",
  },
};
const HOSPITALS = [AMBULANCE.hospital].concat([
  { id: "hos-2", name: "St. Martha's", latitude: 12.975, longitude: 77.6 },
]);
const JUNCTIONS = [
  { id: "jct-1", name: "Trinity Circle", latitude: 12.972, longitude: 77.595 },
  { id: "jct-2", name: "Hosur Road Signal", latitude: 12.97, longitude: 77.6 },
];
const PROFILE = {
  name: "Ravi Kumar",
  phone: "+91 90000 00001",
  region: "Bengaluru",
  hospital: AMBULANCE.hospital.name,
  control_center: "Bengaluru Traffic Control",
};

let accessSeq = 0;
let refreshSeq = 0;
const sessions = new Map(); // session_id -> {status, hospital, started_at, ...}
const mapsStats = { directions: 0, style: 0, assets: 0, directionsBodies: [] };
const DIRECTIONS_FIXTURE = {
  polyline: [
    { latitude: 16.5058, longitude: 80.652 },
    { latitude: 16.514, longitude: 80.6422 },
    { latitude: 16.5193, longitude: 80.6305 },
  ],
  distance_m: 4500,
  duration_s: 720,
};
// Best-effort load of contract fixtures when present.
try {
  const dir = path.resolve(
    "/tmp/seedgrant-ola-contracts/directions-fixture.json",
  );
  if (fs.existsSync(dir)) {
    const f = JSON.parse(fs.readFileSync(dir, "utf8"));
    if (f?.data?.polyline) DIRECTIONS_FIXTURE.polyline = f.data.polyline;
    if (typeof f?.data?.distance_m === "number")
      DIRECTIONS_FIXTURE.distance_m = f.data.distance_m;
    if (typeof f?.data?.duration_s === "number")
      DIRECTIONS_FIXTURE.duration_s = f.data.duration_s;
  }
} catch {}
function makeStyle() {
  const base = {
    version: 8,
    name: "default-light-standard (mock)",
    sources: {
      ola: {
        type: "vector",
        url: "/api/v1/maps/assets/tiles/{z}/{x}/{y}.pbf",
        attribution: "© Ola Maps",
      },
    },
    glyphs: "/api/v1/maps/assets/fonts/{fontstack}/{range}.pbf",
    sprite: "/api/v1/maps/assets/styles/default-light-standard/sprite",
    layers: [
      {
        id: "background",
        type: "background",
        paint: { "background-color": "#f2f2f2" },
      },
      {
        id: "roads",
        type: "line",
        source: "ola",
        "source-layer": "roads",
        paint: { "line-color": "#ffffff", "line-width": 2 },
      },
    ],
  };
  try {
    const p = path.resolve("/tmp/seedgrant-ola-contracts/style-fixture.json");
    if (fs.existsSync(p)) {
      const raw = JSON.parse(fs.readFileSync(p, "utf8"));
      // Rewrite URLs to the SeedGrant relay paths per §4.
      if (raw.sources) {
        for (const k of Object.keys(raw.sources)) {
          if (
            typeof raw.sources[k].url === "string" &&
            raw.sources[k].url.startsWith("http")
          ) {
            raw.sources[k].url = "/api/v1/maps/assets/tiles/{z}/{x}/{y}.pbf";
          }
        }
      }
      if (typeof raw.glyphs === "string")
        raw.glyphs = "/api/v1/maps/assets/fonts/{fontstack}/{range}.pbf";
      if (typeof raw.sprite === "string")
        raw.sprite = "/api/v1/maps/assets/styles/default-light-standard/sprite";
      raw.name = raw.name ?? base.name;
      if (!raw.layers) raw.layers = base.layers;
      if (!raw.sources) raw.sources = base.sources;
      return raw;
    }
  } catch {}
  return base;
}
const STYLE_FIXTURE = makeStyle();
const ASSET_TOKEN = "mock-asset-token";
function isValidPoint(p) {
  return (
    p &&
    typeof p.latitude === "number" &&
    typeof p.longitude === "number" &&
    Number.isFinite(p.latitude) &&
    Number.isFinite(p.longitude) &&
    !(p.latitude === 0 && p.longitude === 0) &&
    Math.abs(p.latitude) <= 90 &&
    Math.abs(p.longitude) <= 180
  );
}

const ok = (data) => JSON.stringify({ success: true, data });
const fail = (status, code, message) => ({
  status,
  body: JSON.stringify({ success: false, error: { code, message } }),
});

function readBody(req) {
  return new Promise((resolve) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        resolve({});
      }
    });
  });
}

const server = http.createServer(async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader(
    "Access-Control-Allow-Methods",
    "GET,POST,PATCH,PUT,DELETE,OPTIONS",
  );
  res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
  if (req.method === "OPTIONS") {
    res.writeHead(204).end();
    return;
  }
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const path = url.pathname.replace(/^\/api\/v1/, "");
  if (path === "/healthz") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ success: true, data: { status: "ok" } }));
    return;
  }
  if (path === "/__test__/maps-stats") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ success: true, data: { ...mapsStats } }));
    return;
  }
  if (path === "/__test__/maps-reset" && req.method === "POST") {
    mapsStats.directions = 0;
    mapsStats.style = 0;
    mapsStats.assets = 0;
    mapsStats.directionsBodies = [];
    sessions.clear();
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ success: true, data: { ok: true } }));
    return;
  }
  const seg = path.split("/").filter(Boolean);
  const send = (status, body) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(body);
  };
  const body = await readBody(req);
  const auth = req.headers.authorization ?? "";

  // ---- auth ----
  if (path === "/auth/login" && req.method === "POST") {
    const email = String(body.email ?? "")
      .trim()
      .toLowerCase();
    if (email !== USER.email || body.password !== USER.password) {
      const f = fail(401, "UNAUTHORIZED", "Invalid credentials");
      send(f.status, f.body);
      return;
    }
    send(
      200,
      ok({
        access_token: `mock-access-${++accessSeq}`,
        refresh_token: `mock-refresh-${++refreshSeq}`,
        user: { id: USER.id, email: USER.email, role: USER.role },
      }),
    );
    return;
  }
  if (path === "/auth/refresh" && req.method === "POST") {
    send(
      200,
      ok({
        access_token: `mock-access-${++accessSeq}`,
        refresh_token: `mock-refresh-${++refreshSeq}`,
      }),
    );
    return;
  }
  if (path === "/auth/logout" && req.method === "POST") {
    send(200, ok({ logged_out: true }));
    return;
  }
  if (path === "/auth/me" && req.method === "GET") {
    if (!auth)
      return send(
        fail(401, "UNAUTHORIZED", "No token").status,
        fail(401, "UNAUTHORIZED", "No token").body,
      );
    send(200, ok({ id: USER.id, email: USER.email, role: USER.role }));
    return;
  }
  if (path === "/auth/change-password" && req.method === "POST") {
    send(200, ok({ changed: true }));
    return;
  }
  if (path === "/auth/profile") {
    if (req.method === "GET") {
      send(200, ok({ ...PROFILE }));
      return;
    }
    if (req.method === "PATCH") {
      Object.assign(PROFILE, body);
      send(200, ok({ ...PROFILE }));
      return;
    }
  }

  // ---- maps (Ola contracts) ----
  if (path === "/maps/directions" && req.method === "POST") {
    if (!auth || !auth.startsWith("Bearer ")) {
      const f = fail(401, "UNAUTHORIZED", "No token");
      send(f.status, f.body);
      return;
    }
    mapsStats.directions += 1;
    mapsStats.directionsBodies.push(body ?? {});
    const origin = body?.origin;
    const dest = body?.destination;
    if (!isValidPoint(origin) || !isValidPoint(dest)) {
      const f = fail(422, "VALIDATION_ERROR", "Invalid coordinates");
      send(f.status, f.body);
      return;
    }
    // No-route fixture: if destination is far away (<=> not near fixture), still return fixture
    // so the UI gets a deterministic polyline near Vijayawada as the contract states.
    send(200, ok({ ...DIRECTIONS_FIXTURE }));
    return;
  }
  if (path === "/maps/style" && req.method === "GET") {
    if (!auth || !auth.startsWith("Bearer ")) {
      const f = fail(401, "UNAUTHORIZED", "No token");
      send(f.status, f.body);
      return;
    }
    mapsStats.style += 1;
    res.setHeader("Cache-Control", "no-store");
    send(
      200,
      ok({
        style: STYLE_FIXTURE,
        asset_token: ASSET_TOKEN,
        expires_at: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
      }),
    );
    return;
  }
  if (path.startsWith("/maps/assets/") && req.method === "GET") {
    mapsStats.assets += 1;
    if (!auth || !auth.includes(ASSET_TOKEN)) {
      const f = fail(401, "UNAUTHORIZED", "Invalid asset token");
      send(f.status, f.body);
      return;
    }
    // Minimal happy tile: answer with empty binary so MapLibre doesn't error-loop.
    res.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Cache-Control": "private, max-age=60",
    });
    res.end(new Uint8Array(0));
    return;
  }

  // ---- driver resources ----
  if (path === "/ambulances/mine" && req.method === "GET") {
    send(200, ok(AMBULANCE));
    return;
  }
  if (path === "/hospitals" && req.method === "GET") {
    send(
      200,
      ok(
        HOSPITALS.map((h) => ({
          id: h.id,
          name: h.name,
          latitude: h.latitude,
          longitude: h.longitude,
        })),
      ),
    );
    return;
  }
  if (path === "/junctions" && req.method === "GET") {
    send(200, ok(JUNCTIONS));
    return;
  }

  // ---- emergency sessions ----
  if (path === "/emergencies/start" && req.method === "POST") {
    const sid = `ses-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    const hosp = body.hospital ?? AMBULANCE.hospital.name;
    sessions.set(sid, {
      status: "ACTIVE",
      hospital: hosp,
      started_at: new Date().toISOString(),
    });
    send(200, ok({ session_id: sid, status: "ACTIVE", hospital: hosp }));
    return;
  }
  if (seg[0] === "emergencies" && seg[2] === "gps" && req.method === "POST") {
    const s = sessions.get(seg[1]);
    if (!s)
      return send(
        404,
        JSON.stringify({
          success: false,
          error: { code: "NOT_FOUND", message: "Session not found" },
        }),
      );
    send(
      200,
      ok({
        nearby: [
          {
            junction_id: JUNCTIONS[0].id,
            distance_m: 150,
            approach: "NORTH",
            approaching: true,
          },
        ],
        command: null,
        status: s.status,
      }),
    );
    return;
  }
  if (path === "/emergencies/current" && req.method === "GET") {
    const live = [...sessions.entries()].find(([, s]) => s.status === "ACTIVE");
    const latest = [...sessions.entries()].sort(
      ([, a], [, b]) =>
        new Date(b.started_at).getTime() - new Date(a.started_at).getTime(),
    )[0];
    if (live) {
      send(
        200,
        ok({
          active: true,
          session_id: live[0],
          status: live[1].status,
          hospital: live[1].hospital,
          release_pending: false,
        }),
      );
      return;
    }
    if (latest) {
      send(
        200,
        ok({
          active: false,
          session_id: latest[0],
          status: latest[1].status,
          hospital: latest[1].hospital,
          release_pending: false,
        }),
      );
      return;
    }
    send(200, ok({ active: false }));
    return;
  }
  if (
    seg[0] === "emergencies" &&
    seg[1] &&
    ["stop", "cancel"].includes(seg[2] ?? "") &&
    req.method === "POST"
  ) {
    const s = sessions.get(seg[1]);
    if (s) s.status = seg[2] === "cancel" ? "CANCELLED" : "COMPLETED";
    send(
      200,
      ok({
        status: s ? s.status : "COMPLETED",
        release_sent: true,
        release_pending: false,
      }),
    );
    return;
  }
  if (
    seg[0] === "emergencies" &&
    seg[2] === "heartbeat" &&
    req.method === "POST"
  ) {
    const s = sessions.get(seg[1]);
    send(200, ok({ status: s ? s.status : "ACTIVE" }));
    return;
  }
  if (
    seg[0] === "emergencies" &&
    seg[2] === "patient" &&
    req.method === "POST"
  ) {
    send(200, ok({ status: sessions.get(seg[1])?.status ?? "ACTIVE" }));
    return;
  }
  if (path === "/emergencies/history" && req.method === "GET") {
    send(
      200,
      ok(
        [...sessions.entries()]
          .filter(([, s]) =>
            ["COMPLETED", "CANCELLED", "TIMED_OUT"].includes(s.status),
          )
          .map(([sid, s]) => ({
            id: sid,
            status: s.status,
            hospital: s.hospital,
            ended_reason: s.status,
            started_at: s.started_at,
            ended_at: new Date().toISOString(),
            distance_m: 1200,
            junctions_crossed: 0,
            events: [
              {
                id: `${sid}-start`,
                kind: "session",
                type: "started",
                at: s.started_at,
              },
              {
                id: `${sid}-end`,
                kind: "session",
                type: s.status,
                at: new Date().toISOString(),
              },
            ],
            last_latitude: 12.9716,
            last_longitude: 77.5946,
          })),
      ),
    );
    return;
  }

  // ---- push + contacts ----
  if (path === "/push/register" && req.method === "POST") {
    send(200, ok({ registered: true }));
    return;
  }
  if (seg[0] === "push" && req.method === "DELETE") {
    send(200, ok({ deleted: true }));
    return;
  }
  if (path === "/contacts" && req.method === "GET") {
    send(200, ok([]));
    return;
  }
  if (path === "/contacts" && req.method === "POST") {
    send(200, ok([]));
    return;
  }
  if (seg[0] === "contacts" && req.method === "DELETE") {
    send(200, ok({ deleted: true }));
    return;
  }

  const f = fail(404, "NOT_FOUND", `No mock for ${req.method} ${path}`);
  send(f.status, f.body);
});

server.listen(PORT, () => {
  console.log(`[mock-backend] listening on http://localhost:${PORT}`);
});
