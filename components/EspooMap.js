import { useEffect, useRef, useState } from "react";

import { MapStyleSelector } from "./styleSelector";

// EPSG:3879 (ETRS-GK25FIN) <-> WGS84 conversion: Transverse Mercator on
// GRS80, central meridian 25°E, scale 1, false easting 25 500 000 m.
// Uses Krüger's series (accurate to well under a millimetre here).
const GK25 = (() => {
  const a = 6378137;
  const f = 1 / 298.257222101;
  const n = f / (2 - f);
  return {
    A: (a / (1 + n)) * (1 + n ** 2 / 4 + n ** 4 / 64),
    alpha: [
      n / 2 - (2 * n ** 2) / 3 + (5 * n ** 3) / 16,
      (13 * n ** 2) / 48 - (3 * n ** 3) / 5,
      (61 * n ** 3) / 240,
    ],
    beta: [
      n / 2 - (2 * n ** 2) / 3 + (37 * n ** 3) / 96,
      n ** 2 / 48 + n ** 3 / 15,
      (17 * n ** 3) / 480,
    ],
    delta: [
      2 * n - (2 * n ** 2) / 3 - 2 * n ** 3,
      (7 * n ** 2) / 3 - (8 * n ** 3) / 5,
      (56 * n ** 3) / 15,
    ],
    e: (2 * Math.sqrt(n)) / (1 + n),
    lon0: (25 * Math.PI) / 180,
    falseEasting: 25500000,
  };
})();

// [lng, lat] -> [easting, northing] in EPSG:3879.
function toGk25([lng, lat]) {
  const { A, alpha, e, lon0, falseEasting } = GK25;
  const phi = (lat * Math.PI) / 180;
  const lambda = (lng * Math.PI) / 180 - lon0;
  const t = Math.sinh(
    Math.atanh(Math.sin(phi)) - e * Math.atanh(e * Math.sin(phi)),
  );
  const xi = Math.atan(t / Math.cos(lambda));
  const eta = Math.atanh(Math.sin(lambda) / Math.sqrt(1 + t * t));
  let x = xi;
  let y = eta;
  alpha.forEach((al, j) => {
    const k = 2 * (j + 1);
    x += al * Math.sin(k * xi) * Math.cosh(k * eta);
    y += al * Math.cos(k * xi) * Math.sinh(k * eta);
  });
  return [falseEasting + A * y, A * x];
}

// [easting, northing] in EPSG:3879 -> [lng, lat].
function fromGk25([easting, northing]) {
  const { A, beta, delta, lon0, falseEasting } = GK25;
  const xi = northing / A;
  const eta = (easting - falseEasting) / A;
  let xiP = xi;
  let etaP = eta;
  beta.forEach((b, j) => {
    const k = 2 * (j + 1);
    xiP -= b * Math.sin(k * xi) * Math.cosh(k * eta);
    etaP -= b * Math.cos(k * xi) * Math.sinh(k * eta);
  });
  const chi = Math.asin(Math.sin(xiP) / Math.cosh(etaP));
  let phi = chi;
  delta.forEach((d, j) => {
    phi += d * Math.sin(2 * (j + 1) * chi);
  });
  const lambda = lon0 + Math.atan(Math.sinh(etaP) / Math.cos(xiP));
  return [(lambda * 180) / Math.PI, (phi * 180) / Math.PI];
}

const WFS_URL = "https://kartat.espoo.fi/teklaogcweb/wfs.ashx";

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// Finnish -> English, via /api/translate (which stores results in MongoDB).
// Resolves to a lookup function that falls back to the original text.
const translationCache = new Map();
async function translateToEnglish(texts) {
  const wanted = [
    ...new Set(
      texts
        .filter((t) => typeof t === "string")
        .map((t) => t.trim())
        .filter(Boolean),
    ),
  ];
  const missing = wanted.filter((t) => !translationCache.has(t));
  if (missing.length > 0) {
    try {
      const response = await fetch("/api/translate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ texts: missing }),
      });
      if (response.ok) {
        const { translations } = await response.json();
        for (const [fi, en] of Object.entries(translations)) {
          translationCache.set(fi, en);
        }
      }
    } catch (error) {
      console.error("Translation request failed:", error);
    }
  }
  return (text) =>
    typeof text === "string"
      ? (translationCache.get(text.trim()) ?? text)
      : text;
}

// "x,y[,z] x,y[,z] ..." -> [[x, y], ...] (drops any z value).
function parseGmlCoordList(text) {
  return text
    .trim()
    .split(/\s+/)
    .map((pair) => pair.split(",").slice(0, 2).map(Number));
}

