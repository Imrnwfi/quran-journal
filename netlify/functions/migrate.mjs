import { getStore } from "@netlify/blobs";
import { handleMigrate } from "../lib/core.mjs";

export default async (req) => handleMigrate(req, getStore({ name: "quran-journal", consistency: "strong" }));

export const config = { path: "/api/migrate" };
