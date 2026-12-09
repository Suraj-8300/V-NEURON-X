// V-NEURON - Frontend Script

// API configuration: respects injected window.PROJECT_CONFIG, localStorage override, or default relative URL
const API_BASE_URL = (typeof window !== 'undefined' && window.PROJECT_CONFIG?.apiBaseUrl) || 
    (typeof localStorage !== 'undefined' && localStorage.getItem('VNEURON_API_URL')) || 
    '';

// Global State
let map;
let baseLayers = {};
let originMarker = null;
let destinationMarker = null;
let routeLayersGroup = null;
let trackerMarker = null;
let landmarkLayer = null;
let metroLayer = null;

let currentScenario = 'off_peak';
let currentMode = 'all_modes';
let knownLandmarks = [];

const CARTO_API_KEY = 'cb1_4fhl_1_8fb9fd040c8200f6c33480ff';
const GEOAPIFY_API_KEY = '6181acc4a5fc465d81a6520fe11130b5';

// Real-Time GPS Tracking State
let routeCoords = [];
let watchId = null;
let accuracyCircle = null;
let liveDestCoords = null;
let isTracking = false;

// Initialize Web App
document.addEventListener("DOMContentLoaded", () => {
    initMap();
    loadStations();
    loadLandmarksDetailed();
    initEventListeners();
    if (typeof initMobileLayout === 'function') {
        initMobileLayout();
    }
});

// 1. Initialize Leaflet Map
function initMap() {
    // Center Nagpur
    map = L.map('map', {
        zoomControl: true,
        attributionControl: true
    }).setView([21.1458, 79.0882], 13);

    // CARTO Basemaps require an API key for raster tiles to remove the watermark.
    const lightTiles = L.tileLayer(`https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png?key=${CARTO_API_KEY}`, {
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors &copy; <a href="https://carto.com/attributions">CARTO</a>',
        subdomains: 'abcd',
        maxZoom: 20
    });

    const osmTiles = L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
    }).addTo(map);

    baseLayers = {
        "Street Map (OSM)": osmTiles,
        "Light Vector Map": lightTiles
    };

    // Initialize Layer Groups for overlays and add them to map by default
    metroLayer = L.layerGroup().addTo(map);
    landmarkLayer = L.layerGroup().addTo(map);

    const overlays = {
        "🚇 Metro Stations": metroLayer,
        "📍 Landmarks & Places": landmarkLayer
    };

    L.control.layers(baseLayers, overlays, { position: 'topright' }).addTo(map);
    
    // Group for holding route polylines
    routeLayersGroup = L.featureGroup().addTo(map);

    // Map Click Listener to select pins
    map.on('click', onMapClick);
}

const geocodedCache = new Map();
const queryCache = new Map();

function ensureAutocompleteStyles() {
    if (document.getElementById("vneuron-ac-styles")) return;
    const style = document.createElement("style");
    style.id = "vneuron-ac-styles";
    style.textContent = `
        .input-wrapper { position: relative; }
        .vneuron-ac-dropdown {
            position: absolute;
            top: calc(100% + 4px);
            left: 0;
            right: 0;
            background: #ffffff;
            border: 1px solid #e2e8f0;
            border-radius: 10px;
            box-shadow: 0 12px 28px rgba(15, 23, 42, 0.16);
            max-height: 240px;
            overflow-y: auto;
            z-index: 9999;
            display: none;
        }
        .vneuron-ac-dropdown.open { display: block; }
        .vneuron-ac-item {
            padding: 9px 12px;
            cursor: pointer;
            border-bottom: 1px solid #f1f5f9;
            display: flex;
            flex-direction: column;
            gap: 2px;
        }
        .vneuron-ac-item:last-child { border-bottom: none; }
        .vneuron-ac-item:hover, .vneuron-ac-item.active { background: #eff6ff; }
        .vneuron-ac-title {
            font-size: 13px;
            font-weight: 600;
            color: #0f172a;
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
        }
        .vneuron-ac-sub {
            font-size: 11px;
            color: #64748b;
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
        }
    `;
    document.head.appendChild(style);
}

async function searchNagpurGeoapify(query, signal) {
    const q = query.trim();
    if (q.length < 2) return [];
    const cacheKey = `geo:${q.toLowerCase()}`;
    if (queryCache.has(cacheKey)) {
        return queryCache.get(cacheKey);
    }

    const params = new URLSearchParams({
        text: q,
        filter: "rect:78.75,20.85,79.35,21.38",
        bias: "proximity:79.0882,21.1458",
        limit: "8",
        format: "json",
        lang: "en",
        apiKey: GEOAPIFY_API_KEY
    });
    const timeoutSignal = AbortSignal.timeout ? AbortSignal.timeout(3500) : undefined;
    const combinedSignal = signal && timeoutSignal && AbortSignal.any
        ? AbortSignal.any([signal, timeoutSignal])
        : (signal || timeoutSignal);

    const res = await fetch(`https://api.geoapify.com/v1/geocode/autocomplete?${params.toString()}`, {
        signal: combinedSignal
    });
    if (!res.ok) return [];
    const data = await res.json();
    const items = Array.isArray(data.results) ? data.results : [];
    const mapped = items.map(item => {
        const title = item.address_line1 || item.name || item.formatted || "";
        const subArea = item.suburb || item.district || item.city || "Nagpur";
        const kind = item.result_type ? item.result_type.replace(/_/g, " ") : "";
        const label = title && subArea && !title.toLowerCase().includes(subArea.toLowerCase())
            ? `${title}, ${subArea}`
            : (title || item.formatted || "");
        const coords = `${parseFloat(item.lat).toFixed(6)}, ${parseFloat(item.lon).toFixed(6)}`;
        if (label) geocodedCache.set(label.toLowerCase(), coords);
        return {
            label: label || coords,
            sub: [kind, item.address_line2 || subArea].filter(Boolean).join(" · "),
            coords,
            isKnown: false
        };
    });
    queryCache.set(cacheKey, mapped);
    return mapped;
}

