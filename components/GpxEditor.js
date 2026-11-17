import { useEffect, useRef, useState } from "react";

const MAPBOX_GL_VERSION = "3.2.0";

function parseGpx(gpxText) {
  const parser = new DOMParser();
  const xml = parser.parseFromString(gpxText, "application/xml");

  if (xml.querySelector("parsererror")) {
    throw new Error("Could not parse this file as GPX");
  }

  const toPoint = (pt) => {
    const eleEl = pt.getElementsByTagName("ele")[0];
    const timeEl = pt.getElementsByTagName("time")[0];
    return {
      lon: parseFloat(pt.getAttribute("lon")),
      lat: parseFloat(pt.getAttribute("lat")),
      ele: eleEl ? parseFloat(eleEl.textContent) : null,
      time: timeEl ? timeEl.textContent.trim() : null,
    };
  };
  const isValid = (p) => !Number.isNaN(p.lon) && !Number.isNaN(p.lat);

  let lines = Array.from(xml.getElementsByTagName("trkseg"))
    .map((seg) =>
      Array.from(seg.getElementsByTagName("trkpt"))
        .map(toPoint)
        .filter(isValid),
    )
    .filter((points) => points.length > 1);

  if (lines.length === 0) {
    const rtepts = Array.from(xml.getElementsByTagName("rtept"))
      .map(toPoint)
      .filter(isValid);
    if (rtepts.length > 1) lines = [rtepts];
  }

  if (lines.length === 0) {
    throw new Error("No track or route points found in this GPX file");
  }

  return lines;
}

// Reads a Mapbox Directions API response and returns the first route's
// coordinates as track points (same shape as parseGpx's points).
function parseRouteJson(jsonText) {
  let data;
  try {
    data = JSON.parse(jsonText);
  } catch {
    throw new Error("Could not parse this file as JSON");
  }

  const coords = data?.routes?.[0]?.geometry?.coordinates;
  if (!Array.isArray(coords)) {
    throw new Error(
      "No routes[0].geometry.coordinates found - request the route with geometries=geojson",
    );
  }

  const points = coords
    .map(([lon, lat, ele]) => ({
      lon,
      lat,
      ele: typeof ele === "number" ? ele : null,
      time: null,
    }))
    .filter((p) => Number.isFinite(p.lon) && Number.isFinite(p.lat));

  if (points.length < 2) {
    throw new Error("The route has fewer than 2 points");
  }

  return points;
}

function toLngLat(point) {
  return [point.lon, point.lat];
}

