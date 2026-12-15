import { getStore } from "@netlify/blobs";
import { handleUsage } from "../lib/core.mjs";

export default async (req, context) => handleUsage(req, getStore({ name: "quran-journal", consistency: "strong" }), Date.now(), context && context.geo);

export const config = { path: "/api/usage" };
