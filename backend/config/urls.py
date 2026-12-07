from django.urls import path
from routing.views import health, plan_trip, heatmap

urlpatterns = [
    path("api/health/", health),
    path("api/plan/", plan_trip),
    path("api/heatmap/", heatmap),
]