// Generic GML2 -> GeoJSON for simple WFS layers in EPSG:4326: copies every
// GIS:* field into properties and handles Point, LineString and
// MultiGeometry-of-LineStrings (-> MultiLineString).
function wfsGmlToGeoJSON(gmlText, typeName) {
  const xml = new DOMParser().parseFromString(gmlText, "text/xml");
  const features = [];

  for (const member of xml.getElementsByTagName("gml:featureMember")) {
    const el = member.getElementsByTagName(typeName)[0];
    if (!el) continue;

    const properties = {};
    for (const child of el.children) {
      if (child.tagName === "GIS:Geometry") continue;
      const value = child.textContent.trim();
      if (value === "") continue;
      const num = Number(value);
      properties[child.tagName.replace("GIS:", "")] =
        Number.isNaN(num) ? value : num;
    }

    const point = el.getElementsByTagName("gml:Point")[0];
    const lines = Array.from(el.getElementsByTagName("gml:LineString")).map(
      (ls) =>
        parseGmlCoordList(
          ls.getElementsByTagName("gml:coordinates")[0]?.textContent || "",
        ),
    );

    let geometry = null;
    if (point) {
      const [coord] = parseGmlCoordList(
        point.getElementsByTagName("gml:coordinates")[0]?.textContent || "",
      );
      geometry = { type: "Point", coordinates: coord };
    } else if (lines.length === 1) {
      geometry = { type: "LineString", coordinates: lines[0] };
    } else if (lines.length > 1) {
      geometry = { type: "MultiLineString", coordinates: lines };
    }

    if (geometry) features.push({ type: "Feature", geometry, properties });
  }

  return { type: "FeatureCollection", features };
}

async function fetchWfsLayer(typeName) {
  const url =
    `${WFS_URL}?SERVICE=WFS&VERSION=1.1.0&REQUEST=GetFeature` +
    `&TYPENAME=${typeName}&OUTPUTFORMAT=GML2&SRSNAME=EPSG:4326`;
  try {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return wfsGmlToGeoJSON(await response.text(), typeName);
  } catch (error) {
    console.error(`Error fetching ${typeName}:`, error);
    return { type: "FeatureCollection", features: [] };
  }
}

// Colors for Kotikalliot points, by Luontokohdeluokka (site type).
const KOTIKALLIOT_COLORS = {
  "geologinen kohde": "#8d6e63",
  "luonnon muistomerkki": "#d81b60",
  luontokohde: "#2e7d32",
  virtavesi: "#0288d1",
};
const KOTIKALLIOT_TRAIL_COLOR = "#7b1fa2";

// Optional overlay layers with a legend checkbox, keyed by layer id.
// `param` is the URL parameter set to "0" when the layer is hidden.
const TOGGLE_LAYERS = {
  "kotikalliot-trails": { toggleId: "kotikalliot-trails-toggle", param: "t" },
  "kotikalliot-points": { toggleId: "kotikalliot-points-toggle", param: "k" },
};

