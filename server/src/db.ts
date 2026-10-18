import { openDb } from "./library.js";

export const db = openDb(process.env.DB_PATH ?? "library.db");
