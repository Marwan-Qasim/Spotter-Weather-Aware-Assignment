import { useEffect, useMemo, useRef, useState } from 'react'
import maplibregl from 'maplibre-gl'
import { ChevronDown, CloudRain, Gauge, MapPin, Truck } from 'lucide-react'

const MAPLIBRE_STYLE_URL = 'https://tiles.openfreemap.org/styles/positron'

const OSM_FALLBACK_STYLE = {
  version: 8,
  sources: {
    base: {
      type: 'raster',
      tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
      tileSize: 256,
      attribution: '&copy; OpenStreetMap contributors',
    },
  },
  layers: [
    {
      id: 'base',
      type: 'raster',
      source: 'base',
      paint: { 'raster-saturation': -0.5, 'raster-contrast': -0.05 },
    },
  ],
}

function buildCheckpointPopup(props) {
  const wrap = document.createElement('div')
  const title = document.createElement('strong')
  title.textContent = `${props.route || 'Route'} · mile ${props.mile !== '' && props.mile !== undefined ? props.mile : '—'}`
  wrap.appendChild(title)

  const lines = [
    `${props.riskLabel || 'Low'} risk · ETA ${props.eta || props.time || '—'}`,
    `Wind ${props.wind ?? 0} mph · Rain ${props.rain ?? 0} in/hr · Snow ${props.snow ?? 0} in/hr`,
    `Forecast ${props.time || '—'}`,
  ]
  for (const text of lines) {
    wrap.appendChild(document.createElement('br'))
    wrap.appendChild(document.createTextNode(text))
  }
  return wrap
}

function buildEndpointPopup(kind, label) {
  const wrap = document.createElement('div')
  const title = document.createElement('strong')
  title.textContent = kind === 'origin' ? 'Origin' : 'Destination'
  wrap.appendChild(title)
  if (label) {
    wrap.appendChild(document.createElement('br'))
    wrap.appendChild(document.createTextNode(label))
  }
  return wrap
}

function ensureOverlayLayers(map) {
  if (!map.getSource('routes')) {
    map.addSource('routes', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } })
  }
  if (!map.getLayer('route-hit')) {
    map.addLayer({
      id: 'route-hit',
      type: 'line',
      source: 'routes',
      layout: { 'line-join': 'round', 'line-cap': 'round' },
      paint: { 'line-color': '#000000', 'line-width': 16, 'line-opacity': 0 },
    })
  }
  if (!map.getLayer('route-casing')) {
    map.addLayer({
      id: 'route-casing',
      type: 'line',
      source: 'routes',
      filter: ['==', ['get', 'selected'], true],
      layout: { 'line-join': 'round', 'line-cap': 'round' },
      paint: { 'line-color': '#ffffff', 'line-width': 8, 'line-opacity': 0.85 },
    })
  }
  if (!map.getLayer('route-lines')) {
    map.addLayer({
      id: 'route-lines',
      type: 'line',
      source: 'routes',
      layout: {
        'line-join': 'round',
        'line-cap': 'round',
        'line-sort-key': ['case', ['get', 'selected'], 2, ['get', 'recommended'], 1, 0],
      },
      paint: {
        'line-color': ['case', ['get', 'selected'], '#3f8059', '#aecbb8'],
        'line-width': ['case', ['get', 'selected'], 5, 3],
        'line-opacity': ['case', ['get', 'selected'], 1, 0.8],
      },
    })
  }

  if (!map.getSource('weather')) {
    map.addSource('weather', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } })
  }
  if (!map.getLayer('weather-glow')) {
    map.addLayer({
      id: 'weather-glow',
      type: 'circle',
      source: 'weather',
      layout: { 'circle-sort-key': ['case', ['get', 'selected'], 1, 0] },
      paint: {
        'circle-radius': ['case', ['get', 'selected'], 17, 10],
        'circle-color': ['get', 'color'],
        'circle-opacity': ['case', ['get', 'selected'], 0.24, 0],
      },
    })
  }
  if (!map.getLayer('weather-points')) {
    map.addLayer({
      id: 'weather-points',
      type: 'circle',
      source: 'weather',
      layout: { 'circle-sort-key': ['case', ['get', 'selected'], 1, 0] },
      paint: {
        'circle-radius': ['case', ['get', 'selected'], 7, 4.5],
        'circle-color': ['get', 'color'],
        'circle-opacity': ['case', ['get', 'selected'], 1, 0.45],
        'circle-stroke-color': '#ffffff',
        'circle-stroke-width': ['case', ['get', 'selected'], 2, 1],
        'circle-stroke-opacity': ['case', ['get', 'selected'], 1, 0.7],
      },
    })
  }

  if (!map.getSource('endpoints')) {
    map.addSource('endpoints', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } })
  }
  if (!map.getLayer('endpoint-points')) {
    map.addLayer({
      id: 'endpoint-points',
      type: 'circle',
      source: 'endpoints',
      paint: {
        'circle-radius': 8,
        'circle-color': ['match', ['get', 'kind'], 'destination', '#254b35', '#356e4c'],
        'circle-stroke-color': '#ffffff',
        'circle-stroke-width': 3,
      },
    })
  }
}

