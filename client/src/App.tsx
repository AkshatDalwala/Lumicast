import { useEffect, useState } from "react";
import { api, ApiError } from "./api.ts";
import { Login } from "./components/Login.tsx";
import { msg, Spinner, ToastProvider } from "./components/ui.tsx";
import { ImageGallery } from "./pages/ImageGallery.tsx";
import { Inventory } from "./pages/Inventory.tsx";
import { StudioImages } from "./pages/StudioImages.tsx";
import { useLocation } from "./router.tsx";

/** Image Generator. Every page needs a sign-in. Studio at "/" (old "/images" links still work; "?project=" opens one),
 *  earlier projects at "/gallery", the local reference library at "/inventory". */
export function App() {
  const path = useLocation().pathname.replace(/\/+$/, "");
  const [signedIn, setSignedIn] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api.get("/api/admin/me").then(() => setSignedIn(true)).catch((e) => {
      if (e instanceof ApiError && e.status === 401) setSignedIn(false);
      else setError(msg(e, "Could not reach the server."));
    });
  }, []);

  if (error) return <div className="login"><p className="note err" role="alert">{error}</p></div>;
  if (signedIn === null) return <div className="login"><Spinner /></div>;
  if (!signedIn) return <Login onIn={() => setSignedIn(true)} />;
  return <ToastProvider>{path === "/gallery" ? <ImageGallery /> : path === "/inventory" ? <Inventory /> : <StudioImages />}</ToastProvider>;
}