async function searchNagpurNominatim(query, signal) {
    const q = query.trim();
    if (q.length < 2) return [];
    const cacheKey = `nom:${q.toLowerCase()}`;
    if (queryCache.has(cacheKey)) {
        return queryCache.get(cacheKey);
    }

    const params = new URLSearchParams({
        format: "jsonv2",
        q: q.toLowerCase().includes("nagpur") ? q : `${q}, Nagpur`,
        countrycodes: "in",
        viewbox: "78.75,20.85,79.35,21.38",
        bounded: "1",
        limit: "7",
        "accept-language": "en"
    });
    const timeoutSignal = AbortSignal.timeout ? AbortSignal.timeout(3500) : undefined;
    const combinedSignal = signal && timeoutSignal && AbortSignal.any
        ? AbortSignal.any([signal, timeoutSignal])
        : (signal || timeoutSignal);

    const res = await fetch(`https://nominatim.openstreetmap.org/search?${params.toString()}`, {
        signal: combinedSignal
    });
    const items = res.ok ? await res.json() : [];
    const mapped = (Array.isArray(items) ? items : []).map(item => {
        const shortLabel = (item.display_name || "").split(",").slice(0, 3).join(",").trim();
        const coords = `${parseFloat(item.lat).toFixed(6)}, ${parseFloat(item.lon).toFixed(6)}`;
        if (shortLabel) geocodedCache.set(shortLabel.toLowerCase(), coords);
        return {
            label: shortLabel || coords,
            sub: item.type ? `${item.type.replace(/_/g, " ")} · Nagpur` : "Nagpur",
            coords,
            isKnown: false
        };
    });
    queryCache.set(cacheKey, mapped);
    return mapped;
}

function getLocalLandmarkMatches(query) {
    const qLower = query.trim().toLowerCase();
    if (qLower.length < 2) return [];
    const tokens = qLower.split(/\s+/).filter(Boolean);
    return knownLandmarks
        .filter(s => {
            const sl = s.toLowerCase();
            return sl.includes(qLower) || tokens.every(t => sl.includes(t));
        })
        .slice(0, 5)
        .map(s => {
            const sl = s.toLowerCase();
            const isStation = /\b(station|metro|railway|interchange|junction)\b/.test(sl);
            return {
                label: s,
                sub: isStation ? "Station / Transit Stop" : "Landmark",
                coords: null,
                isKnown: true,
                isStation
            };
        });
}

function mergePlaceResults(query, localHits, remoteHits) {
    const qLower = query.trim().toLowerCase();
    const wantsStation = /\b(station|metro|railway|rail|interchange)\b/.test(qLower);

    // Prioritize Geoapify places/localities above transit stations unless user asks for a station
    const ordered = wantsStation
        ? [...localHits, ...remoteHits]
        : [
            ...remoteHits.filter(r => !/\b(station|railway)\b/i.test(r.label)),
            ...localHits.filter(l => !l.isStation),
            ...remoteHits.filter(r => /\b(station|railway)\b/i.test(r.label)),
            ...localHits.filter(l => l.isStation)
        ];

    const seen = new Set();
    const merged = [];
    for (const item of ordered) {
        const key = item.label.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        merged.push(item);
        if (merged.length >= 8) break;
    }
    return merged;
}

async function searchNagpurPlaces(query, signal) {
    const q = query.trim();
    if (q.length < 2) return [];
    const localHits = getLocalLandmarkMatches(q);
    let remoteHits = [];
    try {
        remoteHits = await searchNagpurGeoapify(q, signal);
    } catch (e) {
        if (e && e.name === "AbortError") throw e;
        console.warn("Geoapify search failed, falling back to Nominatim:", e);
    }
    if (remoteHits.length === 0) {
        try {
            remoteHits = await searchNagpurNominatim(q, signal);
        } catch (e) {
            if (e && e.name === "AbortError") throw e;
            console.warn("Nominatim search failed:", e);
        }
    }
    return mergePlaceResults(q, localHits, remoteHits);
}

