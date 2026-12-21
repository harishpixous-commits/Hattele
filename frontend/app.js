// Minimal frontend talking to the Hattele backend (same-origin /api).
// In a real React/Angular app this fetch lives in your framework's
// data layer (fetch / HttpClient) — the API contract is identical.
fetch("/api/health")
  .then((r) => r.json())
  .then((data) => {
    document.getElementById("status").textContent =
      data.ok ? "Hattele API is up" : "API error";
  })
  .catch(() => {
    document.getElementById("status").textContent = "API unreachable";
  });
