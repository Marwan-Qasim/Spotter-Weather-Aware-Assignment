from datetime import datetime, timedelta, timezone
import math
import os
import time

import requests
from rest_framework.decorators import api_view
from rest_framework.response import Response

HEADERS = {"User-Agent": "WeatherAwareTruckPlanner/1.0 (route planning demo)"}
RISK_RANK = {"low": 0, "moderate": 1, "high": 2, "severe": 3, "no_travel": 4}


def parse_datetime(value):
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    return parsed.replace(tzinfo=timezone.utc) if parsed.tzinfo is None else parsed.astimezone(timezone.utc)


def geocode(place):
    response = requests.get(
        "https://nominatim.openstreetmap.org/search",
        params={"q": place, "format": "jsonv2", "limit": 1},
        headers=HEADERS,
        timeout=15,
    )
    response.raise_for_status()
    results = response.json()
    if not results:
        raise ValueError(f"Could not find '{place}'. Try a city and state or a full address.")
    result = results[0]
    return {"lat": float(result["lat"]), "lon": float(result["lon"]), "label": result["display_name"]}


def ors_routes(origin, destination):
    key = os.environ.get("ORS_API_KEY")
    if not key:
        return None
    response = requests.post(
        "https://api.openrouteservice.org/v2/directions/driving-hgv/geojson",
        headers={"Authorization": key, "Content-Type": "application/json"},
        json={"coordinates": [[origin["lon"], origin["lat"]], [destination["lon"], destination["lat"]]],
              "alternative_routes": {"target_count": 3, "share_factor": 0.6, "weight_factor": 1.4}},
        timeout=35,
    )
    response.raise_for_status()
    features = response.json().get("features", [])
    return [normalize_route(feature["geometry"]["coordinates"], feature["properties"]["summary"]["distance"],
                            feature["properties"]["summary"]["duration"], feature["properties"].get("segments"))
            for feature in features]


def osrm_routes(origin, destination):
    coords = f"{origin['lon']},{origin['lat']};{destination['lon']},{destination['lat']}"
    response = requests.get(
        f"https://router.project-osrm.org/route/v1/driving/{coords}",
        params={"overview": "full", "geometries": "geojson", "steps": "true", "alternatives": "3"},
        headers=HEADERS,
        timeout=35,
    )
    response.raise_for_status()
    data = response.json()
    if data.get("code") != "Ok" or not data.get("routes"):
        raise ValueError("No driving routes found between those locations.")
    return [normalize_route(route["geometry"]["coordinates"], route["distance"], route["duration"], route.get("legs"))
            for route in data["routes"]]


def osrm_via_route(origin, via, destination):
    coords = f"{origin['lon']},{origin['lat']};{via['lon']},{via['lat']};{destination['lon']},{destination['lat']}"
    response = requests.get(
        f"https://router.project-osrm.org/route/v1/driving/{coords}",
        params={"overview": "full", "geometries": "geojson", "steps": "true", "continue_straight": "true"},
        headers=HEADERS,
        timeout=35,
    )
    response.raise_for_status()
    data = response.json()
    if data.get("code") != "Ok" or not data.get("routes"):
        return None
    route = data["routes"][0]
    return normalize_route(route["geometry"]["coordinates"], route["distance"], route["duration"], route.get("legs"))


def find_alternate_route(origin, destination, primary):
    coords = primary["geometry"]["coordinates"]
    if len(coords) < 2:
        return None
    mid = point_at_distance(coords, primary["distance_meters"] * 0.5)
    avg_lat_rad = math.radians((origin["lat"] + destination["lat"]) / 2)
    cos_lat = max(0.2, math.cos(avg_lat_rad))
    dlat = destination["lat"] - origin["lat"]
    dlon = (destination["lon"] - origin["lon"]) * cos_lat
    span = math.hypot(dlat, dlon)
    if span < 1e-4:
        return None
    perp_lat = -dlon / span
    perp_lon = (dlat / span) / cos_lat

    best = None
    for scale in (0.18, 0.32):
        offset = max(0.03, min(1.0, span * scale))
        for sign in (1, -1):
            via = {"lat": mid[1] + sign * perp_lat * offset, "lon": mid[0] + sign * perp_lon * offset}
            try:
                candidate = osrm_via_route(origin, via, destination)
            except (requests.RequestException, ValueError):
                continue
            if not candidate or not route_diverges(candidate, primary, min_sep_m=2000):
                continue
            if candidate["distance_meters"] > primary["distance_meters"] * 1.65:
                continue
            if best is None or candidate["distance_meters"] < best["distance_meters"]:
                best = candidate
        if best is not None:
            return best
    return None


