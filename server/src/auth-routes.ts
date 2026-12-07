// Sign-in routes, mounted by both apps at /api/admin. Each app keeps its own session (see useSessionCookie).
import { Router } from "express";
import { isAdmin, login, logout } from "./auth.ts";

export const authRoutes = Router();
authRoutes.post("/login", login);
authRoutes.post("/logout", logout);
authRoutes.get("/me", (req, res) => (isAdmin(req) ? res.json({ ok: true }) : res.status(401).json({ error: "Not signed in." })));
