// Service worker for the Vico SMS website itself (installable app + push). Customer websites import /sw.js instead, never this file.
importScripts("/sw.js");
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", () => {}); // lets Chrome treat the site as an installable app; requests go to the network as normal