async function resolveLocationForRoute(rawValue, isOrigin) {
    const val = rawValue.trim();
    if (/^-?\d+(\.\d+)?\s*,\s*-?\d+(\.\d+)?$/.test(val)) {
        return val;
    }
    if (knownLandmarks.some(s => s.toLowerCase() === val.toLowerCase())) {
        return val;
    }
    let coords = geocodedCache.get(val.toLowerCase());
    if (!coords) {
        const results = await searchNagpurPlaces(val);
        const withCoords = results.find(r => r.coords);
        if (withCoords) {
            coords = withCoords.coords;
            geocodedCache.set(val.toLowerCase(), coords);
        }
    }
    if (coords) {
        const [lat, lon] = coords.split(",").map(Number);
        if (!Number.isNaN(lat) && !Number.isNaN(lon)) {
            if (isOrigin) setOriginMarker([lat, lon]);
            else setDestinationMarker([lat, lon]);
        }
        return coords;
    }
    return val;
}

// 2. Fetch autocomplete landmarks
async function loadStations() {
    try {
        const response = await fetch(API_BASE_URL + '/api/stations');
        knownLandmarks = await response.json();
    } catch (e) {
        console.error("Failed to load known landmarks: ", e);
    }
}

// Event Listeners setup
function initEventListeners() {
    ensureAutocompleteStyles();
    const inputs = ['origin', 'destination'];

    inputs.forEach(id => {
        const el = document.getElementById(id);
        if (!el) return;
        const isOrigin = id === 'origin';
        el.removeAttribute('list');
        el.setAttribute('autocomplete', 'off');

        const dropdown = document.createElement('div');
        dropdown.className = 'vneuron-ac-dropdown';
        el.parentElement.appendChild(dropdown);

        let debounceTimer = null;
        let activeController = null;
        let activeIdx = -1;
        let currentItems = [];

        function closeDropdown() {
            dropdown.classList.remove('open');
            activeIdx = -1;
        }

        function selectItem(item) {
            if (item.isCurrentLocation) {
                closeDropdown();
                useCurrentLocation(id);
                return;
            }
            el.value = item.label;
            closeDropdown();
            if (item.coords) {
                geocodedCache.set(item.label.toLowerCase(), item.coords);
                const [lat, lon] = item.coords.split(',').map(Number);
                if (!Number.isNaN(lat) && !Number.isNaN(lon)) {
                    if (isOrigin) setOriginMarker([lat, lon]);
                    else setDestinationMarker([lat, lon]);
                    map.panTo([lat, lon]);
                }
            }
        }

        function renderDropdown(items) {
            currentItems = items;
            activeIdx = -1;
            dropdown.innerHTML = '';
            if (!items || items.length === 0) {
                closeDropdown();
                return;
            }
            items.forEach((item, idx) => {
                const row = document.createElement('div');
                row.className = 'vneuron-ac-item';
                const title = document.createElement('div');
                title.className = 'vneuron-ac-title';
                title.textContent = item.label;
                const sub = document.createElement('div');
                sub.className = 'vneuron-ac-sub';
                sub.textContent = item.sub || 'Nagpur';
                row.appendChild(title);
                row.appendChild(sub);
                row.addEventListener('mousedown', (e) => {
                    e.preventDefault();
                    selectItem(item);
                });
                dropdown.appendChild(row);
            });
            dropdown.classList.add('open');
        }

        el.addEventListener('focus', () => {
            el.select();
            if (isOrigin && (!el.value.trim() || el.value.trim().length < 2)) {
                renderDropdown([{
                    label: "Use My Current Location",
                    sub: "Detect live GPS position",
                    coords: null,
                    isCurrentLocation: true
                }]);
            }
        });

        el.addEventListener('blur', () => {
            setTimeout(closeDropdown, 150);
        });

        el.addEventListener('keydown', (e) => {
            if (!dropdown.classList.contains('open') || currentItems.length === 0) return;
            const rows = dropdown.querySelectorAll('.vneuron-ac-item');
            if (e.key === 'ArrowDown') {
                e.preventDefault();
                activeIdx = (activeIdx + 1) % currentItems.length;
                rows.forEach((r, i) => r.classList.toggle('active', i === activeIdx));
            } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                activeIdx = (activeIdx - 1 + currentItems.length) % currentItems.length;
                rows.forEach((r, i) => r.classList.toggle('active', i === activeIdx));
            } else if (e.key === 'Enter' && activeIdx >= 0) {
                e.preventDefault();
                selectItem(currentItems[activeIdx]);
            } else if (e.key === 'Escape') {
                closeDropdown();
            }
        });

        el.addEventListener('input', () => {
            clearTimeout(debounceTimer);
            if (activeController) {
                activeController.abort();
                activeController = null;
            }
            const val = el.value.trim();
            if (val.length < 2 || /^-?\d+(\.\d+)?\s*,\s*-?\d+(\.\d+)?$/.test(val)) {
                closeDropdown();
                return;
            }
            // Show local matches immediately (0ms)
            const localNow = getLocalLandmarkMatches(val);
            if (localNow.length > 0) {
                renderDropdown(localNow);
            }
            debounceTimer = setTimeout(async () => {
                activeController = new AbortController();
                try {
                    const hits = await searchNagpurPlaces(val, activeController.signal);
                    if (document.activeElement === el) {
                        renderDropdown(hits);
                    }
                } catch (err) {
                    if (!err || err.name !== 'AbortError') {
                        console.warn("Autocomplete error:", err);
                    }
                }
            }, 250);
        });
    });
}