export default function RouteMap({
  data,
  selected,
  onSelectRoute,
  heatPoints,
  heatLoading,
  heatError,
  forecastHour,
  onForecastHourChange,
  labelMap,
  riskColor,
  formatDuration,
  formatTime,
}) {
  const [styleVersion, setStyleVersion] = useState(0)
  const [mapError, setMapError] = useState('')
  const [layersOpen, setLayersOpen] = useState(true)
  const mapEl = useRef(null)
  const mapRef = useRef(null)
  const popupRef = useRef(null)
  const onSelectRouteRef = useRef(onSelectRoute)
  onSelectRouteRef.current = onSelectRoute
  const mapReady = styleVersion > 0

  const routesGeoJson = useMemo(() => {
    const routes = data?.routes || []
    const features = routes
      .filter(route => route.geometry?.coordinates?.length)
      .map(route => ({
        type: 'Feature',
        properties: {
          id: route.id,
          selected: route.id === selected?.id,
          recommended: Boolean(route.recommended),
        },
        geometry: route.geometry,
      }))
      // Draw unselected routes first so the selected route always renders on top
      .sort((a, b) => Number(a.properties.selected) - Number(b.properties.selected))
    return { type: 'FeatureCollection', features }
  }, [data, selected?.id])

  const weatherGeoJson = useMemo(() => {
    const basePoints =
      forecastHour === 0
        ? (data?.routes || []).flatMap(route =>
            (route.checkpoints || []).map(point => ({
              ...point,
              route_id: route.id,
              route_name: route.name,
            }))
          )
        : []
    const activePoints = heatPoints.length ? heatPoints : basePoints
    const features = activePoints
      .filter(point => Array.isArray(point.coordinates) && point.coordinates.length >= 2)
      .map(point => ({
        type: 'Feature',
        properties: {
          routeId: point.route_id || '',
          selected: point.route_id === selected?.id,
          color: riskColor[point.risk] || riskColor.low,
          riskLabel: labelMap[point.risk] || 'Low',
          wind: point.wind_mph ?? 0,
          rain: point.rain_in_hr ?? point.precipitation_in_hr ?? 0,
          snow: point.snow_in_hr ?? 0,
          time: formatTime(point.weather_time || point.eta),
          mile: point.mile ?? '',
          eta: point.eta ? formatTime(point.eta) : '',
          route: point.route_name || '',
        },
        geometry: { type: 'Point', coordinates: point.coordinates },
      }))
      .sort((a, b) => Number(a.properties.selected) - Number(b.properties.selected))
    return { type: 'FeatureCollection', features }
  }, [heatPoints, data, forecastHour, selected?.id, riskColor, labelMap, formatTime])

  useEffect(() => {
    if (!mapEl.current) return undefined
    let disposed = false
    let usedFallback = false
    let styleLoaded = false
    let map

    try {
      map = new maplibregl.Map({
        container: mapEl.current,
        center: [-98.5, 39.5],
        zoom: 3.5,
        minZoom: 2,
        style: MAPLIBRE_STYLE_URL,
        attributionControl: true,
      })
    } catch {
      setMapError('Interactive map requires WebGL support in your browser.')
      return undefined
    }

    mapRef.current = map
    map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right')

    const resizeObserver = typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(() => {
          if (!disposed) map.resize()
        })
      : null
    resizeObserver?.observe(mapEl.current)

    map.on('error', event => {
      if (disposed) return
      const err = event?.error
      if (!err || err.name === 'AbortError' || err.status === 0) return

      if (!styleLoaded && !usedFallback) {
        usedFallback = true
        setMapError('')
        map.setStyle(OSM_FALLBACK_STYLE)
        return
      }
      setMapError('Map tiles could not load. Check your internet connection or proxy settings.')
    })

    map.on('sourcedata', event => {
      if (disposed) return
      if (event.isSourceLoaded) {
        setMapError('')
      }
    })

    map.on('style.load', () => {
      if (disposed) return
      styleLoaded = true
      setMapError('')
      ensureOverlayLayers(map)
      map.resize()
      setStyleVersion(version => version + 1)
    })

    map.on('click', 'weather-points', event => {
      const feature = event.features?.find(f => f.properties?.selected) || event.features?.[0]
      if (!feature?.properties) return
      const coords = feature.geometry?.coordinates || event.lngLat
      popupRef.current?.remove()
      popupRef.current = new maplibregl.Popup({ closeButton: false, offset: 12 })
        .setLngLat(coords)
        .setDOMContent(buildCheckpointPopup(feature.properties))
        .addTo(map)
    })

    map.on('click', 'endpoint-points', event => {
      const feature = event.features?.[0]
      if (!feature?.properties) return
      const coords = feature.geometry?.coordinates || event.lngLat
      popupRef.current?.remove()
      popupRef.current = new maplibregl.Popup({ closeButton: false, offset: 12 })
        .setLngLat(coords)
        .setDOMContent(buildEndpointPopup(feature.properties.kind, feature.properties.label))
        .addTo(map)
    })

    map.on('click', 'route-hit', event => {
      const weatherHits = map.queryRenderedFeatures(event.point, { layers: ['weather-points', 'endpoint-points'] })
      if (weatherHits.length) return
      const feature = event.features?.find(f => !f.properties?.selected) || event.features?.[0]
      const routeId = feature?.properties?.id
      if (routeId) onSelectRouteRef.current?.(routeId)
    })

    for (const layerId of ['weather-points', 'endpoint-points', 'route-hit']) {
      map.on('mouseenter', layerId, () => { map.getCanvas().style.cursor = 'pointer' })
      map.on('mouseleave', layerId, () => { map.getCanvas().style.cursor = '' })
    }

    return () => {
      disposed = true
      resizeObserver?.disconnect()
      popupRef.current?.remove()
      popupRef.current = null
      map.remove()
      mapRef.current = null
      setStyleVersion(0)
    }
  }, [])

  useEffect(() => {
    const map = mapRef.current
    if (!mapReady || !map) return
    map.getSource('routes')?.setData(routesGeoJson)

    if (data && selected) {
      const originCoords =
        typeof data.origin?.lon === 'number' ? [data.origin.lon, data.origin.lat] : data.origin
      const destCoords =
        typeof data.destination?.lon === 'number' ? [data.destination.lon, data.destination.lat] : data.destination

      if (Array.isArray(originCoords) && Array.isArray(destCoords)) {
        map.getSource('endpoints')?.setData({
          type: 'FeatureCollection',
          features: [
            {
              type: 'Feature',
              properties: { kind: 'origin', label: data.origin?.label || data.origin_query || '' },
              geometry: { type: 'Point', coordinates: originCoords },
            },
            {
              type: 'Feature',
              properties: { kind: 'destination', label: data.destination?.label || data.destination_query || '' },
              geometry: { type: 'Point', coordinates: destCoords },
            },
          ],
        })
      }

      const coordinates = selected.geometry?.coordinates
      if (coordinates?.length) {
        const bounds = coordinates.reduce(
          (acc, coordinate) => acc.extend(coordinate),
          new maplibregl.LngLatBounds(coordinates[0], coordinates[0])
        )
        const sw = bounds.getSouthWest()
        const ne = bounds.getNorthEast()
        if (sw.lng === ne.lng && sw.lat === ne.lat) {
          map.flyTo({ center: coordinates[0], zoom: 8, duration: 800 })
        } else {
          const compact = window.innerWidth <= 720
          map.fitBounds(bounds, {
            padding: compact ? { top: 90, bottom: 130, left: 40, right: 40 } : { top: 115, bottom: 125, left: 70, right: 80 },
            maxZoom: 9,
            duration: 800,
          })
        }
      }
    } else {
      map.getSource('endpoints')?.setData({ type: 'FeatureCollection', features: [] })
    }
  }, [mapReady, styleVersion, routesGeoJson, data, selected])

  useEffect(() => {
    const map = mapRef.current
    if (!mapReady || !map) return
    map.getSource('weather')?.setData(weatherGeoJson)
  }, [mapReady, styleVersion, weatherGeoJson])

  useEffect(() => {
    popupRef.current?.remove()
    popupRef.current = null
  }, [data, selected?.id, forecastHour])

  return (
    <section className={`map-panel ${data ? 'has-routes' : ''}`}>
      <div ref={mapEl} className="map-canvas" />
      {!mapReady && (
        <div className="map-fallback" aria-label="Map loading preview">
          <div className="fallback-road road-one" />
          <div className="fallback-road road-two" />
          <div className="fallback-road road-three" />
          <div className="fallback-water water-one" />
          <div className="fallback-place place-one">Route corridor</div>
          <div className="fallback-place place-two">Weather-aware map</div>
        </div>
      )}
      {mapError && <div className="map-load-error">{mapError}</div>}

      <div className="map-topbar">
        <div className="map-trip-label">
          <div className="map-route-icon">
            <MapPin size={16} />
          </div>
          <div>
            <strong>{data ? `${data.origin_query}  →  ${data.destination_query}` : 'Your route map'}</strong>
            <small>
              {data ? `${data.routes.length} options · ${data.interval_miles} mi weather sampling` : 'Plan a trip to see routes and weather'}
            </small>
          </div>
        </div>
        {data && (
          <div className="weather-status">
            <i className="status-dot" /> {heatError ? 'Forecast unavailable' : heatLoading ? 'Updating forecast…' : 'Forecast ready'}
          </div>
        )}
      </div>

      {!data && (
        <div className="map-invite">
          <div className="invite-icon">
            <Truck size={24} />
          </div>
          <strong>Your journey, with weather in mind.</strong>
          <span>Plan a trip to see route options and conditions along the way.</span>
        </div>
      )}

      {data && (
        <>
          <div className="forecast-control">
            <div className="forecast-header">
              <div className="forecast-title">
                <CloudRain size={15} />
                <strong>Corridor forecast</strong>
                {heatLoading && <span className="tiny-spinner" />}
              </div>
              <span className="forecast-time">{forecastHour === 0 ? 'Planned ETAs' : `ETAs +${forecastHour}h`}</span>
            </div>
            <input
              aria-label="Forecast shift from 0 to 48 hours after departure"
              type="range"
              min="0"
              max="48"
              step="1"
              value={forecastHour}
              onChange={e => onForecastHourChange(Number(e.target.value))}
              className="forecast-slider"
            />
            <div className="slider-labels">
              <span>0h</span>
              <span>12h</span>
              <span>24h</span>
              <span>36h</span>
              <span>48h</span>
            </div>
          </div>

          <div className={`map-legend ${layersOpen ? '' : 'collapsed'}`}>
            <button type="button" onClick={() => setLayersOpen(!layersOpen)}>
              <span>MAP LEGEND</span>
              <ChevronDown size={14} />
            </button>
            {layersOpen && (
              <div className="legend-content">
                <div>
                  <span className="legend-line" /> Selected route
                </div>
                <div>
                  <span className="legend-line alt" /> Alternate route
                </div>
                <div className="legend-risk-row">
                  <span>Weather risk</span>
                  <div>
                    {['low', 'moderate', 'high', 'severe', 'no_travel'].map(level => (
                      <i key={level} title={labelMap[level]} style={{ background: riskColor[level] }} />
                    ))}
                  </div>
                </div>
                <small>Tap a checkpoint for details</small>
              </div>
            )}
          </div>

          {selected && (
            <div className="map-selected-summary">
              <div className="summary-icon">
                <Gauge size={16} />
              </div>
              <div>
                <span>{selected.recommended ? (selected.no_travel_risk ? 'NO SAFE ROUTE' : 'SAFEST ROUTE') : selected.name.toUpperCase()}</span>
                <strong>
                  {Math.round(selected.distance_miles)} mi <i>·</i> {formatDuration(selected.duration_seconds)}
                </strong>
              </div>
              <span className="eta-chip">Arrive {formatTime(selected.arrival)}</span>
            </div>
          )}
        </>
      )}
    </section>
  )
}
