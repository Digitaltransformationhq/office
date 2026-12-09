
  import { createRoot } from "react-dom/client";
  import App from "./app/App.tsx";
  import { ErrorBoundary } from "./app/components/ErrorBoundary.tsx";
  import { ClientUploadPage, uploadTokenFromPath } from "./app/components/ClientUploadPage.tsx";
  import "./styles/index.css";

  // A client's private upload link (/upload/<token>) opens its own page, not the
  // office app: no login, and nothing of a signed-in staff session is used.
  const uploadToken = uploadTokenFromPath(window.location.pathname);

  // The last line of defence. App.tsx catches a crash inside a screen; this
  // catches one in the shell itself — the sidebar, the navbar, the login page —
  // which would otherwise leave a blank white page with nothing to act on.
  const render = () =>
    createRoot(document.getElementById("root")!).render(
      <ErrorBoundary>
        {uploadToken ? <ClientUploadPage token={uploadToken} /> : <App />}
      </ErrorBoundary>
    );

  // Inside the Android/iOS app (Capacitor), load the native bridge first —
  // downloads, sharing, Back button, push — then render. A browser skips it.
  if ((window as any).Capacitor?.isNativePlatform?.()) {
    import("./app/native").catch((error) => console.error("Native bridge failed to load", error)).finally(render);
  } else {
    render();
  }