// Map Click coordinate Snapping
async function reverseGeocodeLabel(lat, lon) {
    try {
        const res = await fetch(
            `https://api.geoapify.com/v1/geocode/reverse?lat=${lat}&lon=${lon}&format=json&apiKey=${GEOAPIFY_API_KEY}`,
            { signal: AbortSignal.timeout ? AbortSignal.timeout(3000) : undefined }
        );
        if (res.ok) {
            const data = await res.json();
            const r = data.results && data.results[0];
            if (r) {
                const name = r.address_line1 || r.suburb || r.district || r.city;
                const area = r.suburb || r.city || "Nagpur";
                if (name) {
                    return name.toLowerCase().includes(area.toLowerCase()) ? name : `${name}, ${area}`;
                }
            }
        }
    } catch (e) {
        console.warn("Reverse geocode failed:", e);
    }
    return "My Current Location";
}

function useCurrentLocation(targetId = 'origin') {
    if (!navigator.geolocation) {
        alert("Geolocation is not supported by your browser.");
        return;
    }
    const btn = document.getElementById("btn-current-location");
    const inputEl = document.getElementById(targetId);
    if (btn) btn.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin"></i>';

    navigator.geolocation.getCurrentPosition(
        async (pos) => {
            const lat = parseFloat(pos.coords.latitude.toFixed(6));
            const lon = parseFloat(pos.coords.longitude.toFixed(6));
            const coordsStr = `${lat}, ${lon}`;
            const label = await reverseGeocodeLabel(lat, lon);

            geocodedCache.set(label.toLowerCase(), coordsStr);
            if (inputEl) inputEl.value = label;

            if (targetId === 'origin') {
                setOriginMarker([lat, lon]);
            } else {
                setDestinationMarker([lat, lon]);
            }
            map.setView([lat, lon], Math.max(map.getZoom(), 14));
            if (btn) btn.innerHTML = '<i class="fa-solid fa-crosshairs"></i>';

            const destEl = document.getElementById("destination");
            if (targetId === 'origin' && destEl && destEl.value.trim()) {
                calculateRoute();
            }
        },
        (err) => {
            if (btn) btn.innerHTML = '<i class="fa-solid fa-crosshairs"></i>';
            alert(`Unable to get current location: ${err.message}`);
        },
        { enableHighAccuracy: true, timeout: 10000, maximumAge: 5000 }
    );
}

function swapLocations() {
    const originEl = document.getElementById("origin");
    const destEl = document.getElementById("destination");
    if (!originEl || !destEl) return;

    const tmpVal = originEl.value;
    originEl.value = destEl.value;
    destEl.value = tmpVal;

    const origLatLng = originMarker ? originMarker.getLatLng() : null;
    const destLatLng = destinationMarker ? destinationMarker.getLatLng() : null;

    if (origLatLng && destLatLng) {
        setOriginMarker([destLatLng.lat, destLatLng.lng]);
        setDestinationMarker([origLatLng.lat, origLatLng.lng]);
    } else if (origLatLng && !destLatLng) {
        setDestinationMarker([origLatLng.lat, origLatLng.lng]);
        map.removeLayer(originMarker);
        originMarker = null;
    } else if (!origLatLng && destLatLng) {
        setOriginMarker([destLatLng.lat, destLatLng.lng]);
        map.removeLayer(destinationMarker);
        destinationMarker = null;
    }

    if (originEl.value.trim() && destEl.value.trim()) {
        calculateRoute();
    }
}

function onMapClick(e) {
    const lat = parseFloat(e.latlng.lat.toFixed(6));
    const lon = parseFloat(e.latlng.lng.toFixed(6));
    const coordStr = `${lat}, ${lon}`;

    const originInput = document.getElementById("origin");
    const destInput = document.getElementById("destination");

    // Click fills empty fields first, or active fields, or overrides destination
    if (!originInput.value) {
        originInput.value = coordStr;
        setOriginMarker([lat, lon]);
    } else if (!destInput.value) {
        destInput.value = coordStr;
        setDestinationMarker([lat, lon]);
        // Auto-calculate when destination is clicked/set
        calculateRoute();
    } else {
        // Override destination
        destInput.value = coordStr;
        setDestinationMarker([lat, lon]);
        calculateRoute();
    }
}

function setOriginMarker(coords) {
    if (originMarker) {
        originMarker.setLatLng(coords);
    } else {
        originMarker = L.marker(coords, {
            draggable: true,
            icon: L.divIcon({
                className: 'custom-pin-origin',
                html: '<div style="background:#2563eb; width:22px; height:22px; border-radius:50%; border:3px solid white; box-shadow:0 2px 8px rgba(0,0,0,0.3); display:flex; align-items:center; justify-content:center; color:white; font-size:10px;"><i class="fa-solid fa-play"></i></div>',
                iconSize: [22, 22],
                iconAnchor: [11, 11]
            })
        }).addTo(map);

        originMarker.on('dragend', function (event) {
            const marker = event.target;
            const position = marker.getLatLng();
            document.getElementById("origin").value = `${position.lat.toFixed(6)}, ${position.lng.toFixed(6)}`;
            calculateRoute();
        });
    }
}

