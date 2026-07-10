function resolveApiUrl() {
  if (process.env.MOTIONLITE_LICENSE_API) {
    return process.env.MOTIONLITE_LICENSE_API.replace(/\/$/, "");
  }
  try {
    // eslint-disable-next-line global-require
    const { app } = require("electron");
    if (app.isPackaged) {
      return "https://motion-lite-site.lovable.app/api";
    }
  } catch (_) {
    /* not in electron yet */
  }
  // Local dev: website `npm run dev` serves /api/* on port 5173
  return "http://localhost:5173/api";
}

module.exports = {
  get apiUrl() {
    return resolveApiUrl();
  },
  purchaseUrl: process.env.MOTIONLITE_PURCHASE_URL || "https://t.me/motionlite",
  supportTelegram: process.env.MOTIONLITE_TELEGRAM || "https://t.me/motionlite",
};
