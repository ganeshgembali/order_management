import { StrictMode, Suspense, lazy } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";

// Two separate applications from one build: the admin panel at "/" and the
// customer portal under "/portal". Each is loaded only when it is opened.
const isPortal = window.location.pathname === "/portal" || window.location.pathname.startsWith("/portal/");
const Application = isPortal ? lazy(() => import("./portal/PortalApp.jsx")) : lazy(() => import("./App.jsx"));

createRoot(document.getElementById("root")).render(
  <StrictMode>
    <Suspense fallback={null}>
      <Application />
    </Suspense>
  </StrictMode>,
);