def normalize_route(coords, distance_m, duration_s, detail):
    names = []
    if detail:
        try:
            names = [step.get("name") for part in detail for step in part.get("steps", []) if step.get("name")]
        except (TypeError, KeyError, AttributeError):
            names = []
    return {
        "geometry": {"type": "LineString", "coordinates": coords},
        "distance_meters": distance_m,
        "distance_miles": round(distance_m / 1609.344, 1),
        "duration_seconds": round(duration_s),
        "summary": ", ".join(list(dict.fromkeys(names))[:4]) or "Recommended driving route",
    }


def point_at_distance(coords, target_m):
    walked = 0.0
    for start, end in zip(coords, coords[1:]):
        segment = haversine(start, end)
        if walked + segment >= target_m:
            fraction = (target_m - walked) / segment if segment else 0
            return [start[0] + (end[0] - start[0]) * fraction, start[1] + (end[1] - start[1]) * fraction]
        walked += segment
    return coords[-1]


def haversine(a, b):
    lon1, lat1, lon2, lat2 = map(math.radians, [a[0], a[1], b[0], b[1]])
    dlat, dlon = lat2 - lat1, lon2 - lon1
    value = min(1.0, max(0.0, math.sin(dlat / 2) ** 2 + math.cos(lat1) * math.cos(lat2) * math.sin(dlon / 2) ** 2))
    return 6371000 * 2 * math.atan2(math.sqrt(value), math.sqrt(1 - value))


def route_diverges(candidate, existing, min_sep_m=1000):
    candidate_coords = candidate["geometry"]["coordinates"]
    existing_coords = existing["geometry"]["coordinates"]
    if not candidate_coords or not existing_coords:
        return False
    for fraction in (0.15, 0.3, 0.5, 0.7, 0.85):
        candidate_point = candidate_coords[round((len(candidate_coords) - 1) * fraction)]
        existing_point = existing_coords[round((len(existing_coords) - 1) * fraction)]
        if haversine(candidate_point, existing_point) > min_sep_m:
            return True
    return False


def route_is_distinct(candidate, existing):
    if abs(candidate["distance_miles"] - existing["distance_miles"]) > 1:
        return True
    return route_diverges(candidate, existing, min_sep_m=1000)


def get_weather(points, times):
    # Keep the full sampling interval for long trips by batching coordinate queries.
    forecasts = []
    for offset in range(0, len(points), 80):
        batch_points, batch_times = points[offset:offset + 80], times[offset:offset + 80]
        response = requests.get(
            "https://api.open-meteo.com/v1/forecast",
            params={"latitude": ",".join(str(round(point[1], 4)) for point in batch_points),
                    "longitude": ",".join(str(round(point[0], 4)) for point in batch_points),
                    "hourly": "wind_speed_10m,precipitation,rain,showers,snowfall",
                    "wind_speed_unit": "mph", "precipitation_unit": "inch", "timezone": "UTC",
                    "forecast_days": 7},
            headers=HEADERS,
            timeout=35,
        )
        response.raise_for_status()
        payload = response.json()
        locations = payload if isinstance(payload, list) else [payload]
        if len(locations) != len(batch_points):
            raise ValueError("Weather service returned an unexpected number of locations.")
        forecasts.extend(weather_at(location.get("hourly", {}), arrival)
                          for location, arrival in zip(locations, batch_times))
    return forecasts


def weather_at(hourly, arrival):
    stamps = hourly.get("time", [])
    if not stamps:
        raise ValueError("Weather forecast is unavailable for the selected departure time.")
    epochs = [datetime.fromisoformat(stamp).replace(tzinfo=timezone.utc).timestamp() for stamp in stamps]
    if arrival.timestamp() < epochs[0] or arrival.timestamp() > epochs[-1]:
        raise ValueError("The selected trip time is outside the available 7-day forecast.")
    before = int(arrival.replace(minute=0, second=0, microsecond=0).timestamp())
    try:
        i0 = next(i for i, stamp in enumerate(stamps) if int(epochs[i]) == before)
        i1 = min(i0 + 1, len(stamps) - 1)
    except StopIteration:
        raise ValueError("The selected trip time could not be matched to an hourly forecast.")
    fraction = (arrival.timestamp() - before) / 3600
    def value(key):
        values = hourly.get(key) or []
        left = values[i0] if i0 < len(values) and values[i0] is not None else 0
        right = values[i1] if i1 < len(values) and values[i1] is not None else left
        return round(float(left) * (1 - fraction) + float(right) * fraction, 2)
    return {"wind_mph": value("wind_speed_10m"), "rain_in_hr": round(value("rain") + value("showers"), 2),
            "precipitation_in_hr": value("precipitation"), "snow_in_hr": value("snowfall"),
            "weather_time": arrival.isoformat()}


