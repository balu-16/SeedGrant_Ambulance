// SeedGrant MapLibre WebView renderer (inline in generated HTML).
// Expects global `maplibregl` (UMD). Announces readiness via
// ReactNativeWebView.postMessage and receives validated JSON via
// window.__seedgrantReceive(json). Coordinates are [longitude, latitude]
// for MapLibre and {latitude, longitude} on the bridge.
(function () {
  var map = null;
  var ready = false;
  var errorPostedForInit = false;
  var resizeHandler = null;
  var assetToken = "";
  var apiBase = "";
  var markers = { origin: null, destination: null };
  var routeSourceId = "seedgrant-route";
  var routeLayerId = "seedgrant-route-line";
  var onMoveHandler = null;

  function post(type, extra) {
    try {
      var msg = { type: type };
      if (extra) for (var k in extra) msg[k] = extra[k];
      if (window.ReactNativeWebView && window.ReactNativeWebView.postMessage) {
        window.ReactNativeWebView.postMessage(JSON.stringify(msg));
      } else if (window.parent && window.parent !== window) {
        window.parent.postMessage(msg, "*");
      }
    } catch (e) {}
  }

  function isUsable(p) {
    return (
      p &&
      typeof p.latitude === "number" &&
      typeof p.longitude === "number" &&
      isFinite(p.latitude) &&
      isFinite(p.longitude) &&
      !(p.latitude === 0 && p.longitude === 0)
    );
  }

  function toLngLat(p) {
    return [p.longitude, p.latitude];
  }

  function resolveUrl(url) {
    if (!url || typeof url !== "string") return url;
    if (url.charAt(0) === "/" && url.charAt(1) !== "/") {
      if (apiBase) return apiBase.replace(/\/+$/, "") + url;
      return url;
    }
    return url;
  }

  function transformRequestImpl(optionsOrUrl, resourceType) {
    // MapLibre v5 calls transformRequest(urlString, resourceType) while
    // v4 passes a parameters object — support both. Always returning the
    // raw string (v4 code reading .url off a string) made v5 crash with
    // "Cannot create property 'type' on string ..." when its ajax layer
    // tagged the returned parameters. Runtime-verified on Expo web.
    var isObject = !!optionsOrUrl && typeof optionsOrUrl === "object";
    var raw = isObject ? optionsOrUrl.url : optionsOrUrl;
    if (raw == null || typeof raw !== "string") {
      return isObject ? optionsOrUrl : { url: raw };
    }
    var url = resolveUrl(raw);
    // Attach scoped bearer only to the configured SeedGrant asset path.
    var headers = {};
    if (assetToken && apiBase && url.indexOf(apiBase) === 0) {
      headers.Authorization = "Bearer " + assetToken;
    }
    var result = { url: url, headers: headers };
    if (isObject) {
      // v4: preserve caller fields (type/method/credentials/...) untouched.
      for (var k in optionsOrUrl) {
        if (k !== "url" && k !== "headers") result[k] = optionsOrUrl[k];
      }
    }
    void resourceType; // v5 label only; callers tag ajax type on the result.
    return result;
  }

  function ensureRouteSourceAndLayer() {
    if (!map || !map.getStyle()) return;
    if (!map.getSource(routeSourceId)) {
      try {
        map.addSource(routeSourceId, {
          type: "geojson",
          data: { type: "FeatureCollection", features: [] },
        });
      } catch (e) {}
    }
    if (!map.getLayer(routeLayerId)) {
      try {
        map.addLayer({
          id: routeLayerId,
          type: "line",
          source: routeSourceId,
          layout: { "line-cap": "round", "line-join": "round" },
          paint: { "line-color": "#1475FF", "line-width": 4 },
        });
      } catch (e) {}
    }
  }

  function setRoute(route) {
    if (!map) return;
    ensureRouteSourceAndLayer();
    var src = map.getSource(routeSourceId);
    if (!src) return;
    var coords = [];
    if (Array.isArray(route)) {
      for (var i = 0; i < route.length; i++) {
        var p = route[i];
        if (isUsable(p)) coords.push(toLngLat(p));
      }
    }
    var data =
      coords.length >= 2
        ? {
            type: "Feature",
            properties: {},
            geometry: { type: "LineString", coordinates: coords },
          }
        : { type: "FeatureCollection", features: [] };
    try {
      src.setData(data);
    } catch (e) {}
  }

  function upsertMarker(kind, point) {
    if (!map) return;
    var existing = markers[kind];
    if (existing) {
      try {
        if (point) existing.setLngLat(toLngLat(point));
        else existing.remove();
      } catch (e) {}
      markers[kind] = point ? existing : null;
      if (!point) return;
    } else if (point) {
      try {
        var el = document.createElement("div");
        el.className = "seedgrant-marker seedgrant-marker-" + kind;
        el.style.width = "18px";
        el.style.height = "18px";
        el.style.borderRadius = "50%";
        el.style.background = kind === "origin" ? "#1475FF" : "#E4232D";
        el.style.border = "2px solid #fff";
        el.style.boxShadow = "0 1px 4px rgba(0,0,0,0.4)";
        markers[kind] = new maplibregl.Marker({ element: el })
          .setLngLat(toLngLat(point))
          .addTo(map);
      } catch (e) {}
    }
  }

  function fitBounds(origin, destination, route) {
    if (!map) return;
    var coords = [];
    if (Array.isArray(route))
      for (var i = 0; i < route.length; i++)
        if (isUsable(route[i])) coords.push(toLngLat(route[i]));
    if (isUsable(origin)) coords.push(toLngLat(origin));
    if (isUsable(destination)) coords.push(toLngLat(destination));
    if (coords.length === 0) return;
    if (coords.length === 1) {
      try {
        map.easeTo({ center: coords[0], zoom: 14 });
      } catch (e) {}
      return;
    }
    try {
      var bounds = new maplibregl.LngLatBounds(coords[0], coords[0]);
      for (var j = 1; j < coords.length; j++) bounds.extend(coords[j]);
      var pad = 40;
      // Fit on first route or destination change (caller decides fit flag).
      map.fitBounds(bounds, { padding: pad, maxZoom: 15 });
    } catch (e) {}
  }

  function initMap(payload) {
    errorPostedForInit = false;
    var style = payload.style;
    assetToken =
      typeof payload.asset_token === "string" ? payload.asset_token : "";
    if (payload.assetToken && typeof payload.assetToken === "string")
      assetToken = payload.assetToken;
    apiBase = typeof payload.apiBase === "string" ? payload.apiBase : apiBase;
    if (!style || typeof style !== "object") {
      post("error", { message: "Invalid style" });
      return;
    }
    if (!window.maplibregl) {
      post("error", { message: "Map engine not loaded" });
      return;
    }
    // Dispose previous map if re-init with new style (should be rare).
    if (map) {
      if (resizeHandler) {
        window.removeEventListener("resize", resizeHandler);
        resizeHandler = null;
      }
      try {
        map.remove();
      } catch (e) {}
      map = null;
      markers = { origin: null, destination: null };
    }
    var center = null;
    var origin = payload.origin;
    var destination = payload.destination;
    var route = payload.route;
    if (isUsable(origin)) center = toLngLat(origin);
    else if (isUsable(destination)) center = toLngLat(destination);
    else if (Array.isArray(route) && route.length && isUsable(route[0]))
      center = toLngLat(route[0]);
    if (!center) center = [80.65, 16.51]; // Vijayawada fallback, will recenter on data

    try {
      map = new maplibregl.Map({
        container: "map",
        style: style,
        center: center,
        zoom: 12,
        attributionControl: false,
        transformRequest: transformRequestImpl,
      });
    } catch (e) {
      post("error", {
        message: e && e.message ? String(e.message) : "Map failed to start",
      });
      return;
    }

    // The Leaflet container can still be sizing when the GL map is
    // created (full-screen modal mounts map before layout settles);
    // without a post-layout resize the canvas stays clipped to a strip
    // at the container bottom. Runtime-verified on Expo web full-screen.
    var resizeMap = function () {
      try {
        if (map) map.resize();
      } catch (e) {}
    };
    if (window.requestAnimationFrame) {
      window.requestAnimationFrame(function () {
        window.requestAnimationFrame(resizeMap);
      });
    }
    resizeHandler = resizeMap;
    window.addEventListener("resize", resizeHandler);
    setTimeout(resizeMap, 350);

    map.on("load", function () {
      resizeMap();
      ready = true;
      upsertMarker("origin", origin);
      upsertMarker("destination", destination);
      setRoute(route);
      if (payload.fit !== false) fitBounds(origin, destination, route);
      post("style-loaded");
    });
    map.on("error", function (ev) {
      // One error per init attempt: a burst of tile failures must not
      // burn the host's retry budget before a retry even lands.
      if (errorPostedForInit) return;
      errorPostedForInit = true;
      var msg =
        ev && ev.error ? String(ev.error.message || ev.error) : "Map error";
      post("error", { message: msg });
    });
    map.addControl(
      new maplibregl.AttributionControl({ compact: true }),
      "bottom-right",
    );
  }

  function update(payload) {
    if (typeof payload.asset_token === "string")
      assetToken = payload.asset_token;
    if (typeof payload.assetToken === "string") assetToken = payload.assetToken;
    if (typeof payload.apiBase === "string") apiBase = payload.apiBase;
    if (!map) {
      if (payload.style) initMap(payload);
      return;
    }
    // Token-only updates never remount or reset the view.
    if (
      payload.style &&
      (!map.getStyle ||
        JSON.stringify(payload.style) !== JSON.stringify(map.getStyle()))
    ) {
      // Avoid resetting view on token-only refresh; only update style if it changed structurally.
      try {
        // Keep camera: store current center/zoom, restore after setStyle.
        var c = map.getCenter();
        var z = map.getZoom();
        map.setStyle(payload.style);
        map.once("style.load", function () {
          map.setCenter(c);
          map.setZoom(z);
          upsertMarker(
            "origin",
            payload.origin !== undefined ? payload.origin : null,
          );
          upsertMarker(
            "destination",
            payload.destination !== undefined ? payload.destination : null,
          );
          setRoute(payload.route !== undefined ? payload.route : []);
        });
        return;
      } catch (e) {}
    }
    if (payload.origin !== undefined) upsertMarker("origin", payload.origin);
    if (payload.destination !== undefined)
      upsertMarker("destination", payload.destination);
    if (payload.route !== undefined) setRoute(payload.route);
    if (payload.fit === true) {
      fitBounds(payload.origin, payload.destination, payload.route);
    }
  }

  function receive(raw) {
    var payload = null;
    try {
      if (typeof raw === "string") payload = JSON.parse(raw);
      else payload = raw;
    } catch (e) {
      post("error", { message: "Invalid bridge payload" });
      return;
    }
    if (!payload || typeof payload !== "object") return;
    var t = payload.type;
    if (t === "init") initMap(payload);
    else if (t === "update") update(payload);
    else if (t === "dispose") dispose();
    else if (t === "setToken") {
      if (typeof payload.asset_token === "string")
        assetToken = payload.asset_token;
    }
  }

  function dispose() {
    if (resizeHandler) {
      window.removeEventListener("resize", resizeHandler);
      resizeHandler = null;
    }
    if (map) {
      try {
        if (onMoveHandler) map.off("move", onMoveHandler);
      } catch (e) {}
      try {
        map.remove();
      } catch (e) {}
      map = null;
      markers = { origin: null, destination: null };
      ready = false;
    }
  }

  window.__seedgrantReceive = receive;
  window.__seedgrantDispose = dispose;

  // Web iframe path uses postMessage; native WebView uses __seedgrantReceive injection.
  window.addEventListener("message", function (ev) {
    try {
      var data = ev.data;
      if (!data || typeof data !== "object" || !data.type) return;
      // Avoid handling our own outbound ready/error that bubbles back.
      if (data.type === "ready" || data.type === "error") return;
      receive(data);
    } catch (e) {}
  });

  // Announce readiness after the engine is parsed.
  window.addEventListener("load", function () {
    ready = true;
    post("ready");
  });
  // Fallback if load already fired before script executed.
  if (document.readyState === "complete") {
    post("ready");
  } else {
    post("ready");
  }
})();
