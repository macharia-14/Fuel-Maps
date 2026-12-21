/**
 * Map Manager
 * Handles all map operations including markers, routing, and interactions
 * Mobile-optimized with add-at-user-location feature
 */

const MapManager = {
    // Called via onerror on a brand logo <img> when the file 404s (missing
    // asset, bad path, etc). Swaps it for the same colored-initial fallback
    // used when there's no logoUrl at all, instead of a broken-image icon.
    handleLogoError(imgEl, initial, color, fontSize) {
        if (!imgEl || !imgEl.parentElement) return;
        imgEl.parentElement.style.background = color;
        imgEl.outerHTML = `<span style="font-size:${fontSize};font-weight:800;color:#fff;text-shadow:0 1px 2px rgba(0,0,0,0.4);">${initial}</span>`;
    },

    map: null,
    clusterGroup: null,
    _renderedVersion: null,
    _popupOpen: false,
    _refreshAfterPopup: false,
    _iconCache: {},
    markers: [],
    routingControl: null,
    userLocation: null,
    userLocationMarker: null,
    tempMarker: null,
    newStationLatLng: null,
    addStationMode: false,

    // Initialize the map
    init() {
        this.map = L.map('map', {
            zoomControl: false,
            tap: true, // Enable mobile tap
            touchZoom: true,
            dragging: true,
            zoomSnap: 0.5
        });

        // Focus on Kenya: fit the whole country, keep panning near it, and
        // allow only one zoom step out from the fitted view.
        const kenya = L.latLngBounds(CONFIG.map.kenyaBounds);
        this.map.fitBounds(kenya);
        this.map.setMaxBounds(kenya.pad(0.4));
        this.map.setMinZoom(Math.max(this.map.getZoom() - 1, 3));
        
        // Add tile layer
        L.tileLayer(CONFIG.map.tileLayer, {
            attribution: CONFIG.map.attribution,
            maxZoom: CONFIG.map.maxZoom
        }).addTo(this.map);

        // Add zoom control to bottom left
        L.control.zoom({
            position: 'bottomleft'
        }).addTo(this.map);

        // Cluster markers so only what's on screen at the current zoom costs
        // DOM nodes (and pulse animations). Neutral cluster color on
        // purpose: green/yellow already mean live/pending.
        // (No chunkedLoading: with a few hundred markers it isn't needed, and
        // a refresh landing mid-chunk could re-add stale markers.)
        const clusterOptions = {
            showCoverageOnHover: false,
            maxClusterRadius: 30,
            disableClusteringAtZoom: 7,
            animate: !L.Browser.mobile,
            iconCreateFunction: (cluster) => {
                const n = cluster.getChildCount();
                const size = n < 10 ? 38 : (n < 100 ? 44 : 52);
                return L.divIcon({
                    html: `<span>${n}</span>`,
                    className: 'fm-cluster',
                    iconSize: [size, size]
                });
            }
        };
        if (typeof L.markerClusterGroup === 'function') {
            this.clusterGroup = L.markerClusterGroup(clusterOptions).addTo(this.map);
        } else {
            // Cluster script didn't load (blocked/offline CDN): fall back to
            // plain markers so the map still works instead of dying in init().
            console.warn('leaflet.markercluster not loaded; showing unclustered markers.');
            this.clusterGroup = L.featureGroup().addTo(this.map);
            this.clusterGroup.addLayers = function (layers) { layers.forEach(l => this.addLayer(l)); return this; };
            this.clusterGroup.zoomToShowLayer = function (layer, cb) { if (cb) cb(); };
        }

        // Pause the pulse animations while the user is panning/zooming so
        // touch gestures get the whole frame budget.
        const mapEl = this.map.getContainer();
        ['movestart', 'zoomstart'].forEach(ev => this.map.on(ev, () => mapEl.classList.add('is-moving')));
        ['moveend', 'zoomend'].forEach(ev => this.map.on(ev, () => mapEl.classList.remove('is-moving')));

        this.map.on('popupopen', () => { this._popupOpen = true; });
        this.map.on('popupclose', () => {
            this._popupOpen = false;
            if (this._refreshAfterPopup) {
                this._refreshAfterPopup = false;
                // Let Leaflet finish closing before tearing markers down
                setTimeout(() => this.refreshMarkers({ onlyIfDataChanged: true }), 0);
            }
        });

        // Add map click handler
        this.map.on('click', (e) => this.handleMapClick(e));
        
        // Load all stations
        this.loadStations();
    },

    // Load all stations onto the map
    loadStations() {
        const allStations = DataManager.getAllStations();
        const customCount = DataManager.getCustomStations().length;
        const firstCustom = allStations.length - customCount;

        const layers = [];
        allStations.forEach((station, index) => {
            const marker = this.addStationMarker(station, index >= firstCustom);
            if (marker) layers.push(marker);
        });

        // One bulk add instead of hundreds of individual map additions
        this.clusterGroup.addLayers(layers);
        this._renderedVersion = DataManager._version;
    },

    // Add a station marker to the map
    addStationMarker(station, isCustom = false) {
        // Safety check: Don't attempt to render markers with invalid coordinates
        if (!station || isNaN(station.lat) || isNaN(station.lng) || station.lat === null || station.lng === null) {
            return;
        }

        const etimsStatus = DataManager.getEtimsStatus(station.lat, station.lng);
        const deviceInfo = DeviceManager.getDeviceInfo(station.lat, station.lng);
        
        // Apply filters
        if (!FilterManager.shouldShowStation(station, etimsStatus.status, deviceInfo)) {
            return;
        }
        
        const resolvedBrand = CONFIG.resolveBrand(station.brand);
        const color = CONFIG.brandColors[resolvedBrand] || CONFIG.brandColors['Independent'];
        const isLive = etimsStatus.status === 'live';
        const isPending = etimsStatus.status === 'pending';
        const logoUrl = CONFIG.brandLogos[resolvedBrand];

        // Icons depend only on brand + status, so build each combination
        // once and share it across every station that uses it.
        const iconKey = `${station.brand}|${etimsStatus.status}`;
        let icon = this._iconCache[iconKey];
        if (!icon) {
            // Status ring color
            const ringColor = isLive ? '#10B981' : (isPending ? '#F59E0B' : 'transparent');
            const borderColor = isLive ? '#10B981' : (isPending ? '#F59E0B' : 'white');

            // Inner content: logo image or bold initial. If the logo URL 404s
            // at runtime (missing file), onerror swaps it for the initial
            // fallback instead of leaving a broken-image icon on the map.
            const initial = station.brand.charAt(0);
            const innerContent = logoUrl
                ? `<img src="${logoUrl}" alt="${station.brand}" width="26" height="26" decoding="async" style="width:26px;height:26px;object-fit:contain;border-radius:4px;" onerror="MapManager.handleLogoError(this, '${initial}', '${color}', '13px')">`
                : `<span style="font-size:13px;font-weight:800;color:white;text-shadow:0 1px 2px rgba(0,0,0,0.4);">${initial}</span>`;

            // Pin shape: rounded square with a downward pointer, brand color background
            const iconHtml = `
            <div style="position:relative;width:36px;height:46px;">
                ${(isLive || isPending) ? `<div class="pulse-ring" style="border-color:${ringColor};width:36px;height:36px;top:0;left:0;position:absolute;border-radius:50%;"></div>` : ''}
                <!-- Pin body -->
                <div style="
                    position:absolute;top:0;left:0;
                    width:36px;height:36px;
                    background:${logoUrl ? '#fff' : color};
                    border:2.5px solid ${borderColor};
                    border-radius:50%;
                    box-shadow:0 3px 10px rgba(0,0,0,0.35);
                    display:flex;align-items:center;justify-content:center;
                    overflow:hidden;
                ">
                    ${innerContent}
                </div>
                <!-- Pin pointer -->
                <div style="
                    position:absolute;
                    bottom:0;left:50%;
                    transform:translateX(-50%);
                    width:0;height:0;
                    border-left:6px solid transparent;
                    border-right:6px solid transparent;
                    border-top:12px solid ${borderColor};
                "></div>
            </div>
        `;

            icon = this._iconCache[iconKey] = L.divIcon({
                html: iconHtml,
                className: '',
                iconSize: [36, 46],
                iconAnchor: [18, 46]   // anchor at the tip of the pin
            });
        }

        const marker = L.marker([station.lat, station.lng], { icon });

        // Popup HTML is built when a popup is actually opened (fresh data,
        // and no cost for the ~all markers nobody taps).
        marker.bindPopup(() => this.createPopupContent(
            station,
            DataManager.getEtimsStatus(station.lat, station.lng),
            color,
            isCustom,
            DeviceManager.getDeviceInfo(station.lat, station.lng)
        ), {
            maxWidth: 300,
            className: 'custom-popup'
        });

        this.markers.push({ marker, station, isCustom, etimsStatus: etimsStatus.status });
        return marker;
    },

    // Create popup content HTML
    createPopupContent(station, etimsStatus, color, isCustom, deviceInfo) {
        const statusBadgeClass = {
            'live': 'status-live',
            'pending': 'status-pending',
            'not-started': 'status-not-started'
        }[etimsStatus.status];

        const statusBadgeText = CONFIG.etimsStatus[etimsStatus.status].label;

        const notesHtml = etimsStatus.notes ? 
            `<div class="popup-notes">📝 ${etimsStatus.notes}</div>` : '';

        let deviceHtml = '';
        
        if (deviceInfo) {
            const isAutomated = deviceInfo.automationType === 'automated';
            deviceHtml = '<div class="popup-devices">';
            deviceHtml += `<div class="device-section-title"><i class="fas fa-microchip"></i> Station: ${isAutomated ? 'Automated' : 'Non-Automated'}</div>`;
            
            if (!isAutomated) {
                deviceHtml += `<div class="device-item-divider"></div>`;
                
                if (deviceInfo.pumpType) {
                    deviceHtml += `<div class="device-item">
                        <span class="device-label">Type:</span>
                        <span class="device-value">${deviceInfo.pumpType}</span>
                    </div>`;
                }
                
                // Show IMEI only for Wayne pumps
                if (deviceInfo.pumpType === 'Wayne') {
                    if (deviceInfo.masterIMEI) {
                        deviceHtml += `<div class="device-item">
                            <span class="device-label">🖥️ Master:</span>
                            <span class="device-value">${DeviceManager.formatIMEI(deviceInfo.masterIMEI)}</span>
                        </div>`;
                    }
                    if (deviceInfo.slaveIMEI) {
                        deviceHtml += `<div class="device-item">
                            <span class="device-label">📱 Slave:</span>
                            <span class="device-value">${DeviceManager.formatIMEI(deviceInfo.slaveIMEI)}</span>
                        </div>`;
                    }
                }

                if (deviceInfo.pumpCount) {
                    deviceHtml += `<div class="device-item">
                        <span class="device-label">Pumps:</span>
                        <span class="device-value">${deviceInfo.pumpCount}</span>
                    </div>`;
                }

                if (deviceInfo.fuelTypes && deviceInfo.fuelTypes.length > 0) {
                    const fuelIcons = CONFIG.fuelTypes;
                    const fuelTypesDisplay = deviceInfo.fuelTypes.map(type => 
                        `${fuelIcons[type] || '•'} ${type}`
                    ).join(', ');
                    
                    deviceHtml += `<div class="device-item">
                        <span class="device-label">Fuels:</span>
                        <span class="device-value">${fuelTypesDisplay}</span>
                    </div>`;
                }

                if (deviceInfo.nozzleCount) {
                    deviceHtml += `<div class="device-item">
                        <span class="device-label">Nozzles:</span>
                        <span class="device-value">${deviceInfo.nozzleCount}</span>
                    </div>`;
                }
            }
            deviceHtml += '</div>';
        }

        const deleteBtn = isCustom ? 
            `<button class="popup-btn popup-btn-secondary" onclick="MapManager.deleteStation(${station.lat}, ${station.lng})"><i class="fas fa-trash"></i> Delete</button>` : '';

        // Generate logo: either a real image or a colored initial
        const resolvedBrandForPopup = CONFIG.resolveBrand(station.brand);
        const logoUrl = CONFIG.brandLogos[resolvedBrandForPopup];
        let logoHtml;

        if (logoUrl) {
            logoHtml = `
                <div style="
                    width: 40px; 
                    height: 40px; 
                    background: #fff; 
                    border-radius: 50%; 
                    display: flex; 
                    align-items: center; 
                    justify-content: center; 
                    box-shadow: 0 2px 5px rgba(0,0,0,0.2);
                    overflow: hidden;
                    border: 1px solid #eee;
                ">
                    <img src="${logoUrl}" alt="${station.brand} Logo" style="width: 90%; height: 90%; object-fit: contain;" onerror="MapManager.handleLogoError(this, '${station.brand.charAt(0)}', '${color}', '18px')">
                </div>
            `;
        } else {
            const logoInitial = station.brand.charAt(0);
            logoHtml = `
                <div style="
                    width: 40px; height: 40px; background: ${color}; color: #fff; border-radius: 50%; 
                    display: flex; align-items: center; justify-content: center; 
                    font-weight: 800; font-size: 18px;
                    box-shadow: 0 2px 5px rgba(0,0,0,0.2);
                    text-shadow: 0 1px 2px rgba(0,0,0,0.3);
                ">
                    ${logoInitial}
                </div>
            `;
        }

        return `
            <div class="popup-content">
                <div class="popup-header">
                    <div style="display: flex; align-items: center; gap: 12px; margin-bottom: 8px;">
                        ${logoHtml}
                        <div>
                            <div class="status-badge ${statusBadgeClass}" style="display: inline-block; margin-bottom: 2px;">${statusBadgeText}</div>
                            <div class="popup-brand" style="color: ${color}; font-weight: 600; font-size: 0.9em;">${station.brand}</div>
                        </div>
                    </div>
                    <div class="popup-name" style="font-weight: 700; font-size: 1.1em; margin-bottom: 4px; line-height: 1.3;">${station.name}</div>
                    <div class="popup-location" style="color: #64748B; font-size: 0.9em;"><i class="fas fa-map-marker-alt"></i> ${station.county} County</div>
                </div>
                ${notesHtml}
                ${deviceHtml}
                <div class="popup-actions">
                    <button class="popup-btn popup-btn-primary" onclick="MapManager.getDirections(${station.lat}, ${station.lng})"><i class="fas fa-directions"></i> Directions</button>
                    <button class="popup-btn popup-btn-secondary" onclick="MapManager.editStation(${station.lat}, ${station.lng})"><i class="fas fa-edit"></i> Edit</button>
                    ${deleteBtn}
                </div>
            </div>
        `;
    },

    // Refresh all markers (e.g., after filter change)
    // Pass { onlyIfDataChanged: true } to skip the rebuild when no station,
    // ETIMS or device data has been written since the last render.
    // With { deferWhilePopupOpen: true } a background refresh (remote sync)
    // waits until the open popup is closed, so it never yanks a popup away.
    refreshMarkers({ onlyIfDataChanged = false, deferWhilePopupOpen = false } = {}) {
        if (onlyIfDataChanged && this._renderedVersion === DataManager._version) return;
        if (deferWhilePopupOpen && this._popupOpen) {
            this._refreshAfterPopup = true;
            return;
        }

        this.clusterGroup.clearLayers();
        this.markers = [];

        this.loadStations();
    },

    // Handle map click
    handleMapClick(e) {
        if (this.addStationMode) {
            this.newStationLatLng = e.latlng;
            
            // Remove previous temp marker
            if (this.tempMarker) {
                this.map.removeLayer(this.tempMarker);
            }
            
            // Add new temp marker
            this.tempMarker = L.marker(e.latlng, {
                icon: L.divIcon({
                    className: 'temp-marker',
                    html: `
                        <div style="position: relative; width: 28px; height: 28px;">
                            <div class="pulse-ring"></div>
                            <div style="
                                position: absolute;
                                top: 50%;
                                left: 50%;
                                transform: translate(-50%, -50%);
                                width: 20px;
                                height: 20px;
                                background: #10B981;
                                border: 3px solid white;
                                border-radius: 50%;
                                box-shadow: 0 2px 8px rgba(0,0,0,0.3);
                            "></div>
                        </div>
                    `,
                    iconSize: [28, 28],
                    iconAnchor: [14, 14]
                })
            }).addTo(this.map);
            
            // Update form
            document.getElementById('stationLatLng').value = 
                `${e.latlng.lat.toFixed(6)}, ${e.latlng.lng.toFixed(6)}`;
            
            // Show bottom sheet
            UI.showBottomSheet();
            this.addStationMode = false;
            document.getElementById('fab').classList.remove('active');
        }
    },

    // Get user's current location
    getUserLocation() {
        if (navigator.geolocation) {
            UI.showToast('Getting your location...');
            
            navigator.geolocation.getCurrentPosition(
                (position) => {
                    this.userLocation = L.latLng(position.coords.latitude, position.coords.longitude);
                    
                    // Remove existing user location marker
                    if (this.userLocationMarker) {
                        this.map.removeLayer(this.userLocationMarker);
                    }
                    
                    // Add user location marker
                    this.userLocationMarker = L.marker(this.userLocation, {
                        icon: L.divIcon({
                            className: 'user-marker',
                            html: `
                                <div style="position: relative; width: 32px; height: 32px;">
                                    <div class="pulse-ring" style="border-color: #3B82F6;"></div>
                                    <div style="
                                        position: absolute;
                                        top: 50%;
                                        left: 50%;
                                        transform: translate(-50%, -50%);
                                        width: 20px;
                                        height: 20px;
                                        background: #3B82F6;
                                        border: 3px solid white;
                                        border-radius: 50%;
                                        box-shadow: 0 2px 8px rgba(0,0,0,0.3);
                                    "></div>
                                </div>
                            `,
                            iconSize: [32, 32],
                            iconAnchor: [16, 16]
                        })
                    }).addTo(this.map);
                    
                    this.map.setView(this.userLocation, 15);
                    
                    // Show location info panel
                    this.showUserLocationPanel();
                    
                    UI.showToast('Location found!');
                },
                (error) => {
                    UI.showToast('Could not get location');
                    console.error('Geolocation error:', error);
                },
                {
                    enableHighAccuracy: true,
                    timeout: 10000,
                    maximumAge: 0
                }
            );
        } else {
            UI.showToast('Geolocation not supported');
        }
    },

    // Show user location panel with "Add Station Here" button
    showUserLocationPanel() {
        const panel = document.getElementById('userLocationInfo');
        panel.style.display = 'flex';
        
        // Auto-hide after 10 seconds
        setTimeout(() => {
            panel.style.display = 'none';
        }, 10000);
    },

    // Add station at user's current location
    addStationAtUserLocation() {
        if (!this.userLocation) {
            UI.showToast('Location not available');
            return;
        }
        
        this.newStationLatLng = this.userLocation;
        
        // Remove previous temp marker
        if (this.tempMarker) {
            this.map.removeLayer(this.tempMarker);
        }
        
        // Add temp marker at user location
        this.tempMarker = L.marker(this.userLocation, {
            icon: L.divIcon({
                className: 'temp-marker',
                html: `
                    <div style="position: relative; width: 28px; height: 28px;">
                        <div class="pulse-ring"></div>
                        <div style="
                            position: absolute;
                            top: 50%;
                            left: 50%;
                            transform: translate(-50%, -50%);
                            width: 20px;
                            height: 20px;
                            background: #10B981;
                            border: 3px solid white;
                            border-radius: 50%;
                            box-shadow: 0 2px 8px rgba(0,0,0,0.3);
                        "></div>
                    </div>
                `,
                iconSize: [28, 28],
                iconAnchor: [14, 14]
            })
        }).addTo(this.map);
        
        // Update form
        document.getElementById('stationLatLng').value = 
            `${this.userLocation.lat.toFixed(6)}, ${this.userLocation.lng.toFixed(6)}`;
        
        // Update sheet subtitle
        document.getElementById('sheetSubtitle').textContent = 'Adding station at your location';
        
        // Show bottom sheet
        UI.showBottomSheet();
        
        // Hide location panel
        document.getElementById('userLocationInfo').style.display = 'none';
    },

    // Prompt to add a station at a specific lat/lng, often from an external search
    promptToAddStationAt(latlng, name = '') {
        this.newStationLatLng = latlng;
        
        // Remove previous temp marker
        if (this.tempMarker) {
            this.map.removeLayer(this.tempMarker);
        }
        
        // Add temp marker at the location
        this.tempMarker = L.marker(latlng, {
            icon: L.divIcon({
                className: 'temp-marker',
                html: `
                    <div style="position: relative; width: 28px; height: 28px;">
                        <div class="pulse-ring"></div>
                        <div style="
                            position: absolute;
                            top: 50%;
                            left: 50%;
                            transform: translate(-50%, -50%);
                            width: 20px;
                            height: 20px;
                            background: #10B981;
                            border: 3px solid white;
                            border-radius: 50%;
                            box-shadow: 0 2px 8px rgba(0,0,0,0.3);
                        "></div>
                    </div>
                `,
                iconSize: [28, 28],
                iconAnchor: [14, 14]
            })
        }).addTo(this.map);
        
        // Update form
        document.getElementById('stationLatLng').value = 
            `${latlng.lat.toFixed(6)}, ${latlng.lng.toFixed(6)}`;
        
        // Pre-fill name if provided
        if (name) {
            document.getElementById('stationName').value = name;
        }
        
        // Update sheet subtitle and show bottom sheet
        document.getElementById('sheetSubtitle').textContent = 'Adding station from search';
        UI.showBottomSheet();
    },

    // Get directions to a station
    getDirections(lat, lng) {
        if (!this.userLocation) {
            this.getUserLocation();
            setTimeout(() => {
                if (this.userLocation) {
                    this.createRoute(lat, lng);
                } else {
                    UI.showToast('Enable location to get directions');
                }
            }, 2000);
        } else {
            this.createRoute(lat, lng);
        }
    },

    // leaflet-routing-machine is only needed when someone taps Directions,
    // so it's fetched then instead of on every page load.
    _routingPromise: null,
    loadRouting() {
        if (window.L && L.Routing) return Promise.resolve();
        if (!this._routingPromise) {
            this._routingPromise = new Promise((resolve, reject) => {
                const s = document.createElement('script');
                s.src = 'https://unpkg.com/leaflet-routing-machine@3.2.12/dist/leaflet-routing-machine.js';
                s.onload = resolve;
                s.onerror = () => { this._routingPromise = null; reject(new Error('routing script failed to load')); };
                document.head.appendChild(s);
            });
        }
        return this._routingPromise;
    },

    createRoute(destLat, destLng) {
        this.loadRouting()
            .then(() => this._drawRoute(destLat, destLng))
            .catch(() => UI.showToast('Could not load directions. Check your connection.'));
    },

    // Create route on map
    _drawRoute(destLat, destLng) {
        // Remove existing route
        if (this.routingControl) {
            this.map.removeControl(this.routingControl);
        }
        
        this.routingControl = L.Routing.control({
            waypoints: [this.userLocation, L.latLng(destLat, destLng)],
            routeWhileDragging: false,
            show: false,
            addWaypoints: false,
            lineOptions: {
                styles: [{ color: '#10B981', opacity: 0.8, weight: 6 }]
            },
            createMarker: () => null
        }).addTo(this.map);

        this.routingControl.on('routesfound', (e) => {
            const route = e.routes[0];
            const distance = (route.summary.totalDistance / 1000).toFixed(1);
            const time = Math.round(route.summary.totalTime / 60);
            UI.showToast(`${distance} km • ~${time} min`);
        });
    },

    // Edit station
    editStation(lat, lng) {
        const allStations = DataManager.getAllStations();
        const station = allStations.find(s => s.lat === lat && s.lng === lng);
        
        if (!station) return;
        
        const etimsStatus = DataManager.getEtimsStatus(lat, lng);
        const deviceInfo = DeviceManager.getDeviceInfo(lat, lng) || {};
        
        // Update form
        document.getElementById('sheetTitle').textContent = 'Edit Station';
        document.getElementById('sheetSubtitle').textContent = station.name;
        document.getElementById('submitBtnText').textContent = 'Update Station';
        
        document.getElementById('stationName').value = station.name;
        document.getElementById('stationBrand').value = station.brand;
        document.getElementById('stationCounty').value = station.county;
        document.getElementById('etimsStatus').value = etimsStatus.status;
        document.getElementById('etimsNotes').value = etimsStatus.notes || '';
        document.getElementById('stationLatLng').value = `${lat.toFixed(6)}, ${lng.toFixed(6)}`;
        
        // Set automation type and trigger change handler
        const automationTypeEl = document.getElementById('automationType');
        if (automationTypeEl) {
            automationTypeEl.value = deviceInfo.automationType || 'manual';
            UI.handleAutomationTypeChange();
        }

        // Load device data
        document.getElementById('pumpType').value = deviceInfo.pumpType || '';
        document.getElementById('masterIMEI').value = deviceInfo.masterIMEI || '';
        document.getElementById('slaveIMEI').value = deviceInfo.slaveIMEI || '';
        document.getElementById('pumpCount').value = deviceInfo.pumpCount || '';
        document.getElementById('nozzleCount').value = deviceInfo.nozzleCount || '';
        document.getElementById('nozzlesPerPump').value = deviceInfo.nozzlesPerPump || '';
        document.getElementById('installationDate').value = deviceInfo.installationDate || '';
        
        // Show/hide IMEI section based on pump type
        UI.handlePumpTypeChange();
        
        // Load fuel types (checkboxes)
        document.querySelectorAll('input[name="fuelType"]').forEach(checkbox => {
            checkbox.checked = false;
        });
        if (deviceInfo.fuelTypes && Array.isArray(deviceInfo.fuelTypes)) {
            deviceInfo.fuelTypes.forEach(type => {
                const checkbox = document.querySelector(`input[name="fuelType"][value="${type}"]`);
                if (checkbox) checkbox.checked = true;
            });
        }
        
        this.newStationLatLng = { lat, lng };
        UI.editingStation = { lat, lng };
        
        UI.showBottomSheet();
    },

    // Delete station
    deleteStation(lat, lng) {
        if (!confirm('Delete this station?')) return;
        
        if (DataManager.deleteStation(lat, lng)) {
            DeviceManager.deleteDeviceInfo(lat, lng);
            this.refreshMarkers();
            UI.updateStats();
            UI.showToast('Station deleted');
        }
    },

    // Toggle add station mode
    toggleAddMode(active) {
        this.addStationMode = active;
        
        if (!active && this.tempMarker) {
            this.map.removeLayer(this.tempMarker);
            this.tempMarker = null;
        }
    }
};