function setDestinationMarker(coords) {
    if (destinationMarker) {
        destinationMarker.setLatLng(coords);
    } else {
        destinationMarker = L.marker(coords, {
            draggable: true,
            icon: L.divIcon({
                className: 'custom-pin-dest',
                html: '<div style="background:#ef4444; width:22px; height:22px; border-radius:50%; border:3px solid white; box-shadow:0 2px 8px rgba(0,0,0,0.3); display:flex; align-items:center; justify-content:center; color:white; font-size:10px;"><i class="fa-solid fa-flag"></i></div>',
                iconSize: [22, 22],
                iconAnchor: [11, 11]
            })
        }).addTo(map);

        destinationMarker.on('dragend', function (event) {
            const marker = event.target;
            const position = marker.getLatLng();
            document.getElementById("destination").value = `${position.lat.toFixed(6)}, ${position.lng.toFixed(6)}`;
            calculateRoute();
        });
    }
}

// Time Scenario toggles
function setScenario(scen) {
    currentScenario = scen;
    document.getElementById("btn-off-peak").classList.toggle("active", scen === 'off_peak');
    document.getElementById("btn-peak").classList.toggle("active", scen === 'peak');
    
    // Recalculate if route is already drawn
    if (document.getElementById("origin").value && document.getElementById("destination").value) {
        calculateRoute();
    }
}

// Mode Selection toggles
function setMode(mode) {
    currentMode = mode;
    document.getElementById("btn-all-modes").classList.toggle("active", mode === 'all_modes');
    document.getElementById("btn-road-only").classList.toggle("active", mode === 'road_only');
    
    if (document.getElementById("origin").value && document.getElementById("destination").value) {
        calculateRoute();
    }
}

// 3. Trigger Routing calculation API
async function calculateRoute() {
    const originVal = document.getElementById("origin").value.trim();
    const destVal = document.getElementById("destination").value.trim();

    if (!originVal || !destVal) {
        alert("Please enter both Start and Destination points.");
        return;
    }

    // Set UI loading state
    const calcBtn = document.getElementById("btn-calculate");
    calcBtn.disabled = true;
    calcBtn.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin"></i> Calculating...';

    try {
        const [resolvedOrigin, resolvedDest] = await Promise.all([
            resolveLocationForRoute(originVal, true),
            resolveLocationForRoute(destVal, false)
        ]);

        const response = await fetch(API_BASE_URL + '/api/route', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                origin: resolvedOrigin,
                destination: resolvedDest,
                scenario: currentScenario,
                mode: currentMode
            })
        });

        const result = await response.json();
        
        if (result.error) {
            alert(result.error);
            resetRouteState();
        } else {
            drawRoute(result, originVal, destVal);
        }
    } catch (e) {
        console.error(e);
        alert("Error connecting to V-NEURON routing service.");
    } finally {
        calcBtn.disabled = false;
        calcBtn.innerHTML = 'Calculate Route';
    }
}

function resetRouteState() {
    routeLayersGroup.clearLayers();
    routeCoords = [];
    resetTracking();
    document.getElementById("route-details").classList.add("hidden");
    document.getElementById("simulator-panel").classList.add("hidden");
}