def risk_for(weather, load_lbs):
    wind, rain, snow = weather["wind_mph"], weather["rain_in_hr"], weather["snow_in_hr"]
    risks = []
    risks.append("no_travel" if wind >= 55 or (45 <= wind < 55 and load_lbs > 30000) else
                 "severe" if 45 <= wind < 55 or (35 <= wind < 45 and load_lbs > 40000) else
                 "high" if 35 <= wind < 45 else "moderate" if 25 <= wind < 35 else "low")
    risks.append("no_travel" if rain > 1 else "severe" if rain >= 0.5 else "high" if rain >= 0.25 else
                 "moderate" if rain >= 0.1 else "low")
    risks.append("no_travel" if snow > 3 else "severe" if snow >= 2 else "high" if snow >= 1 else
                 "moderate" if snow >= 0.5 else "low")
    return max(risks, key=lambda risk: RISK_RANK[risk])


def assess_route(route, departure, load_lbs, interval, route_index):
    coords = route["geometry"]["coordinates"]
    total_m = route["distance_meters"]
    total_miles = total_m / 1609.344
    interval_m = interval * 1609.344
    distances = [0.0]
    step = interval_m
    while step < total_m - 100:
        distances.append(step)
        step += interval_m
    if total_m > 0:
        distances.append(total_m)
    points = [point_at_distance(coords, distance) for distance in distances]
    arrivals = [departure + timedelta(seconds=route["duration_seconds"] * distance / max(total_m, 1)) for distance in distances]
    weather = get_weather(points, arrivals)
    checkpoints = []
    buckets = {name: 0.0 for name in RISK_RANK}
    weighted = 0.0
    for index, (distance, point, forecast, arrival) in enumerate(zip(distances, points, weather, arrivals)):
        risk = risk_for(forecast, load_lbs)
        segment_miles = max(0, min(interval, total_miles - distance / 1609.344))
        if index == len(distances) - 1:
            segment_miles = 0
        else:
            segment_miles = min(segment_miles, (distances[index + 1] - distance) / 1609.344)
        buckets[risk] += segment_miles
        weighted += RISK_RANK[risk] * segment_miles
        checkpoints.append({"id": f"{route_index}-{index}", "mile": round(distance / 1609.344, 1),
                            "coordinates": point, "eta": arrival.isoformat(), "risk": risk,
                            "segment_miles": round(segment_miles, 1), **forecast})
    route["id"] = f"route-{route_index + 1}"
    route["name"] = ["Route A", "Route B", "Route C"][min(route_index, 2)]
    route["checkpoints"] = checkpoints
    route["risk_miles"] = {key: round(value, 1) for key, value in buckets.items()}
    route["average_risk"] = round(weighted / total_miles, 2) if total_miles else 0
    route["severe_miles"] = route["risk_miles"]["severe"]
    route["no_travel_miles"] = route["risk_miles"]["no_travel"]
    route["no_travel_risk"] = any(checkpoint["risk"] == "no_travel" for checkpoint in checkpoints)
    route["arrival"] = (departure + timedelta(seconds=route["duration_seconds"])).isoformat()
    return route


@api_view(["GET"])
def health(request):
    return Response({"status": "ok"})


