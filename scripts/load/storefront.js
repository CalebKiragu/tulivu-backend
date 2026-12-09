import http from "k6/http";
import { check, sleep } from "k6";

const baseUrl = (__ENV.BASE_URL || "http://localhost:8787").replace(/\/$/, "");
const host = /^https?:\/\/([a-z0-9.-]+)(?::\d+)?$/i.exec(baseUrl)?.[1]?.toLowerCase();
const slug = __ENV.STOREFRONT_SLUG;
const peak = Number(__ENV.PEAK_VUS || 100);
if (!slug || !/^[a-z0-9-]{1,96}$/.test(slug) || !Number.isSafeInteger(peak) || peak < 1 || peak > 10000) {
  throw new Error("Set STOREFRONT_SLUG to a published fixture and PEAK_VUS to an integer from 1 to 10000.");
}
if (!host || host === "tulivu.app" || host.endsWith(".tulivu.app")) {
  throw new Error("Use a dedicated load environment with a published fixture.");
}

export const options = {
  stages: [
    { duration: "2m", target: Math.max(1, Math.round(peak / 10)) },
    { duration: "4m", target: peak },
    { duration: "5m", target: peak },
    { duration: "1m", target: 0 },
  ],
  thresholds: { http_req_failed: ["rate<0.01"], http_req_duration: ["p(95)<500"], checks: ["rate>0.99"] },
};

export default function () {
  const response = http.get(`${baseUrl}/api/storefronts/${slug}`, {
    tags: { name: "published_storefront" },
  });
  check(response, {
    "published storefront returned": (result) => result.status === 200 && Boolean(result.json("content.name")),
    "request did not create a session": (result) => !result.headers["Set-Cookie"],
  });
  sleep(2 + Math.random() * 3);
}