// 4. Render Route on Leaflet Map
function drawRoute(data, originLabel, destLabel) {
    // Clean old path drawings
    routeLayersGroup.clearLayers();
    resetTracking();

    routeCoords = data.path_coords;
    liveDestCoords = Array.isArray(data.destination_coords) ? data.destination_coords : null;

    // Ensure markers are placed at exact resolved locations
    setOriginMarker(data.origin_coords);
    setDestinationMarker(data.destination_coords);

    // Keep the user's searched/selected place keywords instead of overwriting with raw coordinates
    const isCoordStr = (s) => /^-?\d+(\.\d+)?\s*,\s*-?\d+(\.\d+)?$/.test(String(s || '').trim());
    document.getElementById("origin").value = (originLabel && !isCoordStr(originLabel)) ? originLabel : data.origin_name;
    document.getElementById("destination").value = (destLabel && !isCoordStr(destLabel)) ? destLabel : data.destination_name;

    // Draw color-coded polylines per segment (proportional coordinate slicing)
    let remainingCoords = [...routeCoords];
    
    // Draw base line for the entire route
    const basePolyline = L.polyline(routeCoords, {
        color: '#94a3b8',
        weight: 8,
        opacity: 0.4
    }).addTo(routeLayersGroup);

    // Draw the active color-coded overlay path
    // We will segment the polyline. To do this, let's compute coordinates for each segment.
    // We can estimate coordinate count proportional to distance, or backend can provide segments coordinates.
    // Let's do a sliding window of coordinates matching segment distances.
    // Since coordinates are ordered, we can map segments directly to segments coordinates.
    // To be perfectly accurate and simple: we draw the overall polyline color-coded based on transit modes.
    // Since we want high-end styling, let's slice routeCoords into matching sub-lines.
    // Let's map each edge coordinate. In server.py, we have segment-specific properties.
    // Let's draw segment lines:
    let startIdx = 0;
    
    data.segments.forEach(seg => {
        // Estimate number of points in segment. We divide total routeCoords length proportionally
        // to segment distance. This is an approximation but works beautifully for rendering!
        const totalDist = (data.total_distance_km || 0) * 1000; // m
        const segDist = (seg.length_km || 0) * 1000; // m
        
        let pointCount = totalDist > 0 ? Math.round((segDist / totalDist) * routeCoords.length) : 2;
        if (pointCount < 2) pointCount = 2;
        
        let endIdx = startIdx + pointCount;
        if (endIdx > routeCoords.length) endIdx = routeCoords.length;
        if (startIdx >= routeCoords.length - 1) return;

        const segCoords = routeCoords.slice(startIdx, endIdx);
        startIdx = endIdx - 1; // overlap by 1 point to avoid visual gaps

        if (segCoords.length < 2) return;

        let pathColor = '#3b82f6'; // Road
        let isDashed = false;
        let lineWeight = 6;

        if (seg.mode === 'Walk') {
            pathColor = '#f59e0b'; // Walk
            isDashed = true;
            lineWeight = 4;
        } else if (seg.mode === 'Metro') {
            lineWeight = 8;
            if (seg.name.includes("Orange Line")) {
                pathColor = '#f97316';
            } else if (seg.name.includes("Aqua Line")) {
                pathColor = '#06b6d4';
            } else {
                pathColor = '#10b981';
            }
        }

        const poly = L.polyline(segCoords, {
            color: pathColor,
            weight: lineWeight,
            opacity: 0.9,
            dashArray: isDashed ? '5, 8' : null,
            lineJoin: 'round',
            lineCap: 'round'
        }).addTo(routeLayersGroup);
        
        poly.bindPopup(`<b>${seg.mode} Segment</b><br>${seg.name}<br>${seg.length_km} km | ${seg.time_min} mins`);
    });

    // Fit map bounds
    map.fitBounds(basePolyline.getBounds(), { padding: [40, 40] });

    // 5. Update UI Panels
    document.getElementById("detail-distance").innerText = `${Number(data.total_distance_km || 0).toFixed(2)} km`;
    document.getElementById("detail-time").innerText = `${data.total_time_min} mins`;

    // Populate modes row
    const modesList = document.getElementById("detail-modes-list");
    modesList.innerHTML = "";
    
    data.segments.forEach((seg, idx) => {
        if (idx > 0) {
            const separator = document.createElement("span");
            separator.className = "mode-separator";
            separator.innerHTML = '<i class="fa-solid fa-chevron-right"></i>';
            modesList.appendChild(separator);
        }

        const badge = document.createElement("div");
        let badgeClass = "road";
        let iconClass = "fa-car";
        
        if (seg.mode === 'Walk') {
            badgeClass = "walk";
            iconClass = "fa-walking";
        } else if (seg.mode === 'Metro') {
            badgeClass = "metro";
            iconClass = "fa-subway";
        }

        badge.className = `mode-badge ${badgeClass}`;
        badge.innerHTML = `<i class="fa-solid ${iconClass}"></i> ${seg.mode}`;
        modesList.appendChild(badge);
    });

    // Populate step directions list
    const dirContainer = document.getElementById("step-directions");
    dirContainer.innerHTML = "";
    
    data.segments.forEach((seg, idx) => {
        const step = document.createElement("div");
        step.className = "direction-step";

        let icon = "fa-car";
        let iconClass = "road";
        if (seg.mode === 'Walk') { icon = "fa-walking"; iconClass = "walk"; }
        if (seg.mode === 'Metro') { icon = "fa-subway"; iconClass = "metro"; }

        step.innerHTML = `
            <div class="step-icon ${iconClass}">
                <i class="fa-solid ${icon}"></i>
            </div>
            <div class="step-text">
                <strong>${seg.mode}</strong>: ${seg.name}
            </div>
            <div class="step-meta">
                ${seg.length_km} km<br>
                ${seg.time_min} mins
            </div>
        `;
        dirContainer.appendChild(step);
    });

    document.getElementById("route-details").classList.remove("hidden");
    document.getElementById("simulator-panel").classList.remove("hidden");
    
    // Auto-switch to route tab on mobile so the user sees results immediately
    if (window.innerWidth < 768 && typeof activeMobileTab !== 'undefined' && activeMobileTab !== 'chat') {
        switchMobileTab('route');
    }
}

// 6. Real-Time GPS Location Tracking
function toggleTracking() {
    if (!navigator.geolocation) {
        alert("Real-time GPS tracking is not supported by your browser.");
        return;
    }

    const playBtn = document.getElementById("btn-track-play");
    const statusEl = document.getElementById("live-tracking-status");

    if (isTracking) {
        resetTracking();
        return;
    }

    isTracking = true;
    playBtn.innerHTML = '<i class="fa-solid fa-pause"></i> Pause Live Tracking';
    playBtn.classList.add("paused");
    if (statusEl) statusEl.innerText = "Acquiring live GPS signal...";

    watchId = navigator.geolocation.watchPosition(
        (pos) => {
            const lat = pos.coords.latitude;
            const lon = pos.coords.longitude;
            const accuracy = Math.round(pos.coords.accuracy || 0);
            const currentCoords = [lat, lon];

            if (!trackerMarker) {
                trackerMarker = L.marker(currentCoords, {
                    icon: L.divIcon({
                        className: 'custom-pin-tracker',
                        html: '<div style="background:#2563eb; width:18px; height:18px; border-radius:50%; border:3px solid white; box-shadow:0 0 12px rgba(37,99,235,0.85);"></div>',
                        iconSize: [18, 18],
                        iconAnchor: [9, 9]
                    })
                }).addTo(map);
            } else {
                trackerMarker.setLatLng(currentCoords);
            }

            if (!accuracyCircle) {
                accuracyCircle = L.circle(currentCoords, {
                    radius: accuracy,
                    color: '#3b82f6',
                    fillColor: '#3b82f6',
                    fillOpacity: 0.12,
                    weight: 1
                }).addTo(map);
            } else {
                accuracyCircle.setLatLng(currentCoords);
                accuracyCircle.setRadius(accuracy);
            }

            map.panTo(currentCoords);

            let remainingText = "";
            if (liveDestCoords && liveDestCoords.length === 2) {
                const remKm = map.distance(currentCoords, liveDestCoords) / 1000;
                remainingText = ` • ${remKm.toFixed(2)} km to destination`;
                if (remKm < 0.05) {
                    remainingText = " • Arrived near destination!";
                }
            }
            if (statusEl) {
                statusEl.innerText = `Live GPS active (±${accuracy} m)${remainingText}`;
            }
        },
        (err) => {
            if (statusEl) {
                statusEl.innerText = `GPS error: ${err.message}`;
            }
        },
        { enableHighAccuracy: true, maximumAge: 2000, timeout: 10000 }
    );
}

