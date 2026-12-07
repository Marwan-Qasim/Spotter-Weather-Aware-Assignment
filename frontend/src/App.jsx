import { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowDownUp, ArrowRight, Check, ChevronDown, Clock3, Cloud, Compass, MapPin, Navigation, ShieldCheck, Truck } from 'lucide-react'
import RouteMap from './components/RouteMap.jsx'

const API = import.meta.env.VITE_API_URL || '/api'
const LABEL = { low: 'Low', moderate: 'Moderate', high: 'High', severe: 'Severe', no_travel: 'No travel' }
const RISK_COLOR = { low: '#abcbb7', moderate: '#79aa8d', high: '#4f8767', severe: '#346b4c', no_travel: '#234e37' }
const intervals = [10, 25, 50]
const presets = [
  { label: 'Los Angeles, CA → Las Vegas, NV', origin: 'Los Angeles, CA', destination: 'Las Vegas, NV' },
  { label: 'Chicago, IL → Indianapolis, IN', origin: 'Chicago, IL', destination: 'Indianapolis, IN' },
  { label: 'Dallas, TX → Houston, TX', origin: 'Dallas, TX', destination: 'Houston, TX' },
]

async function readApiResponse(response) {
  const contentType = response.headers.get('content-type') || ''
  if (!contentType.includes('application/json')) {
    throw new Error(`The API returned ${response.status} instead of JSON. Check that the Django backend is running.`)
  }
  const payload = await response.json()
  if (!response.ok) throw new Error(payload.error || 'The API request failed.')
  return payload
}

function localDateTime() {
  const now = new Date(Date.now() + 30 * 60000)
  now.setMinutes(Math.ceil(now.getMinutes() / 15) * 15, 0, 0)
  return new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 16)
}

function formatDuration(seconds) {
  if (!Number.isFinite(seconds)) return '—'
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.round((seconds % 3600) / 60)
  return `${hours} hr${hours === 1 ? '' : 's'}${minutes ? ` ${minutes} min` : ''}`
}

