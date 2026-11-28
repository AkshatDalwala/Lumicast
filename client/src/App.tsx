import { useEffect, useState } from "react";
import { api, ApiError } from "./api.ts";
import { Admin, Login } from "./pages/Admin.tsx";
import { Converter } from "./pages/Converter.tsx";
import { Gallery } from "./pages/Gallery.tsx";
import { StudioImages } from "./pages/StudioImages.tsx";

/** Every page needs a sign-in. Studio (converter) at "/", Gallery at "/gallery", Studio images at "/images".
 *  The admin area keeps its own addresses: "/admin/login" (sign-in) and "/admin" (dashboard). */
export function App() {
  const path = window.location.pathname.replace(/\/+$/, "");
  const [signedIn, setSignedIn] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  const admin = path === "/admin" || path.startsWith("/admin/");
  useEffect(() => {
    if (admin) return;
    api.get("/api/admin/me").then(() => setSignedIn(true)).catch((e) => {
      if (e instanceof ApiError && e.status === 401) setSignedIn(false);
      else setError(e instanceof ApiError ? e.message : "Could not reach the server.");
    });
  }, [admin]);

  if (admin) return <Admin />;
  if (error) return <div className="page center"><div className="note error" role="alert">{error}</div></div>;
  if (signedIn === null) return <div className="page center"><div className="spinner" aria-label="Loading" /></div>;
  if (!signedIn) return <Login onIn={() => setSignedIn(true)} />;
  if (path === "/gallery") return <Gallery />;
  if (path === "/images") return <StudioImages />;
  return <Converter />;
}