function escapeXml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function buildGpxXml(points) {
  const trkpts = points
    .map((p) => {
      const children = [];
      if (p.ele != null && !Number.isNaN(p.ele)) {
        children.push(`<ele>${p.ele}</ele>`);
      }
      if (p.time) children.push(`<time>${escapeXml(p.time)}</time>`);
      const inner = children.join("");
      return `      <trkpt lat="${p.lat}" lon="${p.lon}">${inner}</trkpt>`;
    })
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="tkPage GPX editor" xmlns="http://www.topografix.com/GPX/1/1">
  <trk>
    <name>Trimmed track</name>
    <trkseg>
${trkpts}
    </trkseg>
  </trk>
</gpx>
`;
}

const clamp01 = (value) => Math.min(1, Math.max(0, value));

// Great-circle distance between two [lng, lat] pairs, in meters.
function haversineDistance([lng1, lat1], [lng2, lat2]) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

const MIN_STEP_M = 1; // ignore repeated or near-identical points
const STRAIGHT_DEG_PER_M = 1;

// Initial compass bearing from one [lng, lat] to another, in degrees
// (0 = north, clockwise).
function bearing([lng1, lat1], [lng2, lat2]) {
  const toRad = (d) => (d * Math.PI) / 180;
  const φ1 = toRad(lat1),
    φ2 = toRad(lat2),
    Δλ = toRad(lng2 - lng1);
  const y = Math.sin(Δλ) * Math.cos(φ2);
  const x =
    Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(Δλ);
  return (Math.atan2(y, x) * 180) / Math.PI;
}

// Splits a track ([lng, lat] coords) into left/right/straight pieces.
// Returns the grouped turns plus per-segment debug info for the map overlay.
function createRallyLegend(coords) {
  const bearings = [];
  for (let i = 1; i < coords.length; i++) {
    const l = haversineDistance(coords[i - 1], coords[i]);
    const angle = bearing(coords[i - 1], coords[i]);
    bearings.push({ angle, l });
  }

  const turns = [];
  // One entry per pair of consecutive points, so the map can color each
  // piece of the track by its classified direction.
  const segments = [];

  bearings.forEach((b, index) => {
    const lastDirection = turns.length ? turns.at(-1).direction : "straight";
    const currentBearing =
      index === 0
        ? 0
        : ((b.angle - bearings[index - 1].angle + 540) % 360) - 180;

    const stepLength = b.l;

    const curvature = stepLength > MIN_STEP_M ? currentBearing / stepLength : 0;
    const currentDirection =
      Math.abs(curvature) < STRAIGHT_DEG_PER_M
        ? "straight"
        : curvature > 0
          ? "right"
          : "left";

    segments.push({
      coords: [coords[index], coords[index + 1]],
      direction: currentDirection,
      bearing: b.angle,
      delta: currentBearing,
      curvature,
      length: stepLength,
    });

    if (lastDirection === currentDirection) {
      if (turns.length === 0) {
        turns.push({
          direction: currentDirection,
          length: stepLength,
          curvature: curvature,
          steps: 1,
        });
      } else {
        turns.at(-1).length += stepLength;
        turns.at(-1).steps++;
        turns.at(-1).curvature = turns.at(-1).curvature + curvature;
      }
    } else {
      turns.push({
        direction: currentDirection,
        length: stepLength,
        curvature: curvature,
        steps: 1,
      });
    }
  });

  const legend = turns.map((turn) => {
    let sharpness = 6 - Math.abs(turn.curvature).toFixed(0);
    if (sharpness === 0) {
      sharpness = "square";
    }
    if (turn.direction === "straight") {
      return `in ${turn.length.toFixed(0)} meters`;
    } else {
      return `${sharpness} ${turn.direction}` + "<br />";
    }
  });

  return { turns, segments, legend };
}

const DIRECTION_COLORS = {
  left: "#0090ff",
  right: "#f76b15",
  straight: "#8b8d98",
};

// GeoJSON for the turns debug overlay.
function turnsGeojson(coords, setRlegend) {
  const { segments, legend } = createRallyLegend(coords);
  setRlegend(legend.join(" "));
  return {
    type: "FeatureCollection",
    features: segments.map((s, i) => ({
      type: "Feature",
      geometry: { type: "LineString", coordinates: s.coords },
      properties: {
        index: i,
        direction: s.direction,
        bearing: s.bearing,
        delta: s.delta,
        curvature: s.curvature,
        length: s.length,
      },
    })),
  };
}

export default function GpxEditor() {
  const mapContainerRef = useRef(null);
  const mapRef = useRef(null);
  const rulerRef = useRef(null);
  const startMarkerRef = useRef(null);
  const endMarkerRef = useRef(null);

  // Full, flattened track loaded from the last GPX file (all segments
  // concatenated - trimming works over the whole track as one range).
  // Each point keeps lon/lat plus optional elevation/time so they can be
  // included again when exporting the trimmed GPX.
  const fullPointsRef = useRef(null);
  // Set when a file is parsed before the map has finished loading, so it can
  // be drawn as soon as the map becomes ready.
  const pendingPointsRef = useRef(null);

  const [isClient, setIsClient] = useState(false);
  const [isMapReady, setIsMapReady] = useState(false);
  const [fileName, setFileName] = useState(null);
  const [error, setError] = useState(null);
  const [hasTrack, setHasTrack] = useState(false);

  // Position of the start/end markers on the ruler, as a fraction (0-1) of
  // the full track.
  const [startPos, setStartPos] = useState(0);
  const [endPos, setEndPos] = useState(1);

  const [rLegend, setRlegend] = useState("");

  useEffect(() => {
    setIsClient(true);
  }, []);

  useEffect(() => {
    if (!isClient || !mapContainerRef.current) return;

    const initializeMap = () => {
      if (!window.mapboxgl || mapRef.current) return;

      window.mapboxgl.accessToken = process.env.NEXT_PUBLIC_MAPBOX_ACCESS_TOKEN;

      const map = new window.mapboxgl.Map({
        container: mapContainerRef.current,
        style: "mapbox://styles/mapbox/light-v11",
        center: [24.6559, 60.205],
        zoom: 10,
      });

      map.addControl(new window.mapboxgl.NavigationControl(), "top-right");

      map.on("load", () => {
        mapRef.current = map;
        setIsMapReady(true);
      });
    };

    const loadMapbox = () => {
      if (typeof window === "undefined") return;
      if (window.mapboxgl) {
        initializeMap();
        return;
      }

      const link = document.createElement("link");
      link.rel = "stylesheet";
      link.href = `https://api.mapbox.com/mapbox-gl-js/v${MAPBOX_GL_VERSION}/mapbox-gl.css`;
      document.head.appendChild(link);

      const script = document.createElement("script");
      script.src = `https://api.mapbox.com/mapbox-gl-js/v${MAPBOX_GL_VERSION}/mapbox-gl.js`;
      script.async = true;
      script.onload = initializeMap;
      document.head.appendChild(script);
    };

    loadMapbox();

    return () => {
      mapRef.current?.remove();
      mapRef.current = null;
    };
  }, [isClient]);

  // Draws the given coordinates as the (possibly trimmed) gpx track.
  const setTrackData = (coords) => {
    const map = mapRef.current;
    if (!map || coords.length === 0) return;

    const geojson = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          geometry: { type: "LineString", coordinates: coords },
          properties: {},
        },
      ],
    };

    const source = map.getSource("gpx-track");
    if (source) {
      source.setData(geojson);
    } else {
      map.addSource("gpx-track", { type: "geojson", data: geojson });
      map.addLayer({
        id: "gpx-track-line",
        type: "line",
        source: "gpx-track",
        layout: { "line-join": "round", "line-cap": "round" },
        paint: {
          "line-color": "#e5484d",
          "line-width": 3,
        },
      });
    }

    // Debug overlay: each segment colored by the direction createRallyLegend
    // classified it as. Click a segment to see its bearing, change in bearing
    // and curvature.
    const turnsData = turnsGeojson(coords, setRlegend);
    const turnsSource = map.getSource("gpx-turns");
    if (turnsSource) {
      turnsSource.setData(turnsData);
    } else {
      map.addSource("gpx-turns", { type: "geojson", data: turnsData });
      map.addLayer({
        id: "gpx-turns-line",
        type: "line",
        source: "gpx-turns",
        layout: { "line-join": "round", "line-cap": "round" },
        paint: {
          "line-color": [
            "match",
            ["get", "direction"],
            "left",
            DIRECTION_COLORS.left,
            "right",
            DIRECTION_COLORS.right,
            DIRECTION_COLORS.straight,
          ],
          "line-width": 5,
        },
      });

      map.on("click", "gpx-turns-line", (e) => {
        const p = e.features[0].properties;
        new window.mapboxgl.Popup()
          .setLngLat(e.lngLat)
          .setHTML(
            `<b>#${p.index} ${p.direction}</b><br>` +
              `bearing: ${p.bearing.toFixed(1)}°<br>` +
              `Δ bearing: ${p.delta.toFixed(1)}°<br>` +
              `length: ${p.length.toFixed(1)} m<br>` +
              `curvature: ${p.curvature.toFixed(2)}°/m`,
          )
          .addTo(map);
      });
      map.on("mouseenter", "gpx-turns-line", () => {
        map.getCanvas().style.cursor = "pointer";
      });
      map.on("mouseleave", "gpx-turns-line", () => {
        map.getCanvas().style.cursor = "";
      });
    }

    const first = coords[0];
    const last = coords[coords.length - 1];

    if (!startMarkerRef.current) {
      startMarkerRef.current = new window.mapboxgl.Marker({
        color: "#2f9e44",
      })
        .setLngLat(first)
        .addTo(map);
    } else {
      startMarkerRef.current.setLngLat(first);
    }

    if (!endMarkerRef.current) {
      endMarkerRef.current = new window.mapboxgl.Marker({ color: "#e5484d" })
        .setLngLat(last)
        .addTo(map);
    } else {
      endMarkerRef.current.setLngLat(last);
    }
  };

  const fitToCoords = (coords) => {
    const map = mapRef.current;
    if (!map || coords.length === 0) return;
    const bounds = new window.mapboxgl.LngLatBounds();
    coords.forEach((c) => bounds.extend(c));
    map.fitBounds(bounds, { padding: 40, duration: 500 });
  };

  const getTrimmedPoints = () => {
    const points = fullPointsRef.current;
    if (!points || points.length < 2) return points || [];

    const startIdx = Math.round(startPos * (points.length - 1));
    const endIdx = Math.round(endPos * (points.length - 1));
    const [from, to] =
      startIdx <= endIdx ? [startIdx, endIdx] : [endIdx, startIdx];

    return points.slice(from, to + 1);
  };

  // Load a track that was parsed before the map became ready.
  useEffect(() => {
    if (!isMapReady || !pendingPointsRef.current) return;

    const points = pendingPointsRef.current;
    pendingPointsRef.current = null;
    fullPointsRef.current = points;
    const coords = points.map(toLngLat);
    setTrackData(coords);
    fitToCoords(coords);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isMapReady]);

  // Redraw the (trimmed) track whenever the ruler handles move. Doesn't
  // re-fit the map, so dragging doesn't jump the view around.
  useEffect(() => {
    if (!isMapReady || !fullPointsRef.current) return;
    setTrackData(getTrimmedPoints().map(toLngLat));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isMapReady, startPos, endPos]);

  const handleFileChange = async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;

    setError(null);
    setFileName(file.name);

    try {
      const text = await file.text();
      const isJson =
        /\.json$/i.test(file.name) || text.trimStart().startsWith("{");
      const points = isJson ? parseRouteJson(text) : parseGpx(text).flat();

      setHasTrack(true);
      setStartPos(0);
      setEndPos(1);

      if (mapRef.current) {
        fullPointsRef.current = points;
        const coords = points.map(toLngLat);
        setTrackData(coords);
        fitToCoords(coords);
      } else {
        pendingPointsRef.current = points;
      }
    } catch (err) {
      setHasTrack(false);
      fullPointsRef.current = null;
      pendingPointsRef.current = null;
      setError(err.message || "Failed to read this GPX file");
    }
  };

  const handleDownload = () => {
    const points = getTrimmedPoints();
    if (!points || points.length < 2) return;

    const xml = buildGpxXml(points);
    const blob = new Blob([xml], { type: "application/gpx+xml" });
    const url = URL.createObjectURL(blob);

    const baseName = fileName
      ? fileName.replace(/\.(gpx|json)$/i, "")
      : "track";
    const link = document.createElement("a");
    link.href = url;
    link.download = `${baseName}-trimmed.gpx`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };

  const positionFromClientX = (clientX) => {
    if (!rulerRef.current) return 0;
    const rect = rulerRef.current.getBoundingClientRect();
    if (rect.width === 0) return 0;
    return clamp01((clientX - rect.left) / rect.width);
  };

  const handleStartPointerDown = (e) => {
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handleStartPointerMove = (e) => {
    setStartPos(Math.min(positionFromClientX(e.clientX), endPos));
  };

  const handleEndPointerDown = (e) => {
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handleEndPointerMove = (e) => {
    setEndPos(Math.max(positionFromClientX(e.clientX), startPos));
  };

  return (
    <div>
      <div className="gpx-editor-toolbar">
        <label className="gpx-editor-button">
          {fileName || "Choose a GPX or route JSON file"}
          <input
            type="file"
            accept=".gpx,application/gpx+xml,.json,application/json"
            onChange={handleFileChange}
            hidden
          />
        </label>
        {error && <span className="gpx-editor-error">{error}</span>}
      </div>
      <div ref={mapContainerRef} className="map map-tall" />
      {hasTrack && (
        <div className="gpx-editor-trim">
          <div ref={rulerRef} className="gpx-editor-ruler">
            <div
              className="gpx-editor-range"
              style={{
                left: `${startPos * 100}%`,
                right: `${(1 - endPos) * 100}%`,
              }}
            />
            <div
              id="start"
              onPointerDown={handleStartPointerDown}
              onPointerMove={handleStartPointerMove}
              title="Start"
              className="gpx-editor-handle gpx-editor-handle-start"
              style={{ left: `${startPos * 100}%` }}
            />
            <div
              id="end"
              onPointerDown={handleEndPointerDown}
              onPointerMove={handleEndPointerMove}
              title="End"
              className="gpx-editor-handle gpx-editor-handle-end"
              style={{ left: `${endPos * 100}%` }}
            />
          </div>
          <div className="gpx-editor-percents">
            <span>{Math.round(startPos * 100)}%</span>
            <span>{Math.round(endPos * 100)}%</span>
          </div>
          <button
            type="button"
            onClick={handleDownload}
            className="gpx-editor-button"
          >
            Download trimmed GPX
          </button>
          <div>
            <p dangerouslySetInnerHTML={{ __html: rLegend }}></p>
          </div>
        </div>
      )}
    </div>
  );
}