function formatTime(value) {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  return new Intl.DateTimeFormat(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' }).format(date)
}

function App() {
  const [form, setForm] = useState({ origin: '', destination: '', departure: localDateTime(), load_lbs: '24000', interval_miles: 25 })
  const [data, setData] = useState(null)
  const [selectedId, setSelectedId] = useState(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [forecastHour, setForecastHour] = useState(0)
  const [heatPoints, setHeatPoints] = useState([])
  const [heatLoading, setHeatLoading] = useState(false)
  const [heatError, setHeatError] = useState('')
  const heatRequest = useRef(0)
  const heatAbort = useRef(null)
  const heatCache = useRef(new Map())
  const selected = data?.routes.find(route => route.id === selectedId) || data?.routes[0]

  const requestHeatmap = useCallback(async (routes, departure, offset, load) => {
    if (!routes?.length || offset === 0) {
      setHeatPoints([])
      setHeatError('')
      setHeatLoading(false)
      return
    }

    const cacheKey = `${departure}:${load}:${offset}`
    const cached = heatCache.current.get(cacheKey)
    if (cached) {
      setHeatPoints(cached)
      setHeatError('')
      setHeatLoading(false)
      return
    }

    const requestId = ++heatRequest.current
    heatAbort.current?.abort()
    const controller = new AbortController()
    heatAbort.current = controller
    setHeatLoading(true)
    setHeatError('')

    try {
      const points = routes.flatMap(route =>
        route.checkpoints.map(checkpoint => ({
          coordinates: checkpoint.coordinates,
          mile: checkpoint.mile,
          eta: checkpoint.eta,
          route_id: route.id,
          route_name: route.name,
        }))
      )
      const response = await fetch(`${API}/heatmap/`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ points, departure, offset_hours: offset, load_lbs: Number(load) }),
        signal: controller.signal,
      })
      const payload = await readApiResponse(response)
      if (requestId === heatRequest.current) {
        heatCache.current.set(cacheKey, payload.points)
        setHeatPoints(payload.points)
      }
    } catch (e) {
      if (e.name === 'AbortError') return
      if (requestId === heatRequest.current) {
        setHeatPoints([])
        setHeatError(e.message || 'Forecast unavailable for this time.')
      }
    } finally {
      if (requestId === heatRequest.current) setHeatLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!data) {
      setHeatPoints([])
      setHeatError('')
      setHeatLoading(false)
      return undefined
    }
    if (forecastHour === 0) {
      heatAbort.current?.abort()
      heatRequest.current += 1
      setHeatPoints([])
      setHeatError('')
      setHeatLoading(false)
      return undefined
    }
    const timer = setTimeout(() => requestHeatmap(data.routes, data.departure, forecastHour, data.load_lbs), 250)
    return () => {
      clearTimeout(timer)
      heatAbort.current?.abort()
      heatRequest.current += 1
    }
  }, [data, forecastHour, requestHeatmap])

  async function planTrip(event) {
    event.preventDefault()
    const departureDate = new Date(form.departure)
    if (Number.isNaN(departureDate.getTime())) {
      setError('Enter a valid departure date and time.')
      return
    }
    setLoading(true)
    setError('')
    try {
      const response = await fetch(`${API}/plan/`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...form, departure: departureDate.toISOString(), load_lbs: Number(form.load_lbs) }),
      })
      const payload = await readApiResponse(response)
      heatCache.current.clear()
      setHeatPoints([])
      setHeatError('')
      setData({ ...payload, origin_query: form.origin, destination_query: form.destination })
      setSelectedId(payload.routes.find(route => route.recommended)?.id || payload.routes[0]?.id)
      setForecastHour(0)
    } catch (e) {
      setError(e.message || 'Could not connect to the planner. Start the Django API and try again.')
    } finally {
      setLoading(false)
    }
  }

  function swapLocations() {
    setForm(old => ({ ...old, origin: old.destination, destination: old.origin }))
  }

  function focusRoute(route) {
    setSelectedId(route.id)
  }

  return (
    <main className="app-shell">
      <aside className="sidebar">
        <header className="brand-row">
          <div className="brand-mark"><Navigation size={18} strokeWidth={2.3} /></div>
          <div><div className="brand-name">greenway<span>.</span></div><div className="brand-caption">SAFER TRUCK ROUTING</div></div>
          <span className="live-indicator"><i /> Live</span>
        </header>

        <section className="trip-section">
          <div className="section-heading"><div><span className="eyebrow">YOUR TRIP</span><h1>Plan a safer drive</h1></div><div className="heading-icon"><Truck size={18} /></div></div>
          <form onSubmit={planTrip} className="trip-form">
            <div className="preset-block">
              <div className="input-label">QUICK ROUTES</div>
              <div className="preset-list">
                {presets.map((preset, index) => (
                  <button
                    key={preset.label}
                    type="button"
                    className="preset-route"
                    onClick={() => setForm(old => ({ ...old, origin: preset.origin, destination: preset.destination }))}
                  >
                    <span className="preset-number">{index + 1}</span>
                    <span>{preset.label}</span>
                    <ArrowRight size={13} />
                  </button>
                ))}
              </div>
            </div>
            <div className="location-fields">
              <label className="input-label">FROM<input value={form.origin} onChange={e => setForm({ ...form, origin: e.target.value })} placeholder="City, state or address" required autoComplete="street-address" /></label>
              <button className="swap-button" type="button" onClick={swapLocations} aria-label="Swap origin and destination"><ArrowDownUp size={15} /></button>
              <label className="input-label">TO<input value={form.destination} onChange={e => setForm({ ...form, destination: e.target.value })} placeholder="City, state or address" required autoComplete="street-address" /></label>
            </div>
            <div className="form-row">
              <label className="input-label form-half">DEPARTURE<input type="datetime-local" value={form.departure} onChange={e => setForm({ ...form, departure: e.target.value })} required /></label>
              <label className="input-label form-half">LOAD WEIGHT <span className="unit">LB</span><input type="number" min="0" max="100000" step="100" value={form.load_lbs} onChange={e => setForm({ ...form, load_lbs: e.target.value })} required /></label>
            </div>
            <div className="sampling-row">
              <div><div className="input-label">WEATHER CHECKPOINTS</div><div className="helper-text">Sample every</div></div>
              <div className="interval-pills">{intervals.map(interval => <button key={interval} type="button" className={form.interval_miles === interval ? 'active' : ''} onClick={() => setForm({ ...form, interval_miles: interval })}>{interval}<small>mi</small></button>)}</div>
            </div>
            <button className="primary-button" disabled={loading}>{loading ? <span className="spinner" /> : <Compass size={17} />}{loading ? 'Checking routes & weather…' : 'Find safest routes'}<ArrowRight size={16} className="button-arrow" /></button>
            {error && <div className="error-box">{error}</div>}
            <div className="privacy-note"><ShieldCheck size={14} /> Route and weather data from OpenStreetMap & Open-Meteo</div>
          </form>
        </section>

        <section className="routes-section">
          <div className="routes-heading"><div><span className="eyebrow">ROUTE OPTIONS</span><h2>{data ? `${data.routes.length} routes compared` : 'Your routes, at a glance'}</h2></div>{data && <span className="provider-tag">{data.provider}</span>}</div>
          {!data ? (
            <div className="empty-state">
              <div className="empty-icon"><Cloud size={19} /></div>
              <p>Enter your trip details to compare routes with forecast weather along the way.</p>
              <div className="mini-checks"><span><Check size={13} /> Weather risk</span><span><Check size={13} /> Load limits</span><span><Check size={13} /> Arrival times</span></div>
            </div>
          ) : (
            <div className="route-list">
              {data.routes.map((route, index) => (
                <button key={route.id} type="button" onClick={() => focusRoute(route)} className={`route-card ${selected?.id === route.id ? 'is-selected' : ''}`}>
                  <div className="route-card-top">
                    <span className={`route-dot route-dot-${index}`} />
                    <strong>{route.name}</strong>
                    {route.recommended && <span className="recommended-tag"><Check size={11} />{route.no_travel_risk ? ' BEST AVAILABLE' : ' SAFEST'}</span>}
                    <ChevronDown size={14} className="route-chevron" />
                  </div>
                  <div className="route-metrics">
                    <span><Navigation size={13} /> {Math.round(route.distance_miles)} mi</span>
                    <span><Clock3 size={13} /> {formatDuration(route.duration_seconds)}</span>
                    <span><MapPin size={13} /> {formatTime(route.arrival)}</span>
                  </div>
                  <div className="risk-summary">
                    <div className="risk-strip">{['low', 'moderate', 'high', 'severe', 'no_travel'].map(level => <i key={level} className={`risk-segment risk-${level}`} style={{ flex: Math.max(0.2, route.risk_miles[level]) }} />)}</div>
                    <div className="risk-detail">
                      <span>
                        {route.no_travel_risk
                          ? (route.no_travel_miles > 0 ? `${route.no_travel_miles} mi no travel` : 'No travel at arrival')
                          : route.severe_miles > 0
                            ? `${route.severe_miles} mi severe`
                            : `${route.risk_miles.high} mi high risk`}
                      </span>
                      <span>Avg. {route.average_risk.toFixed(1)} / 4</span>
                    </div>
                  </div>
                  <p className="route-summary-text">{route.summary}</p>
                </button>
              ))}
            </div>
          )}
        </section>
        <footer className="sidebar-footer"><span>Weather-aware planning</span><span>·</span><span>Drive with care</span></footer>
      </aside>

      <RouteMap
        data={data}
        selected={selected}
        onSelectRoute={setSelectedId}
        heatPoints={heatPoints}
        heatLoading={heatLoading}
        heatError={heatError}
        forecastHour={forecastHour}
        onForecastHourChange={setForecastHour}
        labelMap={LABEL}
        riskColor={RISK_COLOR}
        formatDuration={formatDuration}
        formatTime={formatTime}
      />
    </main>
  )
}

export default App
