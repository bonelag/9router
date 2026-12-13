import { parseJson, stringifyJson } from "../helpers/jsonCol.js";

const migration = {
  version: 2,
  name: "observability-retention",
  up(db) {
    const row = db.get(`SELECT data FROM settings WHERE id = 1`);
    if (!row) return;
    const settings = parseJson(row.data, null);
    if (!settings || typeof settings !== "object" || Array.isArray(settings)) return;

    let changed = false;
    if (settings.enableObservability === false) {
      settings.enableObservability = true;
      changed = true;
    }
    if (typeof settings.observabilityMaxRecords === "number" && settings.observabilityMaxRecords <= 1000) {
      settings.observabilityMaxRecords = 100000;
      changed = true;
    }

    if (changed) {
      db.run(
        `INSERT INTO settings(id, data) VALUES(1, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data`,
        [stringifyJson(settings)]
      );
    }
  },
};

export default migration;