function resetTracking() {
    isTracking = false;
    if (watchId !== null && navigator.geolocation) {
        navigator.geolocation.clearWatch(watchId);
        watchId = null;
    }

    if (trackerMarker) {
        map.removeLayer(trackerMarker);
        trackerMarker = null;
    }
    if (accuracyCircle) {
        map.removeLayer(accuracyCircle);
        accuracyCircle = null;
    }

    const playBtn = document.getElementById("btn-track-play");
    if (playBtn) {
        playBtn.innerHTML = '<i class="fa-solid fa-satellite-dish"></i> Start Live Tracking';
        playBtn.classList.remove("paused");
    }
    const statusEl = document.getElementById("live-tracking-status");
    if (statusEl) {
        statusEl.innerText = "GPS ready — tap Start Live Tracking to follow your real-time position.";
    }
}

// Helper to escape HTML to prevent XSS in chat messages
function escapeHTML(text) {
    return text
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#039;");
}

// Helper to parse basic markdown bold (**text**), italics (*text*), and inline code (`text`)
function parseMarkdown(text) {
    let formatted = text;
    formatted = formatted.replace(/\*\*(.*?)\*\*/g, "<strong>$1</strong>");
    formatted = formatted.replace(/\*(.*?)\*/g, "<em>$1</em>");
    formatted = formatted.replace(/`(.*?)`/g, "<code>$1</code>");
    return formatted;
}

// 7. Chatbot UI Logic
function toggleChatCollapse() {
    const chatPanel = document.getElementById("chat-panel");
    chatPanel.classList.toggle("collapsed");
}

function handleChatKey(e) {
    if (e.key === "Enter") {
        sendChatMessage();
    }
}

async function sendChatMessage() {
    const inputEl = document.getElementById("chat-input");
    const messageText = inputEl.value.trim();
    if (!messageText) return;

    // Append User message (escaped)
    appendMessage(escapeHTML(messageText), "user");
    inputEl.value = "";

    // Show bot typing indicator
    const typingBubble = appendMessage('<i class="fa-solid fa-ellipsis fa-fade"></i>', "bot typing");

    try {
        const response = await fetch(API_BASE_URL + '/api/chat', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ message: messageText })
        });
        
        const result = await response.json();
        
        // Remove typing bubble
        typingBubble.remove();

        // Parse markdown and convert newlines in response to HTML breaks
        const formattedResponse = parseMarkdown(result.response).replace(/\n/g, "<br>");
        appendMessage(formattedResponse, "bot");

        // If route was parsed and calculated successfully, update map & controls
        if (result.route_data) {
            // Sync scenario selection UI
            const scenario = result.route_data.scenario || "off_peak";
            const mode = result.route_data.mode || "all_modes";
            
            // Force local variables sync and button selection sync
            currentScenario = scenario;
            document.getElementById("btn-off-peak").classList.toggle("active", scenario === 'off_peak');
            document.getElementById("btn-peak").classList.toggle("active", scenario === 'peak');

            currentMode = mode;
            document.getElementById("btn-all-modes").classList.toggle("active", mode === 'all_modes');
            document.getElementById("btn-road-only").classList.toggle("active", mode === 'road_only');

            drawRoute(result.route_data);
        }
    } catch (e) {
        console.error(e);
        typingBubble.remove();
        appendMessage("Sorry, I encountered an issue processing your chat message.", "bot");
    }
}

function appendMessage(text, sender) {
    const messagesContainer = document.getElementById("chat-messages");
    const msgElement = document.createElement("div");
    msgElement.className = `message ${sender}`;
    msgElement.innerHTML = text;
    messagesContainer.appendChild(msgElement);
    
    // Auto-scroll chat to bottom
    messagesContainer.scrollTop = messagesContainer.scrollHeight;
    
    return msgElement;
}