@api_view(["POST"])
def plan_trip(request):
    try:
        origin_text = str(request.data.get("origin", "")).strip()
        destination_text = str(request.data.get("destination", "")).strip()
        if not origin_text or not destination_text:
            return Response({"error": "Enter both an origin and destination."}, status=400)
        load = float(request.data.get("load_lbs", 0))
        interval = int(request.data.get("interval_miles", 25))
        if not math.isfinite(load) or load < 0 or interval not in (10, 25, 50):
            return Response({"error": "Enter a valid load and a 10, 25, or 50 mile interval."}, status=400)
        departure = parse_datetime(str(request.data.get("departure", "")))
        origin = geocode(origin_text)
        time.sleep(1)  # Nominatim's public service asks clients to stay at or below 1 request/second.
        destination = geocode(destination_text)
        try:
            routes = ors_routes(origin, destination)
        except (requests.RequestException, ValueError, KeyError):
            routes = None
        provider = "OpenRouteService" if routes else "OSRM"
        if not routes:
            routes = osrm_routes(origin, destination)
        elif len(routes) < 3:
            # ORS alternative routes are limited for some profiles and trips; ask OSRM for any missing options.
            try:
                fallback = osrm_routes(origin, destination)
                combined = list(routes)
                for candidate in fallback:
                    if len(combined) >= 3:
                        break
                    if all(route_is_distinct(candidate, route) for route in combined):
                        combined.append(candidate)
                if len(combined) > len(routes):
                    routes = combined
                    provider = "OpenRouteService + OSRM"
            except (requests.RequestException, ValueError):
                pass
        deduped = []
        for candidate in routes:
            if all(route_is_distinct(candidate, existing) for existing in deduped):
                deduped.append(candidate)
        routes = deduped or routes[:1]
        if len(routes) == 1:
            alternate = find_alternate_route(origin, destination, routes[0])
            if alternate:
                routes = [routes[0], alternate]
                if provider == "OpenRouteService":
                    provider = "OpenRouteService + OSRM"
        assessed = [assess_route(route, departure, load, interval, index) for index, route in enumerate(routes[:3])]
        if not assessed:
            raise ValueError("No route options were returned.")
        # A route marked No Travel is always ranked behind travelable options.
        assessed.sort(key=lambda route: (route["no_travel_risk"], route["no_travel_miles"],
                                         route["severe_miles"], route["risk_miles"]["high"],
                                         route["average_risk"], route["duration_seconds"]))
        assessed[0]["recommended"] = True
        for route in assessed[1:]: route["recommended"] = False
        return Response({"origin": origin, "destination": destination, "departure": departure.isoformat(),
                         "load_lbs": load, "interval_miles": interval, "provider": provider,
                         "routes": assessed})
    except requests.exceptions.ProxyError:
        return Response({
            "error": (
                "Outbound network access is blocked by a local proxy (e.g. HTTP_PROXY/HTTPS_PROXY "
                "or a sandboxed terminal). Run the Django server from a regular terminal with internet access."
            )
        }, status=502)
    except requests.RequestException as error:
        return Response({"error": f"A mapping or weather service could not be reached: {error}"}, status=502)
    except (ValueError, TypeError, KeyError) as error:
        return Response({"error": str(error) or "Check the trip details and try again."}, status=400)


@api_view(["POST"])
def heatmap(request):
    try:
        requested_points = request.data.get("points", [])
        points = [point["coordinates"] if isinstance(point, dict) else point for point in requested_points]
        departure = parse_datetime(str(request.data.get("departure", "")))
        offset = max(0, min(48, int(request.data.get("offset_hours", 0))))
        load = float(request.data.get("load_lbs", 0))
        if not math.isfinite(load) or load < 0:
            return Response({"error": "Enter a valid load weight."}, status=400)
        if not points:
            return Response({"offset_hours": offset, "weather_time": (departure + timedelta(hours=offset)).isoformat(), "points": []})
        forecast_times = [
            parse_datetime(point["eta"]) + timedelta(hours=offset)
            if isinstance(point, dict) and point.get("eta") else departure + timedelta(hours=offset)
            for point in requested_points
        ]
        forecasts = get_weather(points, forecast_times)
        return Response({"offset_hours": offset, "weather_time": (departure + timedelta(hours=offset)).isoformat(),
                         "points": [{**(meta if isinstance(meta, dict) else {}), "coordinates": point,
                                     **forecast, "risk": risk_for(forecast, load)}
                                    for point, meta, forecast in zip(points, requested_points, forecasts)]})
    except requests.exceptions.ProxyError:
        return Response({
            "error": (
                "Outbound weather request was blocked by a local proxy (e.g. HTTP_PROXY/HTTPS_PROXY "
                "or a sandboxed terminal). Run the Django server from a regular terminal with internet access."
            )
        }, status=502)
    except requests.RequestException as error:
        return Response({"error": f"Weather service could not be reached: {error}"}, status=502)
    except (ValueError, TypeError, KeyError) as error:
        return Response({"error": str(error) or "Invalid heatmap request."}, status=400)
