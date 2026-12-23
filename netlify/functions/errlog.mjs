import { getStore } from "@netlify/blobs";
import { handleErrLog } from "../lib/core.mjs";

export default async (req) => handleErrLog(req, getStore({ name: "quran-journal", consistency: "strong" }));

export const config = { path: "/api/errlog" };