// 4. Fetch detailed landmarks and render them on map
async function loadLandmarksDetailed() {
    try {
        const url = (typeof API_BASE_URL !== 'undefined' ? API_BASE_URL : '') + '/api/landmarks/detailed';
        const response = await fetch(url);
        const landmarks = await response.json();
        
        landmarks.forEach(item => {
            if (item.type === 'metro') {
                const marker = L.circleMarker(item.coords, {
                    radius: 6,
                    fillColor: '#f97316', // Orange for Metro
                    color: '#ffffff',
                    weight: 2,
                    opacity: 1,
                    fillOpacity: 0.9
                });
                
                marker.bindTooltip(item.name, {
                    direction: 'top',
                    offset: [0, -5]
                });
                
                marker.bindPopup(`
                    <div style="font-family: sans-serif; font-size: 13px; line-height: 1.4;">
                        <strong>🚇 ${item.name}</strong><br/>
                        <span style="color: #666; font-size: 11px;">Nagpur Metro Station</span><br/><br/>
                        <button onclick="window.setStartLocation(${item.coords[0]}, ${item.coords[1]}, '${item.name.replace(/'/g, "\\'")}')" style="background:#2563eb; color:white; border:none; padding:4px 8px; border-radius:4px; cursor:pointer; font-size:11px; margin-right:5px; font-weight:bold;">Set Start</button>
                        <button onclick="window.setDestLocation(${item.coords[0]}, ${item.coords[1]}, '${item.name.replace(/'/g, "\\'")}')" style="background:#ef4444; color:white; border:none; padding:4px 8px; border-radius:4px; cursor:pointer; font-size:11px; font-weight:bold;">Set End</button>
                    </div>
                `);
                
                metroLayer.addLayer(marker);
            } else {
                const marker = L.circleMarker(item.coords, {
                    radius: 5,
                    fillColor: '#3b82f6', // Blue for Landmarks
                    color: '#ffffff',
                    weight: 1.5,
                    opacity: 1,
                    fillOpacity: 0.8
                });
                
                marker.bindTooltip(item.name, {
                    direction: 'top',
                    offset: [0, -4]
                });
                
                marker.bindPopup(`
                    <div style="font-family: sans-serif; font-size: 13px; line-height: 1.4;">
                        <strong>📍 ${item.name}</strong><br/>
                        <span style="color: #666; font-size: 11px;">Landmark / Place</span><br/><br/>
                        <button onclick="window.setStartLocation(${item.coords[0]}, ${item.coords[1]}, '${item.name.replace(/'/g, "\\'")}')" style="background:#2563eb; color:white; border:none; padding:4px 8px; border-radius:4px; cursor:pointer; font-size:11px; margin-right:5px; font-weight:bold;">Set Start</button>
                        <button onclick="window.setDestLocation(${item.coords[0]}, ${item.coords[1]}, '${item.name.replace(/'/g, "\\'")}')" style="background:#ef4444; color:white; border:none; padding:4px 8px; border-radius:4px; cursor:pointer; font-size:11px; font-weight:bold;">Set End</button>
                    </div>
                `);
                
                landmarkLayer.addLayer(marker);
            }
        });
    } catch (e) {
        console.error("Failed to load detailed landmarks: ", e);
    }
}

// Global setter helpers for popup buttons
window.setStartLocation = function(lat, lon, name) {
    document.getElementById("origin").value = name;
    setOriginMarker([lat, lon]);
    map.closePopup();
};

window.setDestLocation = function(lat, lon, name) {
    document.getElementById("destination").value = name;
    setDestinationMarker([lat, lon]);
    map.closePopup();
    calculateRoute();
};

// ============================================================================
// Mobile Responsive UI helpers
// ============================================================================
let activeMobileTab = 'map';

window.switchMobileTab = function(tab) {
    activeMobileTab = tab;
    
    // Update nav items active state
    const navItems = document.querySelectorAll('.mobile-nav-bar .nav-item');
    navItems.forEach(item => {
        const onclickAttr = item.getAttribute('onclick') || '';
        const isCurrent = onclickAttr.includes(`'${tab}'`);
        item.classList.toggle('active', isCurrent);
    });

    const leftSidebar = document.querySelector('.left-sidebar');
    const chatPanel = document.getElementById('chat-panel');
    
    if (window.innerWidth < 768) {
        if (tab === 'map') {
            if (leftSidebar) leftSidebar.classList.add('mobile-hidden');
            if (chatPanel) chatPanel.classList.add('mobile-hidden');
        } else if (tab === 'route') {
            if (leftSidebar) leftSidebar.classList.remove('mobile-hidden');
            if (chatPanel) chatPanel.classList.add('mobile-hidden');
        } else if (tab === 'chat') {
            if (leftSidebar) leftSidebar.classList.add('mobile-hidden');
            if (chatPanel) chatPanel.classList.remove('mobile-hidden');
            if (chatPanel) chatPanel.classList.remove('collapsed');
        }
    }
};

window.initMobileLayout = function() {
    if (window.innerWidth < 768) {
        window.switchMobileTab(activeMobileTab);
    } else {
        const leftSidebar = document.querySelector('.left-sidebar');
        const chatPanel = document.getElementById('chat-panel');
        if (leftSidebar) leftSidebar.classList.remove('mobile-hidden');
        if (chatPanel) chatPanel.classList.remove('mobile-hidden');
    }
};

window.addEventListener('resize', () => {
    window.initMobileLayout();
});

