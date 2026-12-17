// Next corre este archivo antes que el código de la app.
// Las secciones piden sus datos a /api/* sin pasar la versión: con el branch PTU
// elegido en el header (persistido por useGameVersionStore) se agrega `gv=PTU`,
// que el server resuelve al build PTU online. En LIVE no se toca nada.
function branchIsPtu(): boolean {
  try {
    return JSON.parse(localStorage.getItem("sc-labs-game-version") ?? "{}")?.state?.branch === "PTU";
  } catch {
    return false;
  }
}

const originalFetch = window.fetch.bind(window);
window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
  if (
    typeof input === "string" &&
    input.startsWith("/api/") &&
    !input.startsWith("/api/game-versions") &&
    branchIsPtu()
  ) {
    const url = new URL(input, window.location.origin);
    if (!url.searchParams.has("gv")) {
      url.searchParams.set("gv", "PTU");
      input = url.pathname + url.search;
    }
  }
  return originalFetch(input, init);
};