export default function EspooMap() {
  const mapContainerRef = useRef(null);
  const mapRef = useRef(null);
  const [isClient, setIsClient] = useState(false);
  const [isDesktop, setIsDesktop] = useState(false);
  const [isLoading, setIsLoading] = useState(false);

  useEffect(() => {
    setIsClient(true);
    setIsDesktop(window.screen.width >= 1024);
  }, []);

  useEffect(() => {
    if (!isClient || !mapContainerRef.current) return;

    // Dynamically load mapbox-gl
    const loadMapbox = async () => {
      if (typeof window === "undefined") return;
      if (window.mapboxgl) {
        initializeMap();
        return;
      }

      // Load CSS
      const link = document.createElement("link");
      link.rel = "stylesheet";
      link.href = "https://api.mapbox.com/mapbox-gl-js/v3.2.0/mapbox-gl.css";
      document.head.appendChild(link);

      // Load JS
      const script = document.createElement("script");
      script.src = "https://api.mapbox.com/mapbox-gl-js/v3.2.0/mapbox-gl.js";
      script.async = true;
      script.onload = () => {
        initializeMap();
      };
      document.head.appendChild(script);
    };

    const initializeMap = () => {
      if (!window.mapboxgl || mapRef.current) return;

      window.mapboxgl.accessToken = process.env.NEXT_PUBLIC_MAPBOX_ACCESS_TOKEN;

      // Parse URL parameters
      const urlParams = new URLSearchParams(window.location.search);
      const initialLng = parseFloat(urlParams.get("lng")) || 24.6559;
      const initialLat = parseFloat(urlParams.get("lat")) || 60.205;
      const initialZoom = parseFloat(urlParams.get("zoom")) || 13;

      const map = new window.mapboxgl.Map({
        container: mapContainerRef.current,
        style: "mapbox://styles/mapbox/light-v11",
        center: [initialLng, initialLat],
        zoom: initialZoom,
      });

      mapRef.current = map;

      // Data and layer state is kept here, outside the style, so the layers
      // can be rebuilt after a style switch (map.setStyle() drops every
      // source and layer that was added at runtime).
      const EMPTY_FC = { type: "FeatureCollection", features: [] };
      let bikeMapData = EMPTY_FC;
      let countingData = EMPTY_FC;
      const hiddenRoadTypes = new Set();
      let countsVisible = urlParams.get("c") !== "0";
      let kotikallioPoints = EMPTY_FC;
      let kotikallioTrails = EMPTY_FC;
      // Visibility of the TOGGLE_LAYERS, restored from the URL.
      const layerVisible = Object.fromEntries(
        Object.entries(TOGGLE_LAYERS).map(([id, { param }]) => [
          id,
          urlParams.get(param) !== "0",
        ]),
      );

      function updateLayerOpacity() {
        if (!map.getLayer("pyorailykartta-layer")) return;
        if (hiddenRoadTypes.size === 0) {
          map.setPaintProperty("pyorailykartta-layer", "line-opacity", 0.8);
        } else {
          const opacityExpression = [
            "case",
            [
              "in",
              ["get", "ToiminnallinenLuokka"],
              ["literal", Array.from(hiddenRoadTypes)],
            ],
            0,
            0.8,
          ];
          map.setPaintProperty(
            "pyorailykartta-layer",
            "line-opacity",
            opacityExpression,
          );
        }
      }

      // Adds the data sources and layers to the current style. Runs on the
      // initial style load and again after every style switch.
      function addDataLayers() {
        if (map.getSource("pyorailykartta-wfs")) return;

        // Add WFS source
        map.addSource("pyorailykartta-wfs", {
          type: "geojson",
          data: bikeMapData,
        });

        map.addLayer({
          id: "pyorailykartta-layer",
          type: "line",
          source: "pyorailykartta-wfs",
          paint: {
            "line-color": [
              "match",
              ["get", "ToiminnallinenLuokka"],
              "Pyörätie",
              "#00C853",
              "Yhdistetty pyörätie ja jalkakäytävä",
              "#64DD17",
              "Pyöräkaista ajoradan reunassa",
              "#FFD600",
              "Puistoraitti",
              "#00BFA5",
              "Jalkakäytävä",
              "#90A4AE",
              "Kokoojakatu",
              "#FF6F00",
              "Pääkatu",
              "#E65100",
              "Tontti-/asunto-/liityntä-/pihakatu",
              "#BCAAA4",
              "Katuraide",
              "#7E57C2",
              "Joukkoliikenne/terminaali",
              "#5E35B1",
              "Pysäköintialue",
              "#B0BEC5",
              "Polkupyöräpysäköinti",
              "#4FC3F7",
              "Tori/Aukio",
              "#CFD8DC",
              "#2196F3",
            ],
            "line-width": [
              "match",
              ["get", "ToiminnallinenLuokka"],
              "Pyörätie",
              3,
              "Yhdistetty pyörätie ja jalkakäytävä",
              3,
              "Pyöräkaista ajoradan reunassa",
              2.5,
              "Puistoraitti",
              2,
              2,
            ],
            "line-opacity": 0.8,
          },
        });

        map.addSource("bicycle-counts", {
          type: "geojson",
          data: countingData,
        });

        map.addLayer({
          id: "bicycle-lines",
          type: "line",
          source: "bicycle-counts",
          paint: {
            "line-color": [
              "interpolate",
              ["linear"],
              ["get", "total_count"],
              0,
              "#fef0d9",
              1000,
              "#fdcc8a",
              5000,
              "#fc8d59",
              10000,
              "#e34a33",
              15000,
              "#b30000",
            ],
            "line-width": [
              "interpolate",
              ["linear"],
              ["get", "total_count"],
              0,
              2,
              5000,
              4,
              15000,
              8,
            ],
            "line-opacity": 0.9,
          },
        });

        map.addSource("kotikalliot-trails", {
          type: "geojson",
          data: kotikallioTrails,
        });
        map.addLayer({
          id: "kotikalliot-trails",
          type: "line",
          source: "kotikalliot-trails",
          layout: { "line-join": "round", "line-cap": "round" },
          paint: {
            "line-color": KOTIKALLIOT_TRAIL_COLOR,
            "line-width": 3,
            "line-dasharray": [2, 1.5],
            "line-opacity": 0.9,
          },
        });

        map.addSource("kotikalliot-points", {
          type: "geojson",
          data: kotikallioPoints,
        });
        map.addLayer({
          id: "kotikalliot-points",
          type: "circle",
          source: "kotikalliot-points",
          paint: {
            "circle-radius": ["interpolate", ["linear"], ["zoom"], 9, 3, 14, 7],
            "circle-color": [
              "match",
              ["get", "Luontokohdeluokka"],
              ...Object.entries(KOTIKALLIOT_COLORS).flat(),
              "#607d8b",
            ],
            "circle-stroke-color": "#fff",
            "circle-stroke-width": 1.5,
          },
        });

        updateLayerOpacity();
        map.setLayoutProperty(
          "bicycle-lines",
          "visibility",
          countsVisible ? "visible" : "none",
        );
        for (const id of Object.keys(TOGGLE_LAYERS)) {
          map.setLayoutProperty(
            id,
            "visibility",
            layerVisible[id] ? "visible" : "none",
          );
        }
      }

      map.on("style.load", addDataLayers);

      // Mapping between road types and short codes
      const roadTypeToCode = {
        Pyörätie: "pt",
        "Yhdistetty pyörätie ja jalkakäytävä": "yp",
        "Pyöräkaista ajoradan reunassa": "pk",
        Puistoraitti: "pr",
        Jalkakäytävä: "jk",
        Kokoojakatu: "kk",
        Pääkatu: "pa",
        "Tontti-/asunto-/liityntä-/pihakatu": "tp",
      };
      const codeToRoadType = Object.fromEntries(
        Object.entries(roadTypeToCode).map(([k, v]) => [v, k]),
      );

      // Function to update URL parameters
      function updateURL() {
        const center = map.getCenter();
        const zoom = map.getZoom();
        const params = new URLSearchParams();

        params.set("lng", center.lng.toFixed(4));
        params.set("lat", center.lat.toFixed(4));
        params.set("zoom", zoom.toFixed(2));

        // Add checkbox states using short codes
        const roadTypeCheckboxes = document.querySelectorAll(
          'input[type="checkbox"][data-road-type]',
        );
        const hiddenCodes = [];
        roadTypeCheckboxes.forEach((cb) => {
          if (!cb.checked) {
            const code = roadTypeToCode[cb.dataset.roadType];
            if (code) hiddenCodes.push(code);
          }
        });
        if (hiddenCodes.length > 0) {
          params.set("h", hiddenCodes.join(","));
        }

        // Add bicycle counts toggle state
        const countsToggle = document.getElementById("bicycle-counts-toggle");
        if (countsToggle && !countsToggle.checked) {
          params.set("c", "0");
        }
        for (const [id, { param }] of Object.entries(TOGGLE_LAYERS)) {
          if (!layerVisible[id]) params.set(param, "0");
        }

        const newURL = `${window.location.pathname}?${params.toString()}`;
        window.history.replaceState({}, "", newURL);
      }

      map.on("load", async () => {
        // Function to parse GML coordinates to GeoJSON
        function parseGMLCoordinates(coordString) {
          const pairs = coordString.trim().split(/\s+/);
          return pairs.map((pair) => {
            const [lon, lat] = pair.split(",").map(Number);
            return [lon, lat];
          });
        }

        // Function to convert GML to GeoJSON
        function gmlToGeoJSON(gmlText) {
          const parser = new DOMParser();
          const xmlDoc = parser.parseFromString(gmlText, "text/xml");
          const features = [];

          const featureMembers =
            xmlDoc.getElementsByTagName("gml:featureMember");

          for (let member of featureMembers) {
            const pyorailykartta =
              member.getElementsByTagName("GIS:Pyorailykartta")[0];

            if (!pyorailykartta) continue;

            // Extract properties
            const toiminnallinenLuokka = pyorailykartta
              .getElementsByTagName("GIS:ToiminnallinenLuokka")[0]
              ?.textContent?.trim();
            const kadunnimi = pyorailykartta
              .getElementsByTagName("GIS:Kadunnimi")[0]
              ?.textContent?.trim();
            const taso = pyorailykartta
              .getElementsByTagName("GIS:Taso")[0]
              ?.textContent?.trim();

            // Filter out highways and tram lines
            if (
              toiminnallinenLuokka === "Pääväylä - maantie" ||
              toiminnallinenLuokka === "Katuraide"
            ) {
              continue; // Skip this feature
            }

            const lineString =
              pyorailykartta.getElementsByTagName("gml:LineString")[0];
            if (lineString) {
              const coordinates =
                lineString.getElementsByTagName("gml:coordinates")[0];
              if (coordinates) {
                // Requested in EPSG:3879, which this layer returns as
                // "north,east" - swap and convert to [lng, lat].
                const coords = parseGMLCoordinates(
                  coordinates.textContent,
                ).map(([north, east]) => fromGk25([east, north]));
                features.push({
                  type: "Feature",
                  geometry: {
                    type: "LineString",
                    coordinates: coords,
                  },
                  properties: {
                    ToiminnallinenLuokka: toiminnallinenLuokka,
                    Kadunnimi: kadunnimi,
                    Taso: taso,
                  },
                });
              }
            }
          }

          return {
            type: "FeatureCollection",
            features: features,
          };
        }

        // Function to fetch and parse WFS data
        async function fetchBicycleMapData() {
          // The server's EPSG:4326 output for this layer is broken (every
          // point comes back as 25,90), so query in its native EPSG:3879
          // and convert in the browser. Its bbox is in "north,east" order.
          const bounds = map.getBounds();
          const corners = [
            bounds.getSouthWest(),
            bounds.getNorthWest(),
            bounds.getNorthEast(),
            bounds.getSouthEast(),
          ].map((c) => toGk25([c.lng, c.lat]));
          const easts = corners.map(([e]) => e);
          const norths = corners.map(([, n]) => n);
          const bbox = [
            Math.min(...norths),
            Math.min(...easts),
            Math.max(...norths),
            Math.max(...easts),
          ]
            .map((v) => v.toFixed(1))
            .join(",");

          const targetUrl =
            "https://kartat.espoo.fi/teklaogcweb/wfs.ashx?" +
            "SERVICE=WFS&" +
            "REQUEST=GetFeature&" +
            "TYPENAME=GIS:Pyorailykartta&" +
            "OUTPUTFORMAT=GML2&" +
            "SRSNAME=EPSG:3879&" +
            `BBOX=${bbox}`;

          try {
            const response = await fetch(targetUrl);
            if (!response.ok) {
              console.error(
                "Proxy response error:",
                response.status,
                response.statusText,
              );
              const errorText = await response.text();
              console.error("Error details:", errorText);
              return { type: "FeatureCollection", features: [] };
            }
            const gmlText = await response.text();
            if (!gmlText || !gmlText.includes("<?xml")) {
              console.error("Invalid GML response:", gmlText.substring(0, 200));
              return { type: "FeatureCollection", features: [] };
            }
            return gmlToGeoJSON(gmlText);
          } catch (error) {
            console.error("Error fetching bicycle map:", error);
            return { type: "FeatureCollection", features: [] };
          }
        }


        // Only load bicycle map data when zoomed in to level 13+
        const MIN_ZOOM = 13;

        async function updateBicycleMap() {
          const zoom = map.getZoom();
          if (zoom >= MIN_ZOOM) {
            setIsLoading(true);
            const data = await fetchBicycleMapData();
            bikeMapData = data;
            map.getSource("pyorailykartta-wfs")?.setData(data);
            setIsLoading(false);
            console.log(
              `Loaded ${data.features.length} bicycle route features`,
            );
          } else {
            // Clear data when zoomed out
            bikeMapData = EMPTY_FC;
            map.getSource("pyorailykartta-wfs")?.setData(EMPTY_FC);
          }
        }

        // Update on zoom/pan
        map.on("moveend", updateBicycleMap);

        // Initial check
        updateBicycleMap();

        // Function to parse bicycle counting GML to GeoJSON
        function countingGmlToGeoJSON(gmlText) {
          const parser = new DOMParser();
          const xmlDoc = parser.parseFromString(gmlText, "text/xml");
          const features = [];

          const featureMembers =
            xmlDoc.getElementsByTagName("gml:featureMember");

          for (let member of featureMembers) {
            const countingFeature = member.getElementsByTagName(
              "GIS:Pyorailyn_laskentatulokset_2025",
            )[0];

            if (!countingFeature) continue;

            // Extract geometry
            const lineString =
              countingFeature.getElementsByTagName("gml:LineString")[0];
            if (!lineString) continue;

            const coordinates =
              lineString.getElementsByTagName("gml:coordinates")[0];
            if (!coordinates) continue;

            const coords = parseGMLCoordinates(coordinates.textContent);

            // Extract properties
            const properties = {};
            const propertyTags = countingFeature.getElementsByTagName("*");

            for (let tag of propertyTags) {
              if (tag.tagName.startsWith("GIS:") && tag.childNodes.length > 0) {
                const propName = tag.tagName.replace("GIS:", "");
                const propValue = tag.textContent?.trim();
                if (propValue && propName !== "Geometry") {
                  const numValue = Number(propValue);
                  properties[propName] = !isNaN(numValue)
                    ? numValue
                    : propValue;
                }
              }
            }

            // Calculate total count from all years
            const totalCount =
              (properties.pp_2018 || 0) +
              (properties.pp_2019 || 0) +
              (properties.pp_2020 || 0) +
              (properties.pp_2021 || 0) +
              (properties.pp_2022 || 0) +
              (properties.pp_2023 || 0) +
              (properties.pp_2024 || 0) +
              (properties.pp_2025 || 0);

            properties.total_count = totalCount;

            features.push({
              type: "Feature",
              geometry: {
                type: "LineString",
                coordinates: coords,
              },
              properties: properties,
            });
          }

          return {
            type: "FeatureCollection",
            features: features,
          };
        }

        // Function to fetch bicycle counting data from WFS
        async function fetchBicycleCountingData() {
          const targetUrl =
            "https://kartat.espoo.fi/teklaogcweb/wfs.ashx?" +
            "SERVICE=WFS&" +
            "VERSION=1.1.0&" +
            "REQUEST=GetFeature&" +
            "TYPENAME=GIS:Pyorailyn_laskentatulokset_2025&" +
            "OUTPUTFORMAT=GML2&" +
            "SRSNAME=EPSG:4326";

          try {
            const response = await fetch(targetUrl);
            if (!response.ok) {
              console.error(
                "Proxy response error (counting):",
                response.status,
                response.statusText,
              );
              const errorText = await response.text();
              console.error("Error details:", errorText);
              return { type: "FeatureCollection", features: [] };
            }
            const gmlText = await response.text();
            if (!gmlText || !gmlText.includes("<?xml")) {
              console.error(
                "Invalid GML response (counting):",
                gmlText.substring(0, 200),
              );
              return { type: "FeatureCollection", features: [] };
            }
            return countingGmlToGeoJSON(gmlText);
          } catch (error) {
            console.error("Error fetching bicycle counting data:", error);
            return { type: "FeatureCollection", features: [] };
          }
        }

        // Kotikalliot (home rocks) sites and nature trails: small,
        // city-wide layers, so they're loaded once in full. Not awaited, so
        // they don't hold up the rest of the setup.
        fetchWfsLayer("GIS:Kotikalliot_pisteet").then((data) => {
          kotikallioPoints = data;
          map.getSource("kotikalliot-points")?.setData(data);
        });
        fetchWfsLayer("GIS:Kotikalliot_luontopolut").then((data) => {
          kotikallioTrails = data;
          map.getSource("kotikalliot-trails")?.setData(data);
        });

        // Load counting data from WFS API via proxy
        countingData = await fetchBicycleCountingData();
        map.getSource("bicycle-counts")?.setData(countingData);
        console.log(
          `Loaded ${countingData.features.length} bicycle counting features`,
        );
        if (countingData.features.length > 0) {
          console.log(
            "Sample counting feature:",
            JSON.stringify(countingData.features[0], null, 2),
          );
          console.log(
            "Available properties:",
            Object.keys(countingData.features[0].properties),
          );
        }


        // Click handler for bicycle count lines
        map.on("click", "bicycle-lines", (e) => {
          const props = e.features[0].properties;
          const yearCounts = [];
          for (let year = 2018; year <= 2025; year++) {
            const count = props[`pp_${year}`];
            if (count > 0) {
              yearCounts.push(`${year}: ${count.toLocaleString()}`);
            }
          }
          new window.mapboxgl.Popup()
            .setLngLat(e.lngLat)
            .setHTML(
              `
                    <strong>${props.nimi || "Unknown"}</strong><br>
                    Method: ${props.menetelmä || "N/A"}<br>
                    ID: ${props.tunnusluku || "N/A"}<br>
                    Total: ${props.total_count.toLocaleString()}<br>
                    <hr class="espoo-popup-divider">
                    ${yearCounts.join("<br>") || "No data"}
                `,
            )
            .addTo(map);
        });

        // Click handler for bicycle map layer
        map.on("click", "pyorailykartta-layer", (e) => {
          const props = e.features[0].properties;
          new window.mapboxgl.Popup()
            .setLngLat(e.lngLat)
            .setHTML(
              `
                    <strong>${props.Kadunnimi || "Unnamed"}</strong><br>
                    Type: ${props.ToiminnallinenLuokka || "Unknown"}<br>
                    Level: ${props.Taso || "N/A"}
                `,
            )
            .addTo(map);
        });

        map.on("click", "kotikalliot-points", (e) => {
          const p = e.features[0].properties;
          // Show the Finnish original immediately, then swap in English.
          const render = (tr = (s) => s) =>
            [
              `<strong>${escapeHtml(p.Nimi || "Unnamed")}</strong>`,
              p.Kuvaus && escapeHtml(tr(p.Kuvaus)),
              p.Luontokohdeluokka &&
                `Type: ${escapeHtml(tr(p.Luontokohdeluokka))}`,
              p.Yllapitaja && `Maintainer: ${escapeHtml(p.Yllapitaja)}`,
              /^https?:\/\//.test(p.URL || "") &&
                `<a href="${escapeHtml(p.URL)}" target="_blank" rel="noopener noreferrer">More info</a>`,
            ]
              .filter(Boolean)
              .join("<br>");
          const popup = new window.mapboxgl.Popup()
            .setLngLat(e.features[0].geometry.coordinates)
            .setHTML(render())
            .addTo(map);
          translateToEnglish([p.Kuvaus, p.Luontokohdeluokka]).then((tr) => {
            if (popup.isOpen()) popup.setHTML(render(tr));
          });
        });

        map.on("click", "kotikalliot-trails", (e) => {
          const p = e.features[0].properties;
          const rows = [
            `<strong>${escapeHtml(p.Nimi || "Nature trail")}</strong>`,
            typeof p.Pituus_km === "number" &&
              `Length: ${p.Pituus_km.toFixed(1)} km`,
            p["Ylläpitäjä"] && `Maintainer: ${escapeHtml(p["Ylläpitäjä"])}`,
          ].filter(Boolean);
          new window.mapboxgl.Popup()
            .setLngLat(e.lngLat)
            .setHTML(rows.join("<br>"))
            .addTo(map);
        });

        for (const id of ["kotikalliot-points", "kotikalliot-trails"]) {
          map.on("mouseenter", id, () => {
            map.getCanvas().style.cursor = "pointer";
          });
          map.on("mouseleave", id, () => {
            map.getCanvas().style.cursor = "";
          });
        }

        map.on("mouseenter", "bicycle-lines", () => {
          map.getCanvas().style.cursor = "pointer";
        });

        map.on("mouseleave", "bicycle-lines", () => {
          map.getCanvas().style.cursor = "";
        });

        map.on("mouseenter", "pyorailykartta-layer", () => {
          map.getCanvas().style.cursor = "pointer";
        });

        map.on("mouseleave", "pyorailykartta-layer", () => {
          map.getCanvas().style.cursor = "";
        });

        // Handle checkbox toggles for road types
        const checkboxes = document.querySelectorAll(
          'input[type="checkbox"][data-road-type]',
        );

        // Restore checkbox states from URL
        const hiddenFromURL = urlParams.get("h");
        if (hiddenFromURL) {
          const hiddenCodes = hiddenFromURL.split(",");
          const hiddenTypes = hiddenCodes
            .map((code) => codeToRoadType[code])
            .filter(Boolean);
          checkboxes.forEach((cb) => {
            if (hiddenTypes.includes(cb.dataset.roadType)) {
              cb.checked = false;
              hiddenRoadTypes.add(cb.dataset.roadType);
            }
          });
        }

        checkboxes.forEach((checkbox) => {
          checkbox.addEventListener("change", (e) => {
            const roadType = e.target.dataset.roadType;

            if (e.target.checked) {
              hiddenRoadTypes.delete(roadType);
            } else {
              hiddenRoadTypes.add(roadType);
            }

            updateLayerOpacity();
            updateURL();
          });
        });

        // Handle bicycle counts layer toggle
        const bicycleCountsToggle = document.getElementById(
          "bicycle-counts-toggle",
        );

        // Restore bicycle counts toggle from URL
        if (!countsVisible) {
          bicycleCountsToggle.checked = false;
        }

        bicycleCountsToggle.addEventListener("change", (e) => {
          countsVisible = e.target.checked;
          if (map.getLayer("bicycle-lines")) {
            map.setLayoutProperty(
              "bicycle-lines",
              "visibility",
              countsVisible ? "visible" : "none",
            );
          }
          updateURL();
        });

        // Legend checkboxes for the optional overlay layers
        for (const [id, { toggleId }] of Object.entries(TOGGLE_LAYERS)) {
          const toggle = document.getElementById(toggleId);
          if (!toggle) continue;
          toggle.checked = layerVisible[id];
          toggle.addEventListener("change", (e) => {
            layerVisible[id] = e.target.checked;
            if (map.getLayer(id)) {
              map.setLayoutProperty(
                id,
                "visibility",
                layerVisible[id] ? "visible" : "none",
              );
            }
            updateURL();
          });
        }

        // Update URL when map moves or zooms
        map.on("moveend", updateURL);

        // Initial opacity update based on URL params
        if (hiddenRoadTypes.size > 0) {
          updateLayerOpacity();
        }

        console.log("Map loaded with WMS 1.3.0");
      });
    };

    loadMapbox();

    return () => {
      if (mapRef.current) {
        mapRef.current.remove();
        mapRef.current = null;
      }
    };
  }, [isClient]);

  const legendContents = (
    <>
      <h4>Espoo Bicycle Map</h4>
      <p className="espoo-legend-note">Zoom in to level 13+ to see routes</p>
      <hr />
      <strong>Road Types:</strong>
      <LegendItem
        roadType="Pyörätie"
        color="#00c853"
        label="Bike path"
        defaultChecked={true}
      />
      <LegendItem
        roadType="Yhdistetty pyörätie ja jalkakäytävä"
        color="#64dd17"
        label="Combined bike/pedestrian path"
        defaultChecked={true}
      />
      <LegendItem
        roadType="Pyöräkaista ajoradan reunassa"
        color="#ffd600"
        label="Bike lane on road"
        defaultChecked={true}
      />
      <LegendItem
        roadType="Puistoraitti"
        color="#00bfa5"
        label="Park route"
        defaultChecked={true}
      />
      <LegendItem
        roadType="Jalkakäytävä"
        color="#90a4ae"
        label="Sidewalk"
        defaultChecked={true}
      />
      <LegendItem
        roadType="Kokoojakatu"
        color="#ff6f00"
        label="Common use street"
        defaultChecked={true}
      />
      <LegendItem
        roadType="Pääkatu"
        color="#e65100"
        label="Main street"
        defaultChecked={true}
      />
      <LegendItem
        roadType="Tontti-/asunto-/liityntä-/pihakatu"
        color="#bcaaa4"
        label="Residential street"
        defaultChecked={true}
      />
      <hr />
      <div className="espoo-legend-counts">
        <input
          type="checkbox"
          id="bicycle-counts-toggle"
          defaultChecked={true}
        />
        <label htmlFor="bicycle-counts-toggle">
          <strong>Bicycle Counts (Red-Yellow)</strong>
        </label>
      </div>
      <hr />
      <strong>Kotikalliot:</strong>
      <div className="espoo-legend-item">
        <label>
          <input
            type="checkbox"
            id="kotikalliot-points-toggle"
            defaultChecked={true}
          />
          <span
            className="espoo-legend-swatch"
            style={{ backgroundColor: KOTIKALLIOT_COLORS["geologinen kohde"] }}
          ></span>
          Nature sites
        </label>
      </div>
      <div className="espoo-legend-item">
        <label>
          <input
            type="checkbox"
            id="kotikalliot-trails-toggle"
            defaultChecked={true}
          />
          <span
            className="espoo-legend-swatch"
            style={{ backgroundColor: KOTIKALLIOT_TRAIL_COLOR }}
          ></span>
          Nature trails
        </label>
      </div>
      <div className="espoo-legend-hint">Click routes to see details</div>
    </>
  );

  if (!isClient) {
    return <div className="map-tall">Loading map...</div>;
  }

  return (
    <>
      {" "}
      <div className="espoo-map">
        {isLoading && (
          <div className="espoo-map-loading">
            <div className="map-loader"></div>
            <div className="espoo-map-loading-text">Loading routes...</div>
          </div>
        )}

        <div ref={mapContainerRef} className="map map-tall" />
        <MapStyleSelector mapRef={mapRef} />
        {isDesktop && (
          <div className="espoo-legend espoo-legend-overlay">
            {legendContents}
          </div>
        )}
      </div>
      {!isDesktop && <div className="espoo-legend">{legendContents}</div>}
    </>
  );
}

function LegendItem({ roadType, color, label, defaultChecked }) {
  return (
    <div className="espoo-legend-item">
      <label>
        <input
          type="checkbox"
          data-road-type={roadType}
          defaultChecked={defaultChecked}
        />
        <span
          className="espoo-legend-swatch"
          style={{ backgroundColor: color }}
        ></span>
        {label}
      </label>
    </div>
  );
}
